-- Snapshot only new sends. Leave historical campaigns, unread counts and
-- conversation ordering untouched. Only the trusted dispatch worker writes it.
ALTER TABLE public.broadcast_recipients ADD COLUMN IF NOT EXISTS inbox_body text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS from_broadcast boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS one_broadcast_message ON public.messages(conversation_id,message_id) WHERE from_broadcast;

CREATE OR REPLACE FUNCTION public.record_broadcast_message() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  campaign broadcasts%ROWTYPE;
  thread uuid;
  media_kind text;
  media_source text;
BEGIN
  IF NEW.whatsapp_message_id IS NULL OR NEW.contact_id IS NULL THEN RETURN NEW; END IF;
  SELECT b.* INTO campaign FROM broadcasts b JOIN contacts c ON c.account_id=b.account_id
    WHERE b.id=NEW.broadcast_id AND c.id=NEW.contact_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT id INTO thread FROM conversations WHERE account_id=campaign.account_id AND contact_id=NEW.contact_id;
  IF NEW.whatsapp_message_id IS NOT DISTINCT FROM OLD.whatsapp_message_id THEN
    IF NEW.status IN ('delivered','read','failed') THEN
      UPDATE messages SET status=NEW.status WHERE conversation_id=thread AND from_broadcast AND message_id=NEW.whatsapp_message_id
        AND status <> 'read' AND (status <> 'delivered' OR NEW.status='read');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> 'sent' THEN RETURN NEW; END IF;
  IF thread IS NULL THEN
    INSERT INTO conversations(account_id,user_id,contact_id,last_message_text,last_message_at)
      VALUES(campaign.account_id,campaign.user_id,NEW.contact_id,coalesce(NEW.inbox_body,campaign.template_name),NULL)
      ON CONFLICT(account_id,contact_id) DO NOTHING RETURNING id INTO thread;
    IF thread IS NULL THEN
      SELECT id INTO thread FROM conversations WHERE account_id=campaign.account_id AND contact_id=NEW.contact_id;
    END IF;
  END IF;
  SELECT header_type INTO media_kind FROM message_templates
    WHERE account_id=campaign.account_id AND name=campaign.template_name AND language=campaign.template_language;
  IF media_kind IN ('image','video','document') THEN
    media_source:=coalesce(campaign.header_media_url,'/api/whatsapp/media/'||campaign.header_media_id);
  END IF;
  INSERT INTO messages(conversation_id,sender_type,content_type,content_text,media_url,template_name,message_id,status,created_at,from_broadcast)
    VALUES(thread,'agent',CASE WHEN media_source IS NULL THEN 'template' ELSE media_kind END,NEW.inbox_body,
           media_source,campaign.template_name,NEW.whatsapp_message_id,'sent',NEW.sent_at,true)
    ON CONFLICT DO NOTHING;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- An inbox failure must never undo dispatch bookkeeping and cause a resend.
  RAISE WARNING 'Broadcast inbox write failed for recipient % (%).',NEW.id,SQLSTATE;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.record_broadcast_message() FROM PUBLIC;
CREATE TRIGGER record_broadcast_message AFTER UPDATE OF whatsapp_message_id,status ON public.broadcast_recipients
FOR EACH ROW WHEN (NEW.whatsapp_message_id IS NOT NULL AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.whatsapp_message_id IS DISTINCT FROM NEW.whatsapp_message_id))
EXECUTE FUNCTION public.record_broadcast_message();
