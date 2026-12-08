BEGIN;

ALTER TABLE public.accounts
  ALTER COLUMN broadcast_send_mps SET DEFAULT 2;

UPDATE public.accounts
SET broadcast_send_mps = 2
WHERE broadcast_send_mps IS NULL;

ALTER TABLE public.accounts
  ALTER COLUMN broadcast_send_mps SET NOT NULL;

COMMENT ON COLUMN public.accounts.broadcast_send_mps IS
  'Required workspace broadcast speed in messages per second, capped by WhatsApp throughput at send time.';

COMMIT;
