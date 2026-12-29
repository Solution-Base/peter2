ALTER TABLE public.broadcasts
  ADD COLUMN template_id uuid REFERENCES public.message_templates(id) ON DELETE SET NULL,
  ADD COLUMN template_category text CHECK (template_category IN ('Marketing','Utility','Authentication')),
  ADD COLUMN template_review text CHECK (template_review IN ('ready','pending','blocked','category_changed')),
  ADD COLUMN reviewed_category text,
  ADD COLUMN template_review_error text,
  ADD COLUMN template_checked_at timestamptz;

ALTER TABLE public.broadcasts DROP CONSTRAINT broadcasts_status_check;
ALTER TABLE public.broadcasts ADD CONSTRAINT broadcasts_status_check
  CHECK (status IN ('draft','awaiting_template','scheduled','sending','sent','failed'));
-- Older queued broadcasts recorded only the name and language. Use the local
-- category as their baseline when the catalog identifies one exact template.
WITH catalog AS (
  SELECT t.*, count(*) OVER (PARTITION BY account_id, name, language) AS matches
  FROM public.message_templates t
)
UPDATE public.broadcasts b SET template_id = t.id, template_category = t.category, template_review = 'pending'
FROM catalog t WHERE b.status IN ('draft','scheduled') AND b.account_id = t.account_id
  AND b.template_name = t.name AND coalesce(b.template_language,'en_US') = t.language AND t.matches = 1;
UPDATE public.broadcasts SET template_review = 'blocked',
  template_review_error = 'The saved template could not be identified. Choose an edited template before sending.',
  status = CASE WHEN status = 'scheduled' THEN 'awaiting_template' ELSE status END
WHERE status IN ('draft','scheduled') AND template_id IS NULL;

CREATE INDEX broadcasts_template_review_idx ON public.broadcasts(template_id, status)
  WHERE template_category IS NOT NULL;
CREATE INDEX broadcasts_awaiting_review_idx ON public.broadcasts(template_checked_at NULLS FIRST)
  WHERE status = 'awaiting_template';

-- Replace the template and its saved personalization together. A stale editor
-- cannot change a campaign that another agent has confirmed, started or edited.
CREATE FUNCTION public.replace_broadcast_template(
  p_id uuid, p_account uuid, p_previous uuid, p_review text, p_template uuid, p_draft jsonb,
  p_variables jsonb, p_url text, p_media_id text, p_recipients jsonb
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  campaign public.broadcasts;
  replacement public.message_templates;
  changed integer;
BEGIN
  IF NOT public.is_account_member(p_account, 'admin') THEN RAISE EXCEPTION 'Administrator access required'; END IF;
  SELECT * INTO STRICT campaign FROM public.broadcasts
    WHERE id = p_id AND account_id = p_account AND template_id IS NOT DISTINCT FROM p_previous
      AND template_review = p_review AND template_review IN ('blocked','category_changed')
      AND status IN ('draft','scheduled','awaiting_template','sent','failed') FOR UPDATE;
  INSERT INTO public.message_templates (
    id, user_id, account_id, status, name, language, category, body_text,
    header_type, header_content, header_media_url, footer_text, buttons, sample_values
  ) VALUES (
    p_template, auth.uid(), p_account, 'DRAFT', p_draft->>'name', p_draft->>'language',
    p_draft->>'category', p_draft->>'body_text', p_draft->>'header_type', p_draft->>'header_content',
    p_draft->>'header_media_url', p_draft->>'footer_text', p_draft->'buttons', p_draft->'sample_values'
  ) RETURNING * INTO replacement;
  IF p_recipients IS NOT NULL THEN
    UPDATE public.broadcast_recipients r SET template_params = u.params,
      template_header_text = u.header, template_button_params = u.buttons
    FROM jsonb_to_recordset(p_recipients) AS u(id uuid, params jsonb, header text, buttons jsonb)
    WHERE r.id = u.id AND r.broadcast_id = p_id AND r.status IN ('pending','failed');
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> (SELECT count(*) FROM public.broadcast_recipients WHERE broadcast_id = p_id AND status IN ('pending','failed'))
      THEN RAISE EXCEPTION 'The recipient list changed. Reopen the broadcast and try again.'; END IF;
  END IF;
  UPDATE public.broadcasts SET template_id = replacement.id, template_name = replacement.name,
    template_language = replacement.language, template_category = replacement.category,
    template_review = 'pending', reviewed_category = NULL, template_review_error = NULL, template_checked_at = NULL,
    template_variables = p_variables, header_media_url = p_url, header_media_id = p_media_id,
    header_media_uploaded_at = CASE WHEN p_media_id IS NULL THEN NULL ELSE now() END,
    status = CASE WHEN campaign.status = 'scheduled' THEN 'awaiting_template' ELSE campaign.status END
  WHERE id = p_id;
END;
$$;
REVOKE ALL ON FUNCTION public.replace_broadcast_template(uuid,uuid,uuid,text,uuid,jsonb,jsonb,text,text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.replace_broadcast_template(uuid,uuid,uuid,text,uuid,jsonb,jsonb,text,text,jsonb) TO authenticated;
