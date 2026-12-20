-- Broadcast recipients can be filtered by how many times they were tried
-- (attempt_count, migration 037). Same as 073, plus p_min_attempts and
-- p_max_attempts (NULL means no bound). Callers that leave them out get
-- the same rows as before. Reads only: nothing is sent or changed.
DROP FUNCTION IF EXISTS public.broadcast_recipient_page(UUID, TEXT, TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.broadcast_recipient_page(
  p_broadcast_id UUID,
  p_status TEXT DEFAULT 'all',
  p_search TEXT DEFAULT '',
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0,
  p_min_attempts INTEGER DEFAULT NULL,
  p_max_attempts INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  WITH matched AS (
    SELECT r.id, r.sent_at
    FROM broadcast_recipients r
    LEFT JOIN contacts c ON c.id = r.contact_id
    WHERE r.broadcast_id = p_broadcast_id
      AND (p_status = 'all' OR r.status = p_status)
      AND (p_min_attempts IS NULL OR r.attempt_count >= p_min_attempts)
      AND (p_max_attempts IS NULL OR r.attempt_count <= p_max_attempts)
      AND (trim(p_search) = '' OR strpos(lower(concat_ws(' ', c.name, c.profile_name, c.phone, r.phone_attempted)), lower(trim(p_search))) > 0
        OR EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id
          WHERE ct.contact_id = c.id AND strpos(lower(t.name), lower(trim(p_search))) > 0))
  ), page AS (
    SELECT r.*, CASE WHEN c.id IS NULL THEN NULL ELSE
      to_jsonb(c) || jsonb_build_object('contact_tags', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('tag_id', ct.tag_id)), '[]'::jsonb)
        FROM contact_tags ct WHERE ct.contact_id = c.id
      )) END AS contact
    FROM (SELECT * FROM matched ORDER BY sent_at DESC NULLS LAST, id
      LIMIT least(greatest(p_limit, 1), 200) OFFSET greatest(p_offset, 0)) m
    JOIN broadcast_recipients r ON r.id = m.id
    LEFT JOIN contacts c ON c.id = r.contact_id
  )
  SELECT jsonb_build_object(
    'rows', coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.sent_at DESC NULLS LAST, p.id) FROM page p), '[]'::jsonb),
    'total', (SELECT count(*) FROM matched)
  );
$$;
REVOKE ALL ON FUNCTION public.broadcast_recipient_page(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.broadcast_recipient_page(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER) TO authenticated;
