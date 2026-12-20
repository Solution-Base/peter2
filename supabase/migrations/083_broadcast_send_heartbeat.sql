-- A running send writes send_heartbeat_at every 30 seconds. When a send
-- stops making progress (the server restarted or crashed mid-send), the
-- broadcast cron closes it after 5 minutes: unsent recipients become
-- failed with "Interrupted — retry to resume", so Retry resumes them.
-- Without this, such a broadcast showed "Sending" forever.
-- No broadcast is sent, scheduled or resent by this migration.
ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS send_heartbeat_at timestamptz;

COMMENT ON COLUMN public.broadcasts.send_heartbeat_at IS
  'Last time a running send reported progress. NULL until the first report of a run; started_at counts before that.';

CREATE INDEX IF NOT EXISTS broadcasts_sending_idx
  ON public.broadcasts (started_at)
  WHERE status = 'sending';
