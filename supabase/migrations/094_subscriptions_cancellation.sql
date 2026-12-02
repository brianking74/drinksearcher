-- 094_subscriptions_cancellation.sql
--
-- Cancellation through the Stripe portal is scheduled, not immediate: the
-- subscription stays active until the paid period ends. Two things need storing
-- for that state to be visible and honest:
--
--   cancel_at_period_end  the supplier has cancelled; access continues until
--                         current_period_end, then the account drops to Standard
--   cancelled_at          when the subscription actually ended (idempotent marker
--                         for the webhook, and useful in the admin list)
--
-- Both are written by stripe-webhook. Nothing backfills: existing rows predate the
-- feature and their state is already settled.

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS cancel_at_period_end boolean NOT NULL DEFAULT false;

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

DO $test$
DECLARE missing text;
BEGIN
  SELECT string_agg(c, ', ') INTO missing
    FROM unnest(ARRAY['cancel_at_period_end', 'cancelled_at']) AS c
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = c);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '094: missing columns %', missing;
  END IF;
  RAISE NOTICE '094 subscriptions: cancellation state storable';
END
$test$;
