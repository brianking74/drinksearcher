// Supabase Edge Function: billing-portal
// Opens Stripe's hosted Customer Portal for the signed-in account, where a
// supplier can cancel, switch plan, update their card and download invoices.
//
// Why Stripe's page rather than a cancel button of our own: cancellation,
// proration, dunning, card updates and SCA all behave correctly without us
// re-implementing any of it, and no card data ever touches this site.
//
// Env vars: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
//
// Body (all optional):
//   { "returnUrl": "https://drinksearcher.net/dashboard.html?role=merchant" }
//   { "flow": "cancel" }   deep-links straight to the cancel confirmation

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const STRIPE_API = "https://api.stripe.com/v1";

function cors(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, apikey");
  return res;
}

function json(body: unknown, status = 200): Response {
  return cors(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  }));
}

// Supabase has already verified the signature before the function was invoked.
function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(payload + "=".repeat((4 - (payload.length % 4)) % 4));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function getUserFromAuth(authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const payload = decodeJwt(authHeader.slice(7));
  if (!payload || typeof payload.sub !== "string") return null;
  return { id: payload.sub };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const user = getUserFromAuth(req.headers.get("Authorization"));
  if (!user) return json({ error: "You must be signed in to manage billing." }, 401);
  if (!STRIPE_SECRET_KEY) return json({ error: "Billing is not configured." }, 500);

  let body: { returnUrl?: string; flow?: string } = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }

  // The customer id lives on the subscription row, written by the webhook at
  // checkout. Without it there is nothing in Stripe to manage yet.
  const lookup = await fetch(
    `${SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${user.id}&select=stripe_customer_id,stripe_subscription_id,status,gifted&limit=1`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  const rows = lookup.ok ? await lookup.json() : [];
  const row = Array.isArray(rows) ? rows[0] : null;

  if (!row) {
    return json({ error: "You do not have a plan to manage yet. Choose a plan to get started.", code: "no_subscription" }, 400);
  }
  if (row.gifted && !row.stripe_customer_id) {
    return json({ error: "Your plan was comped by DrinkSearcher, so there is no billing to manage. Contact us to change it.", code: "comped" }, 400);
  }
  if (!row.stripe_customer_id) {
    return json({ error: "No Stripe billing account is linked to this login yet.", code: "no_customer" }, 400);
  }

  const origin = new URL(req.url).origin;
  const returnUrl = body.returnUrl || `${origin}/dashboard.html?role=merchant`;

  const params = new URLSearchParams();
  params.set("customer", row.stripe_customer_id);
  params.set("return_url", returnUrl);

  // Deep link to the cancellation screen when the UI asks for it. Stripe still
  // shows its own confirmation and applies whatever policy the portal is set to
  // (we use "cancel at period end").
  if (String(body.flow || "") === "cancel" && row.stripe_subscription_id) {
    params.set("flow_data[type]", "subscription_cancel");
    params.set("flow_data[subscription_cancel][subscription]", row.stripe_subscription_id);
    params.set("flow_data[after_completion][type]", "redirect");
    params.set("flow_data[after_completion][redirect][return_url]", returnUrl);
  }

  try {
    const res = await fetch(`${STRIPE_API}/billing_portal/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
    const data = await res.json();
    if (!res.ok) {
      console.error("billing portal error:", data);
      return json({ error: data?.error?.message || "Could not open the billing portal." }, 502);
    }
    return json({ url: data.url });
  } catch (err) {
    console.error("billing-portal error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
