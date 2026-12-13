-- ============================================================
-- 080_whatsapp_calls.sql — WhatsApp voice calls (Cloud API Calling)
--
-- `calls` is the source of truth for every call: who rang, who took
-- it, how it ended. Meta's call id (`wacid.…`) is unique per account,
-- so a webhook Meta retries can't create a second call.
--
-- Each call also gets one row in `messages` (content_type 'call') so
-- it sits in the chat history, bumps the chat list and opens the 24h
-- customer service window the way Meta does for a customer's call.
-- `messages.call_summary` mirrors the call's state for the bubble; the
-- server rewrites it whenever the call changes.
--
-- Writes go through the server (service role) only: answering is a
-- claim that has to be atomic across every agent's tab and phone.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

ALTER TABLE public.messages
  DROP CONSTRAINT IF EXISTS messages_content_type_check;
ALTER TABLE public.messages
  ADD CONSTRAINT messages_content_type_check
  CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'call'
  ));

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS call_summary JSONB;

CREATE TABLE IF NOT EXISTS public.calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  wa_call_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status TEXT NOT NULL CHECK (status IN (
    'ringing', 'connecting', 'active',
    'ended', 'missed', 'declined', 'rejected', 'unanswered', 'failed'
  )),
  -- SDP for the WebRTC session. The offer is Meta's for an incoming
  -- call and ours for an outgoing one; the answer is the other side's.
  offer_sdp TEXT,
  answer_sdp TEXT,
  -- Who answered an incoming call or placed an outgoing one.
  handled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  answered_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  duration_seconds INTEGER,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, wa_call_id)
);

CREATE INDEX IF NOT EXISTS idx_calls_account_ringing
  ON public.calls (account_id, created_at DESC)
  WHERE status = 'ringing';
CREATE INDEX IF NOT EXISTS idx_calls_conversation
  ON public.calls (conversation_id, created_at DESC);

ALTER TABLE public.calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS calls_select ON public.calls;
CREATE POLICY calls_select ON public.calls
  FOR SELECT USING (is_account_member(account_id));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'calls'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.calls;
  END IF;
END $$;
