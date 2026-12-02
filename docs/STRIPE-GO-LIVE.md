# Going live with Stripe billing

Current state (checked 2026-12-01): `create-checkout` resolves every plan to a
**test-mode** Price. `livemode: false` for all five:

| plan | env var | test price | amount |
|---|---|---|---|
| merchant_enhanced | STRIPE_PRICE_MERCHANT_ENHANCED | price_1UTBgARvWcHdbktuQfDdJqG6 | HK$388 / mo |
| merchant_featured | STRIPE_PRICE_MERCHANT_FEATURED | price_1UTBjgRvWcHdbktulWRRZtwl | HK$888 / mo |
| merchant_premium | STRIPE_PRICE_MERCHANT_PREMIUM | price_1UTBeYRvWcHdbktu5GCr1AqC | HK$2,480 / mo |
| venue_enhanced | STRIPE_PRICE_VENUE_FEATURED | price_1UTBhgRvWcHdbktu0K5Cn7TA | HK$388 / mo |
| venue_enhanced_events | STRIPE_PRICE_VENUE_ENHANCED | price_1UTBihRvWcHdbkturJJhGCvr | HK$688 / mo |

## Why the test price IDs cannot be reused

Live mode is a separate data universe inside the same Stripe account. Products,
prices, customers, subscriptions and webhook endpoints created in test mode do
not exist in live mode — the same `price_…` string is simply unknown to the live
API. "Switching to live" therefore means creating the five plans again in live
mode and pointing the secrets at the new IDs.

Stripe prices are immutable: an amount cannot be edited, only retired and
replaced. Whatever amount is created live is the amount charged until a new
price is created and the secret swapped again.

## The switch, mechanically

`scripts/stripe-go-live.mjs` does all of it and is safe to re-run:

```
node scripts/stripe-go-live.mjs            # dry run — reads Stripe, changes nothing
node scripts/stripe-go-live.mjs --apply    # create prices + endpoint, set secrets
```

With no `STRIPE_LIVE_KEY` in the environment the script prompts for the key with
echo off (`stty -echo`), so the key never enters shell history, the process
argument list, or the terminal scrollback. Use this rather than `read -p`, which
is bash-only: in zsh (macOS default) `-p` means "read from coprocess" and fails
with `read: -p: no coprocess`.

It:

1. refuses any key that is not `sk_live_…`
2. refuses to continue if the account has `charges_enabled = false` or incomplete
   verification (money cannot be taken either way, so failing early is cheaper)
3. creates (or reuses, via `lookup_key`) a Product + monthly HKD Price per plan —
   re-running can never produce duplicate prices
4. creates the live webhook endpoint `…/functions/v1/stripe-webhook` subscribed to
   `checkout.session.completed`, `customer.subscription.updated`,
   `customer.subscription.deleted` — the three events the function handles — and
   captures its signing secret
5. writes seven Supabase secrets: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and
   the five `STRIPE_PRICE_*`
6. calls `create-checkout` with `{action:"diagnose"}` and prints, per plan, the
   amount and whether it is LIVE

If a live endpoint for that URL already exists, Stripe will not reveal its
signing secret a second time. Two ways through:

- roll the secret in the dashboard, save it to `~/.stripe-webhook.key`
  (`chmod 600`), re-run — the script picks it up; or
- `--rotate-webhook`: create a fresh endpoint, capture the secret Stripe returns
  on creation, then delete the old one. The new endpoint exists before the old is
  removed, so deliveries never stop; duplicate deliveries during the overlap are
  absorbed by the `event_id` dedupe in `stripe_webhook_log`.

## After the switch

- The moment `STRIPE_SECRET_KEY` is live, every upgrade click charges a real card.
- Do one real end-to-end purchase with a genuine card, confirm the `subscriptions`
  row appears with the right `directory_tier` and `listing_limit`, then refund and
  cancel it in Stripe. The webhook writes the row, so this also proves the live
  signing secret is right.
- `stripe_webhook_log` should show `outcome = processed` for that event. If it
  shows `signature_failed`, the webhook secret is from test mode.

## Existing test-mode data

Seven active rows in `subscriptions` predate the switch. Four `merchant_enhanced`
(two with test-mode `stripe_subscription_id`), two `merchant_starter` (free, no
Stripe IDs), one `venue_enhanced` (test-mode subscription).

Nothing breaks when the key changes — entitlements are read from the table, not
from Stripe. But a cancellation of those test subscriptions can never arrive from
the live webhook, so they are effectively comps. Options:

- leave them (fine if they are your own test accounts), or
- null out their `stripe_subscription_id` / `stripe_customer_id` so they read as
  comped rather than "managed by Stripe" in the admin panel.

## Rollback

Set `STRIPE_SECRET_KEY` back to the test key and restore the five `price_…`
values above with
`npx supabase secrets set --project-ref kktlbznmhxaortogqspy …`.
Prices already created live stay in Stripe, inert, and are reused on the next run
because of the `lookup_key`.
