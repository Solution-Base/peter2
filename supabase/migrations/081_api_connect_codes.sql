-- One-time codes for the /connect page, which hands another app an API key.

BEGIN;

-- One-time codes from the Connect page. Only the hash is kept; the app that
-- asked exchanges the code once, with the PKCE verifier, for an API key.
CREATE TABLE IF NOT EXISTS public.api_connect_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash TEXT NOT NULL UNIQUE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_api_connect_codes_expires ON public.api_connect_codes(expires_at);
-- No policies: only the server, with the service role, reads or writes it.
ALTER TABLE public.api_connect_codes ENABLE ROW LEVEL SECURITY;

COMMIT;
