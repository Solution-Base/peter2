-- ============================================================
-- 089: Contact cards shared in WhatsApp
-- ============================================================
-- A customer can share one or more contact cards ("Share contact").
-- Meta sends these as `type: 'contacts'`; until now the webhook stored
-- them as "[Unsupported message type: contacts]".
--
--   1. Allows 'contacts' in messages.content_type.
--   2. Adds messages.shared_contacts: the cards, trimmed to name,
--      numbers, emails and company (see src/lib/whatsapp/shared-contacts.ts).
--
-- Messages stored before this migration keep their old text: the card
-- details were never saved, so they can't be recovered.

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_content_type_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_content_type_check
  CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'contacts'
  ));

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS shared_contacts JSONB;

COMMENT ON COLUMN messages.shared_contacts IS
  'Contact cards in a shared-contact message (content_type = contacts): [{name, phones:[{phone, wa_id, type}], emails:[{email, type}], company, title}].';
