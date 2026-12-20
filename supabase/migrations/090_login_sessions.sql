-- ============================================================
-- 090: Login history
-- ============================================================
-- Keeps a record of every session each person signs in with: the
-- device (user agent), the IP address, when it started, when it was
-- last used, and when it was signed out. Each person sees their own
-- history; owners and admins see the history of everyone in their
-- account.
--
-- A session is identified by the `session_id` claim that Supabase puts
-- in every access token, which is the primary key of auth.sessions.
-- Supabase deletes an auth.sessions row on sign-out, so auth.sessions
-- alone only knows the sessions that are live now; this table keeps
-- the history.
--
--   * touch_login_session()  records the caller's current session and
--                            bumps its last_seen_at (the app calls it
--                            on load and every few minutes).
--   * end_login_session()    marks the caller's current session, or all
--                            of them, signed out (called before sign-out).
--   * list_login_sessions()  the history of the caller, or of a member of
--                            the caller's account for owners and admins,
--                            with which session is this device and which
--                            are still signed in.
--
-- The table has RLS on and no policies: every read and write goes
-- through these functions, which check who is asking.

CREATE TABLE IF NOT EXISTS public.login_sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    UUID NOT NULL UNIQUE,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  account_id    UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_agent    TEXT,
  ip            TEXT,
  signed_in_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  signed_out_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS login_sessions_user_idx
  ON public.login_sessions (user_id, signed_in_at DESC);

ALTER TABLE public.login_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.login_sessions FROM anon, authenticated;

-- ---- record the current session ---------------------------
CREATE OR REPLACE FUNCTION public.touch_login_session()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session UUID;
  v_account UUID;
  v_agent TEXT;
  v_ip TEXT;
  v_started TIMESTAMPTZ;
  v_headers JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_session := nullif(auth.jwt() ->> 'session_id', '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    v_session := NULL;
  END;
  -- Tokens without a session (service keys) have nothing to record.
  IF v_session IS NULL THEN
    RETURN;
  END IF;

  -- Already recorded: only move last_seen_at, at most once a minute.
  IF EXISTS (
    SELECT 1 FROM login_sessions WHERE session_id = v_session
  ) THEN
    UPDATE login_sessions
       SET last_seen_at = now()
     WHERE session_id = v_session
       AND user_id = v_uid
       AND signed_out_at IS NULL
       AND last_seen_at < now() - INTERVAL '1 minute';
    RETURN;
  END IF;

  SELECT account_id INTO v_account FROM profiles WHERE user_id = v_uid;
  IF v_account IS NULL THEN
    RETURN;
  END IF;

  -- The device and address the session signed in from, as Supabase
  -- Auth recorded them. If auth.sessions can't be read, fall back to
  -- this request's own headers; cf-connecting-ip is set by Supabase's
  -- edge, unlike x-forwarded-for, which the client can write.
  BEGIN
    SELECT s.user_agent, host(s.ip), s.created_at
      INTO v_agent, v_ip, v_started
      FROM auth.sessions s
     WHERE s.id = v_session AND s.user_id = v_uid;
  EXCEPTION WHEN insufficient_privilege OR undefined_table OR undefined_column THEN
    NULL;
  END;
  IF v_agent IS NULL OR v_ip IS NULL THEN
    BEGIN
      v_headers := nullif(current_setting('request.headers', true), '')::JSONB;
    EXCEPTION WHEN others THEN
      v_headers := NULL;
    END;
    v_agent := coalesce(v_agent, v_headers ->> 'user-agent');
    v_ip := coalesce(v_ip, v_headers ->> 'cf-connecting-ip');
  END IF;

  INSERT INTO login_sessions (
    session_id, user_id, account_id, user_agent, ip, signed_in_at, last_seen_at
  ) VALUES (
    v_session, v_uid, v_account, left(v_agent, 512), left(v_ip, 64),
    coalesce(v_started, now()), now()
  )
  ON CONFLICT (session_id) DO NOTHING;
END;
$$;

-- ---- mark sessions signed out -----------------------------
CREATE OR REPLACE FUNCTION public.end_login_session(
  p_everywhere BOOLEAN DEFAULT false
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_session := nullif(auth.jwt() ->> 'session_id', '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    v_session := NULL;
  END;

  UPDATE login_sessions
     SET signed_out_at = now()
   WHERE user_id = auth.uid()
     AND signed_out_at IS NULL
     AND (p_everywhere OR session_id = v_session);
END;
$$;

-- ---- read the history --------------------------------------
CREATE OR REPLACE FUNCTION public.list_login_sessions(
  p_user_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  user_id UUID,
  user_agent TEXT,
  ip TEXT,
  signed_in_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  signed_out_at TIMESTAMPTZ,
  is_current BOOLEAN,
  is_active BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_target UUID := coalesce(p_user_id, auth.uid());
  v_account UUID;
  v_session UUID;
  v_live UUID[];
  v_known BOOLEAN := true;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT p.account_id INTO v_account FROM profiles p WHERE p.user_id = v_uid;

  -- Someone else's history: owners and admins only, and only for
  -- members of their own account.
  IF v_target <> v_uid THEN
    IF v_account IS NULL
       OR NOT is_account_member(v_account, 'admin')
       OR NOT EXISTS (
         SELECT 1 FROM profiles p
          WHERE p.user_id = v_target AND p.account_id = v_account
       ) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;

  BEGIN
    v_session := nullif(auth.jwt() ->> 'session_id', '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    v_session := NULL;
  END;

  -- Sessions Supabase Auth still holds and that haven't run past their
  -- time limit. If auth.sessions can't be read, a session counts as
  -- signed in until it is marked signed out.
  BEGIN
    SELECT coalesce(array_agg(s.id), '{}')
      INTO v_live
      FROM auth.sessions s
     WHERE s.user_id = v_target
       AND (s.not_after IS NULL OR s.not_after > now());
  EXCEPTION WHEN insufficient_privilege OR undefined_table OR undefined_column THEN
    v_known := false;
  END;

  RETURN QUERY
  SELECT ls.id,
         ls.user_id,
         ls.user_agent,
         ls.ip,
         ls.signed_in_at,
         ls.last_seen_at,
         ls.signed_out_at,
         (v_target = v_uid AND ls.session_id = v_session) AS is_current,
         (ls.signed_out_at IS NULL
           AND (NOT v_known OR ls.session_id = ANY (v_live))) AS is_active
    FROM login_sessions ls
   WHERE ls.user_id = v_target
     -- A member's sessions from before they joined this account stay
     -- private to them.
     AND (v_target = v_uid OR ls.account_id = v_account)
   ORDER BY ls.signed_in_at DESC
   LIMIT 100;
END;
$$;

REVOKE ALL ON FUNCTION public.touch_login_session() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.end_login_session(BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.list_login_sessions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.touch_login_session() TO authenticated;
GRANT EXECUTE ON FUNCTION public.end_login_session(BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_login_sessions(UUID) TO authenticated;
