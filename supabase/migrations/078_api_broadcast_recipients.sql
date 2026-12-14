-- Public API: add people to a broadcast after it was created, and replace
-- the people of a broadcast that has not gone out yet.
--
-- Both broadcast functions lock the broadcast row, so a cron start, a retry
-- or a second call cannot interleave with the change. Recipients carry a
-- contact the API already resolved, so these only write rows.

BEGIN;

-- Adds pending recipients and keeps total_recipients equal to the rows, which
-- planBroadcastStart checks before a scheduled send.
--   draft / scheduled: rows wait for the send          -> 'queued'
--   sent / failed:     a new run starts for these rows -> 'sending'
--   sending:           refused, the caller retries     -> 'busy'
-- The rows go in before the status moves to 'sending', so the run-progress
-- trigger counts them in the new run.
CREATE OR REPLACE FUNCTION public.append_broadcast_recipients(
  p_account_id UUID,
  p_broadcast_id UUID,
  p_rows JSONB
) RETURNS TABLE (result TEXT, run_started_at TIMESTAMPTZ)
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  current_status TEXT;
  added INTEGER;
BEGIN
  SELECT b.status INTO current_status FROM broadcasts b
  WHERE b.id = p_broadcast_id AND b.account_id = p_account_id
  FOR UPDATE;
  IF current_status IS NULL THEN
    RETURN QUERY SELECT 'not_found'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF current_status = 'sending' THEN
    RETURN QUERY SELECT 'busy'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  INSERT INTO broadcast_recipients (broadcast_id, contact_id, status, template_params)
  SELECT p_broadcast_id, (r->>'contact_id')::UUID, 'pending', COALESCE(r->'params', '[]'::JSONB)
  FROM jsonb_array_elements(p_rows) r;
  GET DIAGNOSTICS added = ROW_COUNT;

  IF current_status IN ('draft', 'scheduled') THEN
    UPDATE broadcasts SET total_recipients = COALESCE(total_recipients, 0) + added
    WHERE id = p_broadcast_id;
    RETURN QUERY SELECT 'queued'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE broadcasts b SET total_recipients = COALESCE(b.total_recipients, 0) + added,
    status = 'sending', updated_at = NOW()
  WHERE b.id = p_broadcast_id
  RETURNING 'sending'::TEXT, b.started_at;
END $$;

-- Replaces every recipient of a broadcast that has not gone out yet. Used to
-- keep a scheduled reminder's list equal to the caller's list.
CREATE OR REPLACE FUNCTION public.replace_broadcast_recipients(
  p_account_id UUID,
  p_broadcast_id UUID,
  p_rows JSONB
) RETURNS TEXT
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  current_status TEXT;
  added INTEGER;
BEGIN
  SELECT b.status INTO current_status FROM broadcasts b
  WHERE b.id = p_broadcast_id AND b.account_id = p_account_id
  FOR UPDATE;
  IF current_status IS NULL THEN RETURN 'not_found'; END IF;
  IF current_status NOT IN ('draft', 'scheduled') THEN RETURN 'started'; END IF;

  DELETE FROM broadcast_recipients WHERE broadcast_id = p_broadcast_id;
  INSERT INTO broadcast_recipients (broadcast_id, contact_id, status, template_params)
  SELECT p_broadcast_id, (r->>'contact_id')::UUID, 'pending', COALESCE(r->'params', '[]'::JSONB)
  FROM jsonb_array_elements(p_rows) r;
  GET DIAGNOSTICS added = ROW_COUNT;
  UPDATE broadcasts SET total_recipients = added WHERE id = p_broadcast_id;
  RETURN 'replaced';
END $$;

REVOKE ALL ON FUNCTION public.append_broadcast_recipients(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.replace_broadcast_recipients(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.append_broadcast_recipients(UUID, UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.replace_broadcast_recipients(UUID, UUID, JSONB) TO service_role;

COMMIT;
