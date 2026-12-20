-- Each broadcast keeps its own send speed. A new broadcast starts from the
-- workspace speed (accounts.broadcast_send_mps), and anyone who can send
-- broadcasts may change it while it is scheduled, sending, or before a
-- retry. A running send picks a change up within a few seconds.
-- NULL (every broadcast created before this) keeps using the workspace speed.
-- No broadcast is sent, scheduled or resent by this migration.
ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS send_mps integer
    CHECK (send_mps BETWEEN 1 AND 1000);

COMMENT ON COLUMN public.broadcasts.send_mps IS
  'This broadcast''s speed in messages per second, capped by the WhatsApp throughput at send time. NULL uses accounts.broadcast_send_mps.';
