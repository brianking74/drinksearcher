-- 103_one_listing_health_email.sql — stop the double daily notification.
--
-- Two jobs were mailing the same numbers twelve minutes apart:
--   ds-listing-digest  00:05 UTC (08:05 HKT) - dead/stale/price review
--   ds-check-links     00:17 UTC (08:17 HKT) - dead/stale, after re-checking links
--
-- Worse than duplicate: the digest went out BEFORE the link check, so its
-- dead/stale counts described yesterday's run, then a second email corrected
-- them. The digest is now the only notification and runs after the check, and
-- check-links only mails when called with ?notify=1.

do $$
declare
  v_links_cmd   text;
  v_digest_cmd  text;
begin
  select command into v_links_cmd  from cron.job where jobname = 'ds-check-links';
  select command into v_digest_cmd from cron.job where jobname = 'ds-listing-digest';

  if v_links_cmd is null or v_digest_cmd is null then
    raise exception '103: expected both ds-check-links and ds-listing-digest to exist';
  end if;

  perform cron.unschedule('ds-check-links');
  perform cron.unschedule('ds-listing-digest');

  -- 08:05 HKT: re-check the links first.
  perform cron.schedule('ds-check-links', '5 0 * * *', v_links_cmd);

  -- 08:25 HKT: one email, after the check has written its results.
  perform cron.schedule('ds-listing-digest', '25 0 * * *', v_digest_cmd);

  raise notice '103: check-links 08:05 HKT, listing-digest 08:25 HKT (single email).';
end $$;
