-- story-tick and story-ai-worker run every 10 seconds, and pg_cron logs each
-- run in cron.job_run_details. Nothing removed those rows: by December 2026
-- they took 528 MB, 97% of the database and over the Free plan's 0.5 GB.
-- Empty the history once to give that space back, then keep three days, enough
-- to look into a failure after a weekend. A database without pg_cron, such as
-- the test database, skips this.
do $$
begin
  if to_regnamespace('cron') is null then return; end if;
  truncate cron.job_run_details;
  -- Scheduling an existing job name replaces it, so this can run again.
  perform cron.schedule(
    'story-cron-history-cleanup',
    '30 18 * * *', -- 03:30 in Korea, after story-maintenance at 03:10
    $job$delete from cron.job_run_details where end_time < now() - interval '3 days'$job$
  );
end $$;
