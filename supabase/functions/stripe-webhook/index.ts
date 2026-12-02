// Supabase Edge Function: stripe-webhook
// Receives Stripe events, verifies their signature, and keeps the
// `subscriptions` table in sync (the single entitlement source of truth).
//
// Handles:
//   checkout.session.completed     -> provision/activate subscription
//   customer.subscription.updated  -> sync status (active/trialing/past_due)
//   customer.subscription.deleted  -> mark cancelled
//
// Env vars required:
//   STRIPE_WEBHOOK_SECRET          (whsec_...)
//   STRIPE_SECRET_KEY              (to fetch the subscription on checkout)
//   SUPABASE_URL                   (https://<ref>.supabase.co)
//   SUPABASE_SERVICE_ROLE_KEY      (to write subscriptions bypassing RLS)

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY") || "";
const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// plan slug -> entitlement mapping (single source of truth for paid tiers)
// What an account falls back to when its paid subscription ends.
const STARTER_LISTING_LIMIT = 25;

const ENTITLEMENTS: Record<string, { listing_limit: number | null; directory_tier: string }> = {
  merchant_starter:      { listing_limit: 25,   directory_tier: "standard" },
  merchant_enhanced:     { listing_limit: 100,  directory_tier: "enhanced" },
  merchant_premium:      { listing_limit: null, directory_tier: "featured" }, // null = unlimited
  venue_starter:         { listing_limit: 0,    directory_tier: "standard" },
  venue_enhanced:        { listing_limit: 0,    directory_tier: "enhanced" },
  venue_enhanced_events: { listing_limit: 0,    directory_tier: "featured" },
};

// ------------------------------------------------------------
// Delivery audit
//
// Every attempt is recorded, whatever the outcome. A handler that answers 200
// and writes nothing is indistinguishable from success to Stripe (it only
// retries non-2xx), which is exactly how an upgrade can "complete" and leave the
// account untouched. stripe_webhook_log (089) makes that impossible to miss.
// ------------------------------------------------------------
async function logAttempt(eventId: string, type: string | null, signatureOk: boolean, outcome: string, detail?: string) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !eventId) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/stripe_webhook_log?on_conflict=event_id`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify({
        event_id: eventId,
        type,
        signature_ok: signatureOk,
        outcome,
        detail: detail ? String(detail).slice(0, 500) : null,
        received_at: new Date().toISOString(),
      }),
    });
  } catch (e) {
    console.error("stripe_webhook_log write failed:", e);
  }
}

async function alreadyProcessed(eventId: string): Promise<boolean> {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return false;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/stripe_webhook_log?event_id=eq.${encodeURIComponent(eventId)}&outcome=eq.processed&select=event_id`,
      { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
    );
    const rows = await r.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Stripe webhook signature verification (HMAC-SHA256)
// ------------------------------------------------------------
async function verifySignature(rawBody: string, sigHeader: string, secret: string): Promise<boolean> {
  if (!secret) return false;
  const t = sigHeader.split(",").find((p) => p.startsWith("t="))?.slice(2);
  const v1 = sigHeader.split(",").find((p) => p.startsWith("v1="))?.slice(3);
  if (!t || !v1) return false;

  const signedPayload = `${t}.${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedPayload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");

  // constant-time comparison
  const a = new Uint8Array(hex.length);
  const b = new Uint8Array(v1.length);
  for (let i = 0; i < hex.length; i++) a[i] = hex.charCodeAt(i);
  for (let i = 0; i < v1.length; i++) b[i] = v1.charCodeAt(i);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ------------------------------------------------------------
// Upsert a subscription row (by unique user_id) as service_role
// ------------------------------------------------------------
// Newer Stripe API versions moved current_period_end onto the subscription item.
// Reading only the old top-level field wrote null over a good date on every
// customer.subscription.updated event, so the dashboard lost "renews on".
// What the log records for renewal events: enough to see why the row ended up the
// way it did without opening Stripe.
let lastEventDetail: string | null = null;

function cancellationDetail(sub: any): string {
  return JSON.stringify({
    cancel_at_period_end: sub?.cancel_at_period_end ?? null,
    cancel_at: sub?.cancel_at ?? null,
    canceled_at: sub?.canceled_at ?? null,
    status: sub?.status ?? null,
    period_end: periodEndOf(sub),
  }).slice(0, 400);
}

// A subscription cancelled but still inside its paid period. Newer Stripe API
// versions send cancel_at_period_end = false for this and signal it with
// cancel_at = <period end>, with canceled_at set to the moment of cancellation.
// Confirmed from a live payload on 2026-12-02:
//   {cancel_at_period_end:false, cancel_at:1798857441, canceled_at:1796180556,
//    status:"active", period_end:"2027-01-02T02:37:21Z"}
// So: scheduled to end = a cancel_at in the future on a subscription that has not
// already ended.
function isCancellingAtPeriodEnd(sub: any): boolean {
  if (sub?.cancel_at_period_end === true) return true;
  if (sub?.status === "canceled") return false;
  const cancelAt = Number(sub?.cancel_at || 0);
  return cancelAt > Date.now() / 1000;
}

function periodEndOf(sub: any): string | null {
  const raw = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end;
  return raw ? new Date(raw * 1000).toISOString() : null;
}

// Delivery order is not guaranteed. Compare against the timestamp of the last
// event actually applied so a late, older event cannot overwrite newer state.
async function lastEventAt(userId: string): Promise<number | null> {
  if (!userId || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=stripe_event_at`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  const raw = Array.isArray(rows) && rows[0]?.stripe_event_at;
  return raw ? Math.floor(new Date(raw).getTime() / 1000) : null;
}

let lastUpsertError: string | null = null;

async function upsertSubscription(row: Record<string, unknown>): Promise<boolean> {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
    return false;
  }
  const res = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?on_conflict=user_id`, {
    method: "POST",
    headers: {
      "apikey": SUPABASE_SERVICE_ROLE_KEY,
      "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      // merge-duplicates is what makes this an UPSERT. Without it PostgREST
      // treats the POST as a plain INSERT, and any user who already has a
      // subscription row — i.e. every Starter account trying to upgrade — gets
      // 23505 duplicate key on subscriptions_user_id_key. First-time purchases
      // worked, upgrades never did, and the function answered 200 either way.
      "Prefer": "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error("subscriptions upsert failed:", res.status, text);
    // Surface the PostgREST reason: "upsert failed" alone sent us looking at
    // Stripe for hours while the database was refusing the row.
    lastUpsertError = `HTTP ${res.status}: ${text.slice(0, 300)}`;
    return false;
  }
  lastUpsertError = null;
  return true;
}

// ------------------------------------------------------------
// Map a Stripe subscription status to our status enum
// ------------------------------------------------------------
function mapStatus(stripeStatus: string): string {
  switch (stripeStatus) {
    case "trialing": return "trialing";
    case "past_due":
    case "unpaid":
    case "incomplete":
    case "incomplete_expired": return "past_due";
    case "canceled":
    case "cancelled": return "cancelled";
    default: return "active";
  }
}

// ------------------------------------------------------------
// Event handlers
// ------------------------------------------------------------
async function handleCheckoutCompleted(session: any): Promise<string> {
  const userId = session.client_reference_id || session.metadata?.user_id;
  const plan = session.metadata?.plan;
  if (!userId || !plan) {
    console.error("checkout.session.completed missing user_id/plan metadata");
    return "ignored:missing_metadata";
  }
  const ent = ENTITLEMENTS[plan];
  if (!ent) {
    console.error("unknown plan in checkout metadata:", plan);
    return "ignored:unknown_plan";
  }

  // Fetch the subscription to get the real current_period_end
  let periodEnd: string | null = null;
  if (session.subscription && STRIPE_SECRET_KEY) {
    try {
      const subRes = await fetch(`${"https://api.stripe.com/v1"}/subscriptions/${session.subscription}`, {
        headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
      });
      if (subRes.ok) {
        periodEnd = periodEndOf(await subRes.json());
      }
    } catch (e) {
      console.error("failed to fetch subscription period:", e);
    }
  }

  const ok = await upsertSubscription({
    user_id: userId,
    stripe_subscription_id: session.subscription || null,
    stripe_customer_id: session.customer || null,
    plan,
    listing_limit: ent.listing_limit,
    directory_tier: ent.directory_tier,
    status: "active",
    current_period_end: periodEnd,
    founding: true,
    // A real payment replaces any comp on this account: clear the comp fields,
    // otherwise the daily comp-renewal job would keep renewing a subscription
    // that Stripe is now billing (and re-assert the tier after a cancellation).
    gifted: false,
    comp_interval: null,
    updated_at: new Date().toISOString(),
    stripe_event_at: new Date().toISOString(),
  });
  // A failed write must throw so the caller can answer 500 and Stripe retries.
  // Answering 200 here is what made the original bug silent.
  if (!ok) throw new Error("subscriptions upsert failed — " + (lastUpsertError || "unknown error"));
  return "processed";
}

async function handleSubscriptionUpdated(subscription: any, eventCreated = 0) {
  const stripeSubId = subscription.id;
  if (!stripeSubId) return;

  const status = mapStatus(subscription.status);
  const periodEnd = periodEndOf(subscription);
  lastEventDetail = cancellationDetail(subscription);

  const plan = subscription.metadata?.plan;
  const userId = subscription.metadata?.user_id;

  if (userId && eventCreated) {
    const prev = await lastEventAt(userId);
    if (prev && eventCreated < prev) {
      console.log(`stale subscription.updated ignored: created ${eventCreated} < applied ${prev}`);
      return;
    }
  }

  const row: Record<string, unknown> = {
    stripe_subscription_id: stripeSubId,
    stripe_customer_id: subscription.customer || null,
    status,
    // Set when a supplier cancels through the Stripe portal but the paid period
    // has not run out yet — the listing stays on its tier until it does.
    cancel_at_period_end: isCancellingAtPeriodEnd(subscription),
    updated_at: new Date().toISOString(),
  };
  // Only write the renewal date when Stripe actually sent one; writing null over a
  // known date is worse than leaving it alone.
  if (periodEnd) row.current_period_end = periodEnd;
  if (eventCreated) row.stripe_event_at = new Date(eventCreated * 1000).toISOString();

  // Entitlement follows the plan only while the subscription is live. Stripe keeps
  // the plan metadata after cancellation, so re-deriving unconditionally meant a
  // cancelled account kept paid directory placement forever.
  const stillEntitled = status === 'active' || status === 'trialing' || status === 'past_due';
  if (stillEntitled) {
    if (plan && ENTITLEMENTS[plan]) {
      row.plan = plan;
      row.listing_limit = ENTITLEMENTS[plan].listing_limit;
      row.directory_tier = ENTITLEMENTS[plan].directory_tier;
    }
  } else {
    // The paid plan has ended, so the row should describe what the account has
    // now, not what it used to buy. Leaving plan as merchant_enhanced made the
    // dashboard claim "100 listings" over an account capped at 25.
    row.plan = plan && plan.startsWith('venue') ? 'venue_starter' : 'merchant_starter';
    row.directory_tier = 'standard';
    row.listing_limit = plan && plan.startsWith('venue') ? 0 : STARTER_LISTING_LIMIT;
    row.cancel_at_period_end = false;
    row.cancelled_at = new Date().toISOString();
  }

  // Preferred path: upsert by user_id (robust to webhook ordering). This
  // requires metadata.user_id, which we attach via subscription_data at
  // checkout. Fall back to patching by stripe_subscription_id otherwise.
  if (userId) {
    await upsertSubscription({ ...row, user_id: userId });
    return;
  }

  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(stripeSubId)}`,
    {
      method: "PATCH",
      headers: {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
      },
      body: JSON.stringify(row),
    },
  );
  if (!res.ok) console.error("subscription update failed:", res.status, await res.text());
}

async function handleSubscriptionDeleted(subscription: any, eventCreated = 0) {
  const stripeSubId = subscription.id;
  if (!stripeSubId) return;

  const metaUserId = subscription.metadata?.user_id;
  if (metaUserId && eventCreated) {
    const prev = await lastEventAt(metaUserId);
    if (prev && eventCreated < prev) {
      console.log(`stale subscription.deleted ignored: created ${eventCreated} < applied ${prev}`);
      return;
    }
  }

  // The paid period is over: the account drops back to the free tier. Read the
  // plan first because the fallback listing limit differs for venue accounts, and
  // writing directory_tier is what makes sync_business_tier() demote the listing.
  const found = await fetch(
    `${SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(stripeSubId)}&select=plan`,
    {
      headers: {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    },
  );
  let plan = subscription.metadata?.plan || "";
  if (found.ok) {
    const rows = await found.json().catch(() => []);
    if (Array.isArray(rows) && rows[0]?.plan) plan = rows[0].plan;
  }

  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(stripeSubId)}`,
    {
      method: "PATCH",
      headers: {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({
        status: "cancelled",
        plan: plan.startsWith("venue") ? "venue_starter" : "merchant_starter",
        directory_tier: "standard",
        listing_limit: plan.startsWith("venue") ? 0 : STARTER_LISTING_LIMIT,
        cancel_at_period_end: false,
        cancelled_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        stripe_event_at: new Date(eventCreated * 1000).toISOString(),
      }),
    },
  );
  if (!res.ok) console.error("subscription cancel failed:", res.status, await res.text());
}

// ------------------------------------------------------------
// Run one event. Returns an outcome string for the audit log; throws only when
// the write failed, so the caller can answer 500 and let Stripe retry.
async function processEvent(event: any): Promise<string> {
  const createdAt = typeof event.created === "number" ? event.created : 0;
  switch (event.type) {
    case "checkout.session.completed":
      return await handleCheckoutCompleted(event.data.object);
    case "customer.subscription.updated":
      await handleSubscriptionUpdated(event.data.object, createdAt);
      return "processed";
    case "customer.subscription.deleted":
      await handleSubscriptionDeleted(event.data.object, createdAt);
      return "processed";
    default:
      return "ignored:unhandled_type";
  }
}

serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const rawBody = await req.text();
  let parsed: any = null;
  try { parsed = JSON.parse(rawBody); } catch { /* handled below */ }

  // ── Admin replay ──────────────────────────────────────────────────────────
  // Stripe only retries non-2xx responses, so an event that was answered 200
  // but not written can never be re-delivered. This path re-fetches the event
  // from Stripe and runs the same handler, gated on the service-role key. It is
  // a repair tool, not a second auth path for Stripe itself.
  const replayKey = req.headers.get("x-ds-replay-key") || "";
  if (replayKey && SUPABASE_SERVICE_ROLE_KEY && replayKey === SUPABASE_SERVICE_ROLE_KEY) {
    const eventId = String(parsed?.replay_event || "");
    if (!/^evt_/.test(eventId)) return json({ error: "replay_event (evt_...) required" }, 400);
    const r = await fetch(`https://api.stripe.com/v1/events/${eventId}`, {
      headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
    });
    const event = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: event?.error?.message || `HTTP ${r.status}` }, 502);
    try {
      const outcome = await processEvent(event);
      await logAttempt(event.id, event.type, true, outcome, "manual replay");
      return json({ replayed: event.id, type: event.type, outcome });
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      await logAttempt(event.id, event.type, true, "error", msg);
      return json({ error: msg }, 500);
    }
  }

  const sig = req.headers.get("stripe-signature") || "";
  if (!(await verifySignature(rawBody, sig, STRIPE_WEBHOOK_SECRET))) {
    await logAttempt(parsed?.id || `unsigned-${Date.now()}`, parsed?.type || null, false, "invalid_signature",
      "HMAC did not verify — STRIPE_WEBHOOK_SECRET does not match this endpoint's signing secret");
    return json({ error: "Invalid signature" }, 400);
  }

  const event = parsed;
  if (!event || !event.id) return json({ error: "Invalid JSON" }, 400);

  if (await alreadyProcessed(event.id)) {
    await logAttempt(event.id, event.type, true, "duplicate");
    return json({ received: true, duplicate: true });
  }

  try {
    const outcome = await processEvent(event);
    await logAttempt(event.id, event.type, true, outcome, lastEventDetail || undefined);
    return json({ received: true, outcome });
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    console.error("webhook handler error:", msg);
    await logAttempt(event.id, event.type, true, "error", msg);
    return json({ error: msg }, 500);
  }
});
