-- ============================================================
-- 081_push_devices.sql — phones that ring for WhatsApp calls
--
-- One row per installed copy of the mobile app that has signed in.
-- `token` is where the push goes: a Firebase Cloud Messaging token.
-- Only Android rings for now; `platform` and `kind` leave room for
-- iPhones, which need Apple's VoIP push. `ring_calls` is the
-- "Ring this phone for calls" switch in the app; it belongs to the
-- phone, not the person, so someone can have their work phone ring and
-- their tablet stay quiet.
--
-- The server writes these (service role) on the signed-in user's
-- behalf; people can read their own rows.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.push_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android')),
  kind TEXT NOT NULL CHECK (kind IN ('fcm')),
  token TEXT NOT NULL UNIQUE,
  ring_calls BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_devices_ring
  ON public.push_devices (account_id)
  WHERE ring_calls;
CREATE INDEX IF NOT EXISTS idx_push_devices_user
  ON public.push_devices (user_id);

ALTER TABLE public.push_devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS push_devices_select_own ON public.push_devices;
CREATE POLICY push_devices_select_own ON public.push_devices
  FOR SELECT USING (user_id = auth.uid());
