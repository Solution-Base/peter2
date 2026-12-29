-- A broadcast saved from a hand-off (085) keeps the hand-off's id, so the app
-- that prepared it can ask how it went after the hand-off itself expires.
-- first_started_at is when it first began sending: started_at moves with
-- every run (a retry, people added later).

BEGIN;

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS handoff_id UUID,
  ADD COLUMN IF NOT EXISTS first_started_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_broadcasts_handoff
  ON public.broadcasts(account_id, handoff_id) WHERE handoff_id IS NOT NULL;

UPDATE public.broadcasts SET first_started_at = started_at
  WHERE first_started_at IS NULL AND started_at IS NOT NULL;

-- Runs after track_broadcast_run_progress (triggers of one kind run in name order).
CREATE OR REPLACE FUNCTION public.track_broadcast_started_once() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.started_at IS NOT NULL AND NEW.first_started_at IS NULL THEN
    NEW.first_started_at := NEW.started_at;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS track_broadcast_started_once ON public.broadcasts;
CREATE TRIGGER track_broadcast_started_once BEFORE INSERT OR UPDATE OF status ON public.broadcasts
  FOR EACH ROW EXECUTE FUNCTION public.track_broadcast_started_once();

COMMIT;
