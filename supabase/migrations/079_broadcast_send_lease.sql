-- Batched broadcast delivery (BROADCAST_DELIVERY_MODE=batched, the
-- default on Vercel) sends a broadcast over several short runs. The lease
-- lets only one run send a broadcast at a time, and tells the broadcast
-- cron when a run has ended or died so it can pick the broadcast back up.
ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS send_lease_until timestamptz;

COMMENT ON COLUMN public.broadcasts.send_lease_until IS
  'Batched delivery: the run sending this broadcast holds it until this time. NULL: no batched run has held it since the broadcast last started sending.';

-- The cron looks for sending broadcasts whose lease has run out.
CREATE INDEX IF NOT EXISTS broadcasts_send_lease_idx
  ON public.broadcasts (send_lease_until)
  WHERE status = 'sending' AND send_lease_until IS NOT NULL;

-- Same as 072, plus: every new run (a start or a retry) begins without a
-- lease, so a lease left over from an earlier run can't make the cron
-- treat the new run as one that stopped.
CREATE OR REPLACE FUNCTION public.track_broadcast_run_progress() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status = 'sending' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.started_at := now();
      NEW.completed_at := NULL;
      NEW.send_run_total := NEW.total_recipients;
      NEW.send_run_baseline := 0;
      NEW.send_run_pending := 0;
      NEW.send_lease_until := NULL;
    ELSIF OLD.status <> 'sending' THEN
      NEW.started_at := now();
      NEW.completed_at := NULL;
      SELECT count(*) INTO NEW.send_run_total FROM broadcast_recipients WHERE broadcast_id = NEW.id AND status = 'pending';
      NEW.send_run_pending := NEW.send_run_total;
      SELECT count(*) INTO NEW.send_run_baseline FROM broadcast_recipients
        WHERE broadcast_id = NEW.id AND status IN ('sent', 'delivered', 'read', 'replied', 'failed');
      NEW.send_lease_until := NULL;
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'sending' THEN
    NEW.completed_at := now();
  END IF;
  RETURN NEW;
END $$;
