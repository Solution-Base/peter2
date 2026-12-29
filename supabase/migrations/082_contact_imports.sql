-- Contact CSV imports run on the server; the import window reads progress
-- and the report from here.

BEGIN;

CREATE TABLE IF NOT EXISTS public.contact_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  progress JSONB,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contact_imports_account_created
  ON public.contact_imports(account_id, created_at);
-- No policies: only the server, with the service role, reads or writes it.
ALTER TABLE public.contact_imports ENABLE ROW LEVEL SECURITY;

COMMIT;
