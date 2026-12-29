-- A broadcast another app (e.g. Ekklesia) prepared through the API for the
-- wizard to open filled in. Nothing is sent from it: a person checks it in
-- the wizard and sends it from there.

BEGIN;

CREATE TABLE IF NOT EXISTS public.broadcast_handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '7 days'
);
CREATE INDEX IF NOT EXISTS idx_broadcast_handoffs_account_expires
  ON public.broadcast_handoffs(account_id, expires_at);
-- No policies: only the server, with the service role, reads or writes it.
ALTER TABLE public.broadcast_handoffs ENABLE ROW LEVEL SECURITY;

COMMIT;
