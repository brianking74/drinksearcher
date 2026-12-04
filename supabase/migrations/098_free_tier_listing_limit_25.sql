-- 098_free_tier_listing_limit_25.sql — free tier is 25 products, not 10
--
-- The free allowance was raised to 25 in three places:
--   * assets/js/features.js      freeListingLimit: 25
--   * the Starter pricing card   "25 product listings"
--   * stripe-webhook ENTITLEMENTS merchant_starter listing_limit: 25
--
-- but enforce_listing_limit() still hard-coded the old 10. A free supplier
-- therefore hit "Listing limit reached (10)" on their 11th product while the
-- dashboard told them they had 15 left. Marketing, the dashboard and the
-- database must agree, so the number lives here as well as in features.js.
--
-- Everything else about the function is unchanged from 021.

CREATE OR REPLACE FUNCTION enforce_listing_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  has_sub BOOLEAN;
  lim      INTEGER;
  cnt      INTEGER;
  free_lim CONSTANT INTEGER := 25;
BEGIN
  -- Seed/admin inserts with no supplier account are exempt
  IF NEW.submitted_by IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM subscriptions
     WHERE user_id = NEW.submitted_by
       AND status IN ('active','trialing')
  ) INTO has_sub;

  -- No subscription row = free tier
  IF NOT has_sub THEN
    SELECT count(*) INTO cnt
      FROM drinks
     WHERE submitted_by = NEW.submitted_by
       AND status <> 'rejected';
    IF cnt >= free_lim THEN
      RAISE EXCEPTION 'Listing limit reached (%). Upgrade to list more.', free_lim;
    END IF;
    RETURN NEW;
  END IF;

  SELECT listing_limit INTO lim
    FROM subscriptions
   WHERE user_id = NEW.submitted_by
     AND status IN ('active','trialing')
   ORDER BY created_at DESC
   LIMIT 1;

  -- NULL listing_limit = unlimited (Premium)
  IF lim IS NULL THEN
    RETURN NEW;
  END IF;

  IF lim <= 0 THEN
    RAISE EXCEPTION 'Your plan does not include product listings.';
  END IF;

  SELECT count(*) INTO cnt
    FROM drinks
   WHERE submitted_by = NEW.submitted_by
     AND status <> 'rejected';

  IF cnt >= lim THEN
    RAISE EXCEPTION 'Listing limit reached (%). Upgrade to list more.', lim;
  END IF;

  RETURN NEW;
END;
$$;
