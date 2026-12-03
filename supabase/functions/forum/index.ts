// Supabase Edge Function: forum
// The only write path into the forum. Verifies the signed-in user, enforces the
// reply entitlement (starter businesses can read but not respond), rate-limits,
// runs AI content moderation, and inserts via the service role — so moderation
// and the paid-reply gate cannot be bypassed from the browser.
//
// Body:
//   { action: "create_thread", title: string, body: string }
//   { action: "create_reply",  threadId: string, body: string }
//
// Moderation env (any OpenAI-compatible chat-completions API):
//   MODERATION_API_URL  (default https://integrate.api.nvidia.com/v1)
//   MODERATION_API_KEY  (required — without it every post is held for review)
//   MODERATION_MODEL    (default meta/llama-3.1-70b-instruct)

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const MODERATION_API_URL = Deno.env.get("MODERATION_API_URL") || "https://integrate.api.nvidia.com/v1";
const MODERATION_API_KEY = Deno.env.get("MODERATION_API_KEY") || "";
const MODERATION_MODEL = Deno.env.get("MODERATION_MODEL") || "meta/llama-3.1-70b-instruct";

const REPLY_STATUS = ["active", "trialing", "past_due"];
const CATEGORIES = new Set(["whisky", "wine", "champagne", "sake", "beer", "general"]);

function cors(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, apikey");
  return res;
}
function json(body: unknown, status = 200): Response {
  return cors(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}

function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload + "=".repeat((4 - (payload.length % 4)) % 4)));
  } catch { return null; }
}
function getUserFromAuth(authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const p = decodeJwt(authHeader.slice(7));
  return p && typeof p.sub === "string" ? { id: p.sub } : null;
}

const rest = (path: string) =>
  fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });

async function row(path: string) {
  const r = await rest(path);
  if (!r.ok) return null;
  const data = await r.json();
  return Array.isArray(data) ? data[0] : null;
}

const MODERATION_PROMPT = `You are a content moderator for the forum of a Hong Kong drinks marketplace.
Classify this post. Reply with ONLY a JSON object, no prose, exactly this shape:
{"verdict":"allow"|"review","categories":["spam","abuse","illegal","underage","personal_data","links","off_topic","self_harm","other"],"reason":"short explanation"}
Rules: "review" if the post contains spam or self-promotion, harassment or hate, illegal activity (including unlicensed sale of alcohol), encouraging underage drinking, personal contact details (phone/email/address), suspicious links, or anything off-topic for a drinks marketplace. Otherwise "allow". categories is a JSON array of the matching labels (empty array when allowed).`;

async function moderate(text: string): Promise<{ verdict: string; categories: string[]; reason: string; model: string | null }> {
  if (!MODERATION_API_KEY) {
    return { verdict: "review", categories: ["unconfigured"], reason: "Moderation model not configured", model: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${MODERATION_API_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${MODERATION_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODERATION_MODEL,
        temperature: 0,
        max_tokens: 300,
        messages: [
          { role: "system", content: MODERATION_PROMPT },
          { role: "user", content: text.slice(0, 4000) },
        ],
      }),
    });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || "";
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("no json in model output");
    const parsed = JSON.parse(m[0]);
    const verdict = parsed.verdict === "allow" ? "allow" : "review";
    return {
      verdict,
      categories: Array.isArray(parsed.categories) ? parsed.categories : [],
      reason: String(parsed.reason || ""),
      model: MODERATION_MODEL,
    };
  } catch (err) {
    // Fail closed: never auto-publish content the model could not screen.
    return { verdict: "review", categories: ["moderation_error"], reason: String((err as Error).message), model: MODERATION_MODEL };
  } finally {
    clearTimeout(timer);
  }
}

async function notifyAdmin(payload: Record<string, unknown>) {
  try {
    await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
      method: "POST",
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ template: "forum_moderation_needed", data: payload }),
    });
  } catch (err) {
    console.error("forum notify admin failed:", err);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const user = getUserFromAuth(req.headers.get("Authorization"));
  if (!user) return json({ error: "You must be signed in to post." }, 401);

  let body: { action?: string; title?: string; body?: string; threadId?: string; category?: string } = {};
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }

  const action = body.action;
  const text = (body.body || "").trim();
  if (!text) return json({ error: "Post body is required." }, 400);
  if (text.length > 4000) return json({ error: "Post is too long (max 4000 characters)." }, 400);

  // ── profile + rate limit ───────────────────────────────────────────────
  const profile = await row(`profiles?select=role,name&id=eq.${user.id}&limit=1`);
  if (!profile) return json({ error: "No profile for this account." }, 403);
  const authorName = String(profile.name || "Member");
  const authorRole = String(profile.role || "searcher");

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  if (action === "create_thread") {
    const title = (body.title || "").trim();
    if (!title) return json({ error: "A title is required." }, 400);
    if (title.length > 160) return json({ error: "Title is too long (max 160 characters)." }, 400);
    const category = CATEGORIES.has(String(body.category || "")) ? String(body.category) : "general";

    const threadsThisHour = await fetch(
      `${SUPABASE_URL}/rest/v1/forum_threads?select=id&user_id=eq.${user.id}&created_at=gte.${since}`,
      { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, Prefer: "count=exact" } },
    );
    const t = await threadsThisHour.json();
    const nThreads = Array.isArray(t) ? t.length : 0;
    if (nThreads >= 5) return json({ error: "You're posting too quickly — try again in a bit." }, 429);

    const mod = await moderate(`${title}\n\n${text}`);
    const status = mod.verdict === "allow" ? "published" : "pending";

    const ins = await fetch(`${SUPABASE_URL}/rest/v1/forum_threads`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json", Prefer: "return=representation",
      },
      body: JSON.stringify({
        user_id: user.id, author_name: authorName, author_role: authorRole,
        title, body: text, category, status, moderation: { verdict: mod.verdict, categories: mod.categories, reason: mod.reason, model: mod.model },
      }),
    });
    const created = ins.ok ? await ins.json() : null;

    if (status === "pending") {
      await notifyAdmin({
        kind: "thread", title, author: authorName, body: text.slice(0, 500),
        categories: mod.categories.join(", ") || "—", reason: mod.reason,
      });
    }
    return json({
      status, verdict: mod.verdict, categories: mod.categories,
      message: status === "published" ? "Your question is live." : "Your question was flagged for review and will appear once approved.",
      item: Array.isArray(created) ? created[0] : created,
    });
  }

  if (action === "create_reply") {
    const threadId = (body.threadId || "").trim();
    if (!threadId) return json({ error: "A thread is required." }, 400);

    const thread = await row(`forum_threads?select=id,status&id=eq.${threadId}&limit=1`);
    if (!thread || thread.status !== "published") return json({ error: "That thread is not open for replies." }, 404);

    // ── entitlement: searchers + admins always; merchants/venues only on a paid tier ──
    const sub = await row(`subscriptions?select=directory_tier&user_id=eq.${user.id}&status=in.(${REPLY_STATUS.join(",")})&order=created_at.desc&limit=1`);
    const tier = sub ? String(sub.directory_tier || "standard") : "standard";
    const canRespond =
      authorRole === "searcher" || authorRole === "admin" ||
      ((authorRole === "merchant" || authorRole === "venue") && tier !== "standard");

    if (!canRespond) {
      return json({ error: "Replying is available on a paid plan.", code: "upgrade_required" }, 403);
    }

    const repliesThisHour = await fetch(
      `${SUPABASE_URL}/rest/v1/forum_replies?select=id&user_id=eq.${user.id}&created_at=gte.${since}`,
      { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, Prefer: "count=exact" } },
    );
    const r = await repliesThisHour.json();
    if (Array.isArray(r) && r.length >= 15) return json({ error: "You're replying too quickly — try again in a bit." }, 429);

    const mod = await moderate(text);
    const status = mod.verdict === "allow" ? "published" : "pending";

    const ins = await fetch(`${SUPABASE_URL}/rest/v1/forum_replies`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json", Prefer: "return=representation",
      },
      body: JSON.stringify({
        thread_id: threadId, user_id: user.id, author_name: authorName, author_role: authorRole,
        body: text, status, moderation: { verdict: mod.verdict, categories: mod.categories, reason: mod.reason, model: mod.model },
      }),
    });
    const created = ins.ok ? await ins.json() : null;

    if (status === "pending") {
      await notifyAdmin({
        kind: "reply", title: "(reply)", author: authorName, body: text.slice(0, 500),
        categories: mod.categories.join(", ") || "—", reason: mod.reason,
      });
    }
    return json({
      status, verdict: mod.verdict, categories: mod.categories,
      message: status === "published" ? "Reply posted." : "Your reply was flagged for review and will appear once approved.",
      item: Array.isArray(created) ? created[0] : created,
    });
  }

  return json({ error: "Unknown action." }, 400);
});
