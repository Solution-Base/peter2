import type { SupabaseClient } from '@supabase/supabase-js';
import { extractTemplateVariables } from './template-validators';

// Legacy sends predating migration 079 still need lazy reconstruction
// when the first reaction arrives.
export interface BroadcastSentMessage {
  /** The contact the broadcast went to — the reaction must match this. */
  contactId: string;
  templateName: string;
  /** Body with placeholders substituted, or null if the template is gone. */
  bodyText: string | null;
  /**
   * Where the inbox can load the header media from, when the template had
   * one: the broadcast's own URL, else the proxy route for the Meta media
   * id it was sent with, else the template's default.
   */
  mediaUrl: string | null;
  /** Kind of that media, so the bubble renders it as an image/video/file. */
  mediaType: 'image' | 'video' | 'document' | null;
  /** Mapped onto the `messages.status` domain. */
  status: 'sent' | 'delivered' | 'read';
  sentAt: string | null;
}

/**
 * Substitute a template's positional placeholders with the values that
 * were actually sent to this recipient.
 *
 * A placeholder with no corresponding param is left as the literal
 * `{{n}}`. Blanking it would render as if we'd sent a message with a
 * word missing; leaving the marker makes it visible that the stored
 * params and the template have drifted apart.
 */
export function renderTemplateBody(
  bodyText: string | null | undefined,
  params: string[]
): string | null {
  if (!bodyText) return null;
  const keys = extractTemplateVariables(bodyText);
  return bodyText.replace(
    /\{\{([A-Za-z0-9_]+)\}\}/g,
    (placeholder, key: string) => {
      const value = params[keys.indexOf(key)];
      return value === undefined ? placeholder : value;
    }
  );
}

/**
 * `broadcast_recipients.status` carries two values `messages.status` has
 * no room for. 'replied' means they answered, which implies they read it;
 * 'pending'/'failed' can't reach here at all, because a row only has a
 * wamid once Meta accepted the send.
 */
function toMessageStatus(
  recipientStatus: string
): 'sent' | 'delivered' | 'read' {
  switch (recipientStatus) {
    case 'delivered':
      return 'delivered';
    case 'read':
    case 'replied':
      return 'read';
    default:
      return 'sent';
  }
}

/**
 * Reconstruct the broadcast message we sent under `wamid`, or null if
 * that wamid didn't come from a broadcast in this account.
 *
 * Scoped to `accountId` through the joined broadcast: the wamid arrives
 * from an inbound webhook, so it must not be able to reach across
 * tenants. The lookup itself is cheap — migration 003 put a unique
 * partial index on `whatsapp_message_id`.
 */
interface BroadcastRef {
  template_name: string;
  template_language: string | null;
  header_media_url: string | null;
  header_media_id: string | null;
}

function isMediaType(value: unknown): value is 'image' | 'video' | 'document' {
  return value === 'image' || value === 'video' || value === 'document';
}

interface RecipientRow {
  contact_id: string;
  template_params: unknown;
  status: string;
  sent_at: string | null;
  /** PostgREST returns an embedded to-one as an object; the untyped
   *  client widens it to a possible array, so handle both. */
  broadcast: BroadcastRef | BroadcastRef[] | null;
}

export async function findBroadcastSentMessage(
  db: SupabaseClient,
  accountId: string,
  wamid: string
): Promise<BroadcastSentMessage | null> {
  const { data: rawRow, error } = await db
    .from('broadcast_recipients')
    .select(
      'contact_id, template_params, status, sent_at, ' +
        'broadcast:broadcasts!inner(account_id, template_name, template_language, header_media_url, header_media_id)'
    )
    .eq('whatsapp_message_id', wamid)
    .eq('broadcast.account_id', accountId)
    .maybeSingle();

  if (error) {
    console.error(
      '[broadcast-message] recipient lookup failed:',
      error.message
    );
    return null;
  }
  if (!rawRow) return null;

  const row = rawRow as unknown as RecipientRow;
  const broadcast = Array.isArray(row.broadcast)
    ? row.broadcast[0]
    : row.broadcast;
  if (!broadcast) return null;

  const params: string[] = Array.isArray(row.template_params)
    ? (row.template_params as string[])
    : [];

  // The template can have been deleted or re-synced since the send. That
  // costs us the body text, not the message — a bodyless template bubble
  // still anchors the reaction and still shows which template it was.
  const { data: template } = await db
    .from('message_templates')
    .select('body_text, header_type, header_media_url')
    .eq('account_id', accountId)
    .eq('name', broadcast.template_name)
    .eq('language', broadcast.template_language ?? 'en_US')
    .maybeSingle();

  const templateMediaType = isMediaType(template?.header_type)
    ? template.header_type
    : null;
  const mediaUrl =
    broadcast.header_media_url ||
    (broadcast.header_media_id
      ? `/api/whatsapp/media/${broadcast.header_media_id}`
      : null) ||
    (templateMediaType ? template?.header_media_url || null : null);

  return {
    contactId: row.contact_id,
    templateName: broadcast.template_name,
    bodyText: renderTemplateBody(template?.body_text, params),
    mediaUrl,
    // The template may be gone; media with no known kind is most likely
    // an image.
    mediaType: mediaUrl ? (templateMediaType ?? 'image') : null,
    status: toMessageStatus(row.status),
    sentAt: row.sent_at ?? null,
  };
}
