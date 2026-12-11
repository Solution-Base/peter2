ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS broadcast_send_mps integer
    CHECK (broadcast_send_mps BETWEEN 1 AND 1000);

ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS dispatch_started_at timestamptz;

COMMENT ON COLUMN public.accounts.broadcast_send_mps IS
  'Per-broadcast speed cap. NULL uses the WhatsApp number''s throughput tier.';
COMMENT ON COLUMN public.broadcast_recipients.dispatch_started_at IS
  'Claim for the current send attempt while its outcome is pending.';
