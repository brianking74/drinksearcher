-- 101_backfill_starter_listing_limit.sql — existing starter subscriptions still cap at 10
--
-- The free/starter allowance is 25 in features.js, the Starter card, the
-- stripe-webhook entitlements and enforce_listing_limit(). But subscription
-- rows created before that change still carry listing_limit = 10, and the
-- dashboard trusts the row over the constant. Hi-Spirits hit "Your plan allows
-- 10 listings" while holding a merchant_starter plan.
--
-- Backfill the stale rows. Nothing else about the tier changes.

update public.subscriptions
   set listing_limit = 25,
       updated_at = now()
 where plan = 'merchant_starter'
   and listing_limit = 10;

-- Belt and braces: a starter row that is not 25 and not the "no listings"
-- zero should be visible rather than silently capping at some ancient number.
do $$
declare
  bad integer;
begin
  select count(*) into bad
    from public.subscriptions
   where plan = 'merchant_starter'
     and listing_limit is not null
     and listing_limit not in (25);
  if bad > 0 then
    raise notice '101: % merchant_starter row(s) still carry a non-25 limit; review by hand.', bad;
  end if;
end $$;
