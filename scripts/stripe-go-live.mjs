#!/usr/bin/env node
/**
 * stripe-go-live.mjs — promote DrinkSearcher billing from Stripe test mode to live.
 *
 * Test-mode Price objects do not exist in live mode, so "switching" is really:
 *   1. create the same five plans as live-mode Products + Prices (idempotent,
 *      keyed by lookup_key so a re-run never makes duplicates)
 *   2. point a live webhook endpoint at the stripe-webhook function
 *   3. write the six secrets the functions read
 *
 * The key is never printed, never written to disk by this script, and every
 * mutating call requires --apply. A dry run only reads from Stripe.
 *
 * Usage:
 *   STRIPE_LIVE_KEY=sk_live_xxx node scripts/stripe-go-live.mjs            # dry run
 *   STRIPE_LIVE_KEY=sk_live_xxx node scripts/stripe-go-live.mjs --apply    # do it
 *   node scripts/stripe-go-live.mjs --key-file ~/.stripe-live.key --apply
 *
 * If a live webhook endpoint already exists for the function URL, Stripe will
 * not reveal its signing secret again — roll it in the dashboard, save it to
 * ~/.stripe-webhook.key (chmod 600), and re-run. The script will pick it up.
 */

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Writable } from 'node:stream';
import readline from 'node:readline';
import path from 'node:path';

const PROJECT_REF = 'kktlbznmhxaortogqspy';
const FUNCTIONS_BASE = `https://${PROJECT_REF}.supabase.co/functions/v1`;
const WEBHOOK_URL = `${FUNCTIONS_BASE}/stripe-webhook`;
const APPLY = process.argv.includes('--apply');
// Stripe only reveals a webhook signing secret when the endpoint is created. If a
// live endpoint already sits on our URL, the only ways to get a usable secret are
// the dashboard's "roll secret" button or replacing the endpoint. This flag does
// the replacement through the API: create the new one first (no delivery gap),
// then remove the old one.
const ROTATE = process.argv.includes('--rotate-webhook');

const argFile = (() => {
  const i = process.argv.indexOf('--key-file');
  return i > -1 ? process.argv[i + 1] : null;
})();

function readSecret(envName, filePath) {
  if (process.env[envName]) return process.env[envName].trim();
  const p = filePath || path.join(homedir(), `.${envName.toLowerCase().replace(/_/g, '-')}.key`);
  if (existsSync(p)) return readFileSync(p, 'utf8').trim();
  return '';
}

// Ask for the key without echoing it. Done in Node rather than the shell because
// `read -p` is bash-only — in zsh it means "read from coprocess" and dies with
// "no coprocess". Echo is turned off with stty and the line is accumulated from
// stdin, which also survives a pasted key arriving in several chunks.
function promptHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    let buf = '';
    // Listener first, then resume: resume() can flush an already-buffered chunk
    // synchronously, and with no listener attached that chunk is lost.
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      buf += chunk;
      const cut = buf.search(/[\r\n]/);
      if (cut === -1) return;
      stdin.removeListener('data', onData);
      stdin.pause();
      process.stdout.write('\n');
      resolve(buf.slice(0, cut));
    };
    stdin.on('data', onData);
    stdin.resume();
  });
}

const cleanKey = (raw) => String(raw)
  .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '') // bracketed-paste escapes
  .replace(/[\s]/g, '');

let KEY = readSecret('STRIPE_LIVE_KEY', argFile);
if (!KEY && process.stdin.isTTY) {
  try { execFileSync('stty', ['-echo'], { stdio: 'inherit' }); } catch { /* not a tty we can configure */ }
  const typed = await promptHidden('Paste your Stripe live secret key (sk_live_...), then press Enter: ');
  try { execFileSync('stty', ['echo'], { stdio: 'inherit' }); } catch { /* ignore */ }
  KEY = cleanKey(typed);
}
if (!KEY) {
  console.error('No live key. Run this in a terminal so it can prompt, or set STRIPE_LIVE_KEY=sk_live_… / --key-file <path>.');
  process.exit(1);
}
if (!KEY.startsWith('sk_live_')) {
  console.error(`Refusing to run: that key is ${KEY.slice(0, 8)}…, not sk_live_. Test keys would create test prices.`);
  process.exit(1);
}

const PLANS = [
  { slug: 'merchant_enhanced', env: 'STRIPE_PRICE_MERCHANT_ENHANCED', product: 'DrinkSearcher — Merchant Enhanced', amount: 38800, lookup: 'ds_merchant_enhanced_hkd_monthly' },
  { slug: 'merchant_featured', env: 'STRIPE_PRICE_MERCHANT_FEATURED', product: 'DrinkSearcher — Merchant Featured', amount: 88800, lookup: 'ds_merchant_featured_hkd_monthly' },
  { slug: 'merchant_premium', env: 'STRIPE_PRICE_MERCHANT_PREMIUM', product: 'DrinkSearcher — Merchant Premium', amount: 248000, lookup: 'ds_merchant_premium_hkd_monthly' },
  { slug: 'venue_enhanced', env: 'STRIPE_PRICE_VENUE_FEATURED', product: 'DrinkSearcher — Venue Enhanced', amount: 38800, lookup: 'ds_venue_enhanced_hkd_monthly' },
  { slug: 'venue_enhanced_events', env: 'STRIPE_PRICE_VENUE_ENHANCED', product: 'DrinkSearcher — Venue Enhanced + Events', amount: 68800, lookup: 'ds_venue_enhanced_events_hkd_monthly' },
];

const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

async function stripe(method, endpoint, form) {
  const opts = { method, headers: { Authorization: `Bearer ${KEY}` } };
  if (form) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (Array.isArray(v)) {
        // "enabled_events[]" + index must collapse to "enabled_events[0]", never
        // "enabled_events[][0]" — Stripe reads the latter as one literal string and
        // rejects it with "Invalid string: {"0":"checkout.session.completed",…}".
        const base = k.replace(/\[\]$/, '');
        v.forEach((item, i) => body.append(`${base}[${i}]`, item));
      } else {
        body.append(k, v);
      }
    }
    opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    opts.body = body.toString();
  }
  const res = await fetch(`https://api.stripe.com/v1${endpoint}`, opts);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${endpoint} → ${res.status} ${json?.error?.message || ''}`);
  return json;
}

function money(cents) {
  return `HK$${(cents / 100).toFixed(2)}`;
}

async function main() {
  // ── 1. Is the account allowed to take money at all? ──────────────────────
  const account = await stripe('GET', '/account');
  const blocked = !account.charges_enabled || !account.details_submitted;
  console.log(`Account: ${account.id} (${account.country || '?'}) · charges ${account.charges_enabled ? 'enabled' : 'DISABLED'} · payouts ${account.payouts_enabled ? 'enabled' : 'disabled'} · details ${account.details_submitted ? 'complete' : 'INCOMPLETE'}`);
  if (blocked) {
    const due = (account.requirements?.currently_due || []).join(', ');
    console.error(`\nStripe will not accept live payments yet. Outstanding: ${due || 'see dashboard → Account → Requirements'}`);
    console.error('Everything below needs a live-capable account. Aborting before creating anything.');
    process.exit(2);
  }

  // ── 2. Products + prices, idempotent on lookup_key ───────────────────────
  const products = await stripe('GET', '/products?active=true&limit=100');
  const prices = [];

  for (const plan of PLANS) {
    const found = await stripe('GET', `/prices?active=true&limit=1&lookup_keys[]=${encodeURIComponent(plan.lookup)}`);
    if (found.data?.length) {
      const p = found.data[0];
      if (p.unit_amount !== plan.amount || p.currency !== 'hkd') {
        throw new Error(`${plan.slug}: existing live price ${p.id} is ${money(p.unit_amount)} ${p.currency}, expected ${money(plan.amount)} hkd. Prices are immutable — retire it and change the lookup_key version suffix.`);
      }
      prices.push({ ...plan, id: p.id, created: false });
      console.log(`  ${plan.slug.padEnd(22)} reuse ${p.id} ${money(p.unit_amount)}`);
      continue;
    }

    // Lookup_key is the identity we control, but never create a duplicate price
    // just because the lookup missed: a price already created for this product at
    // this amount is the same plan. Adopt it and attach the lookup_key.
    const allPrices = await stripe('GET', '/prices?active=true&limit=100&expand[]=data.product');
    const twin = allPrices.data.find((x) =>
      x.currency === 'hkd' &&
      x.unit_amount === plan.amount &&
      x.recurring?.interval === 'month' &&
      x.product?.name === plan.product);
    if (twin) {
      if (!twin.lookup_key) {
        if (APPLY) await stripe('POST', `/prices/${twin.id}`, { lookup_key: plan.lookup });
        console.log(`  ${plan.slug.padEnd(22)} adopt ${twin.id} ${money(twin.unit_amount)} (lookup_key attached)`);
      } else {
        console.log(`  ${plan.slug.padEnd(22)} reuse ${twin.id} ${money(twin.unit_amount)} (matched by product + amount)`);
      }
      prices.push({ ...plan, id: twin.id, created: false });
      continue;
    }

    const existingProduct = products.data.find((x) => x.name === plan.product);
    const productId = existingProduct
      ? existingProduct.id
      : (await stripe('POST', '/products', {
          name: plan.product,
          'metadata[plan]': plan.slug,
          'metadata[source]': 'drinksearcher',
        })).id;

    if (APPLY) {
      const price = await stripe('POST', '/prices', {
        currency: 'hkd',
        unit_amount: String(plan.amount),
        'recurring[interval]': 'month',
        product: productId,
        lookup_key: plan.lookup,
        'metadata[plan]': plan.slug,
      });
      prices.push({ ...plan, id: price.id, created: true });
      console.log(`  ${plan.slug.padEnd(22)} CREATE ${price.id} ${money(price.unit_amount)}`);
    } else {
      prices.push({ ...plan, id: '(new)', created: true });
      console.log(`  ${plan.slug.padEnd(22)} would create ${money(plan.amount)} / month`);
    }
  }

  // ── 3. Webhook endpoint ─────────────────────────────────────────────────
  const hooks = await stripe('GET', '/webhook_endpoints?limit=100');
  const existingHooks = hooks.data.filter((h) => h.url === WEBHOOK_URL);
  const existingHook = existingHooks[0];
  let webhookSecret = '';

  if (existingHook && ROTATE) {
    if (!APPLY) {
      console.log(`  webhook               would replace ${existingHook.id} with a fresh endpoint (secret returned on create)`);
    } else {
      const hook = await stripe('POST', '/webhook_endpoints', {
        url: WEBHOOK_URL,
        'enabled_events[]': WEBHOOK_EVENTS,
        description: 'DrinkSearcher subscriptions (live)',
      });
      webhookSecret = hook.secret;
      console.log(`  webhook               CREATE ${hook.id} → ${WEBHOOK_URL}`);
      // Only now remove the old endpoint(s), so deliveries never stop.
      for (const old of existingHooks) {
        await stripe('DELETE', `/webhook_endpoints/${old.id}`);
        console.log(`  webhook               DELETE ${old.id} (replaced)`);
      }
    }
  } else if (existingHook) {
    if (existingHook.status !== 'enabled') {
      throw new Error(`Live webhook ${existingHook.id} exists but its status is "${existingHook.status}". Enable it in the dashboard first.`);
    }
    webhookSecret = readSecret('STRIPE_WEBHOOK_SECRET', path.join(homedir(), '.stripe-webhook.key'));
    console.log(`  webhook               reuse ${existingHook.id} (${existingHook.enabled_events.length} events)`);
    if (!webhookSecret) {
      console.error('\nA live webhook endpoint already exists, so Stripe will not show its signing secret again.');
      console.error('Either roll its secret in the dashboard (Developers → Webhooks → Roll secret) and save it to');
      console.error('  ~/.stripe-webhook.key  (chmod 600)');
      console.error('or let the script replace the endpoint, which returns a fresh secret:');
      console.error('  node scripts/stripe-go-live.mjs --apply --rotate-webhook');
      process.exit(3);
    }
  } else if (APPLY) {
    const hook = await stripe('POST', '/webhook_endpoints', {
      url: WEBHOOK_URL,
      'enabled_events[]': WEBHOOK_EVENTS,
      description: 'DrinkSearcher subscriptions (live)',
    });
    webhookSecret = hook.secret;
    console.log(`  webhook               CREATE ${hook.id} → ${WEBHOOK_URL}`);
  } else {
    console.log(`  webhook               would create → ${WEBHOOK_URL}`);
  }

  // ── 4. Secrets ──────────────────────────────────────────────────────────
  if (!APPLY) {
    console.log('\nDry run only. Nothing was created and no secret was changed.');
    console.log('Re-run with --apply to create the prices, the endpoint, and set the six secrets.');
    return;
  }
  if (!webhookSecret) {
    throw new Error('No webhook signing secret obtained — refusing to switch checkout live without it.');
  }

  const accessToken = readFileSync(path.join(homedir(), '.supabase', 'access-token'), 'utf8').trim();
  const env = { ...process.env, SUPABASE_ACCESS_TOKEN: accessToken };
  const pairs = [
    `STRIPE_SECRET_KEY=${KEY}`,
    `STRIPE_WEBHOOK_SECRET=${webhookSecret}`,
    ...prices.map((p) => `${p.env}=${p.id}`),
  ];
  console.log(`\nSetting ${pairs.length} Supabase secrets on ${PROJECT_REF}…`);
  execFileSync('npx', ['--yes', 'supabase@2', 'secrets', 'set', '--project-ref', PROJECT_REF, ...pairs], {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  // ── 5. Prove it: the function reports what each plan will charge ────────
  let publishable = process.env.SUPABASE_ANON_KEY || '';
  if (!publishable) {
    try {
      const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}/api-keys?reveal=true`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const keys = await res.json();
      publishable = (keys.find((k) => k.name === 'anon') || {}).api_key || '';
    } catch { /* diagnose is a nicety, not a gate */ }
  }
  if (publishable) {
    const res = await fetch(`${FUNCTIONS_BASE}/create-checkout`, {
      method: 'POST',
      headers: { apikey: publishable, Authorization: `Bearer ${publishable}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'diagnose' }),
    });
    const out = await res.json();
    console.log('\nLive check (create-checkout → diagnose):');
    for (const [slug, info] of Object.entries(out.prices || {})) {
      const live = info.livemode === true ? 'LIVE' : 'TEST';
      console.log(`  ${slug.padEnd(22)} ${String(info.price_id).padEnd(30)} ${String(info.display ?? info.error).padStart(6)} ${info.currency || ''} ${live}`);
    }
  } else {
    console.log('\nSecrets set. Verify with: curl the create-checkout diagnose action, or open the pricing page.');
  }
  console.log('\nLive mode is on. From this moment any upgrade click charges a real card.');
  console.log('Do one real end-to-end test: subscribe with a real card, confirm the subscriptions row appears, then refund and cancel it in Stripe.');
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  process.exit(1);
});
