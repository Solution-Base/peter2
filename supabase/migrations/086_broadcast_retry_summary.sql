-- What a retry is about to resend, for the Retry confirmation: how many
-- failed recipients there are, why they failed (the most common reasons),
-- how many times they were tried, and how many have a different number
-- now than the one last tried. One recipient when p_recipient_id is set.
-- Reads only: nothing is sent or changed. RLS applies (SECURITY INVOKER).
CREATE OR REPLACE FUNCTION public.broadcast_retry_summary(
  p_broadcast_id UUID,
  p_recipient_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  WITH failed AS (
    SELECT r.attempt_count, coalesce(nullif(trim(r.error_message), ''), 'Unknown error') AS reason,
      r.phone_attempted, c.phone
    FROM broadcast_recipients r
    LEFT JOIN contacts c ON c.id = r.contact_id
    WHERE r.broadcast_id = p_broadcast_id
      AND r.status = 'failed'
      AND (p_recipient_id IS NULL OR r.id = p_recipient_id)
  ), reasons AS (
    SELECT reason, count(*) AS n FROM failed GROUP BY reason
  ), ranked AS (
    SELECT reason, n, row_number() OVER (ORDER BY n DESC, reason) AS rank FROM reasons
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM failed),
    'reasons', coalesce((SELECT jsonb_agg(jsonb_build_object('reason', reason, 'count', n) ORDER BY rank)
      FROM ranked WHERE rank <= 4), '[]'::jsonb),
    'other', coalesce((SELECT sum(n) FROM ranked WHERE rank > 4), 0),
    'tries', jsonb_build_object(
      'once', (SELECT count(*) FROM failed WHERE coalesce(attempt_count, 1) <= 1),
      'twice', (SELECT count(*) FROM failed WHERE attempt_count = 2),
      'more', (SELECT count(*) FROM failed WHERE attempt_count >= 3)
    ),
    'changed', (SELECT count(*) FROM failed
      WHERE phone_attempted IS NOT NULL AND phone IS NOT NULL
        AND regexp_replace(phone_attempted, '\D', '', 'g') <> regexp_replace(phone, '\D', '', 'g')),
    'no_contact', (SELECT count(*) FROM failed WHERE phone IS NULL)
  );
$$;
REVOKE ALL ON FUNCTION public.broadcast_retry_summary(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.broadcast_retry_summary(UUID, UUID) TO authenticated;
