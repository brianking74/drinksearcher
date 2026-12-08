-- 100_listing_health_daily.sql — one listing-health email a day, not four
--
-- ds-check-links was scheduled at 17 */6 * * * because it both checks links and
-- emails a health summary. Four summaries a day is noise, so the job now runs
-- once daily at 00:17 UTC (08:17 HKT).
--
-- Trade-off worth knowing: dead-link detection also becomes daily. If faster
-- detection is wanted later, split the job — check every 6h, email once a day —
-- rather than re-running the whole function.

DO $$
DECLARE
  v_cmd text;
BEGIN
  -- Read the command BEFORE unscheduling: afterwards the row is gone and the
  -- schedule would be recreated with a NULL command.
  SELECT command INTO v_cmd FROM cron.job WHERE jobname = 'ds-check-links';
  IF v_cmd IS NULL THEN
    RAISE NOTICE '100: ds-check-links is not scheduled; nothing to reschedule.';
    RETURN;
  END IF;

  PERFORM cron.unschedule('ds-check-links');
  PERFORM cron.schedule('ds-check-links', '17 0 * * *', v_cmd);
  RAISE NOTICE '100: ds-check-links rescheduled to daily (17 0 * * *, 08:17 HKT).';
EXCEPTION WHEN others THEN
  RAISE NOTICE '100: could not reschedule ds-check-links (%). It must be set by hand in Database > Cron Jobs.', SQLERRM;
END $$;
