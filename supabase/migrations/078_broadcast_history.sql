ALTER TABLE public.broadcasts ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS prior_runs jsonb NOT NULL DEFAULT '[]';
CREATE INDEX IF NOT EXISTS broadcast_page_order ON public.broadcast_recipients (broadcast_id, sent_at DESC NULLS LAST, id);

CREATE OR REPLACE FUNCTION public.keep_broadcast_runs() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF OLD.started_at IS NOT NULL AND OLD.completed_at IS NOT NULL AND OLD.status <> 'sending' AND NEW.status = 'sending' THEN
    NEW.prior_runs := OLD.prior_runs || jsonb_build_array(jsonb_build_object('start', OLD.started_at, 'finish', OLD.completed_at));
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_broadcast_runs BEFORE UPDATE OF status ON public.broadcasts
FOR EACH ROW EXECUTE FUNCTION public.keep_broadcast_runs();

CREATE OR REPLACE FUNCTION public.broadcast_recipient_filtered_page(
  p_broadcast_id UUID,
  p_tag UUID,
  p_status TEXT DEFAULT 'all',
  p_search TEXT DEFAULT '',
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  WITH matched AS NOT MATERIALIZED (
    SELECT r.id, r.sent_at
    FROM broadcast_recipients r
    LEFT JOIN contacts c ON c.id = r.contact_id
    WHERE r.broadcast_id = p_broadcast_id
      AND (p_tag IS NULL OR EXISTS (SELECT FROM contact_tags ct WHERE ct.contact_id = r.contact_id AND ct.tag_id = p_tag))
      AND (p_status = 'all' OR r.status = p_status)
      AND (trim(p_search) = '' OR strpos(lower(concat_ws(' ', c.name, c.profile_name, c.phone, r.phone_attempted)), lower(trim(p_search))) > 0
        OR EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id
          WHERE ct.contact_id = c.id AND strpos(lower(t.name), lower(trim(p_search))) > 0))
  ), page AS (
    SELECT r.*, CASE WHEN c.id IS NULL THEN NULL ELSE
      to_jsonb(c) || jsonb_build_object('conversation_id', (SELECT id FROM conversations WHERE contact_id = c.id AND account_id = c.account_id)) || jsonb_build_object('contact_tags', (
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
REVOKE ALL ON FUNCTION public.broadcast_recipient_filtered_page(UUID, UUID, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.broadcast_recipient_filtered_page(UUID, UUID, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;
