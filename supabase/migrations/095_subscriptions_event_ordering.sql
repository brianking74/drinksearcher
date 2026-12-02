-- 095_subscriptions_event_ordering.sql
--
-- Stripe does not guarantee delivery order. Two events generated seconds apart
-- (resume, then cancel) can arrive reversed, and whoever writes last wins — which
-- is how a cancelled subscription ended up stored as active on 2026-12-02.
--
-- stripe_event_at records the Stripe event timestamp that produced the current
-- row state, so the webhook can drop any event older than what it already has.

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS stripe_event_at timestamptz;

COMMENT ON COLUMN public.subscriptions.stripe_event_at IS
  'event.created of the last Stripe event applied to this row; older events are ignored';

DO $test$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'subscriptions'
       AND column_name = 'stripe_event_at') THEN
    RAISE EXCEPTION '095: stripe_event_at missing';
  END IF;
  RAISE NOTICE '095 subscriptions: event ordering storable';
END
$test$;
