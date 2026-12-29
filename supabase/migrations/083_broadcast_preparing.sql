-- A new broadcast is saved first as 'preparing', so it shows in the list
-- while its people are found and saved.

BEGIN;

ALTER TABLE public.broadcasts DROP CONSTRAINT IF EXISTS broadcasts_status_check;
ALTER TABLE public.broadcasts ADD CONSTRAINT broadcasts_status_check
  CHECK (status IN ('preparing', 'draft', 'awaiting_template', 'scheduled', 'sending', 'sent', 'failed'));

-- As in 080, but a broadcast still being saved, or waiting for its
-- template's review (078), is busy too.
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
  IF current_status IN ('preparing', 'awaiting_template', 'sending') THEN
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

COMMIT;
