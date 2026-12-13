import { processWaitingTemplates } from '@/lib/broadcasts/process-template-review';
import { prepareContactPhones } from '@/lib/contacts/prepare-phones';
import { internationalPhone } from '@/lib/whatsapp/international-phone';
import { NextResponse, after } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
import { applyMessageEdit } from '@/lib/whatsapp/inbound-edit';
import {
  DEFAULT_COUNTRY_CODE,
  normalizePhone,
} from '@/lib/whatsapp/phone-utils';
import { recordBroadcastReply } from '@/lib/whatsapp/broadcast-engagement';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook';
import {
  formatStatusError,
  type WhatsAppStatusError,
} from '@/lib/whatsapp/status-error';
import {
  findBroadcastSentMessage,
  type BroadcastSentMessage,
} from '@/lib/whatsapp/broadcast-message';
import { createLogger } from '@/lib/log';
import {
  handleCallsWebhook,
  type CallsWebhookValue,
} from '@/lib/calls/webhook';
import { CALL_PERMISSION_REPLY_TEXT } from '@/lib/calls/preview';
import { ringPhones } from '@/lib/calls/ring';
import { createHash, timingSafeEqual } from 'node:crypto';

const log = createLogger('webhook');

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default, up to the most Vercel
// Hobby allows.
//
// MUST equal ROUTE_MAX_DURATION_SECONDS in lib/whatsapp/broadcast-limits
// (literal required — see the note there). Enforced by
// broadcast-limits.test.ts.
export const maxDuration = 300;

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

interface WhatsAppMessage {
  id: string;
  from: string;
  timestamp: string;
  type: string;
  text?: { body: string };
  image?: { id: string; mime_type: string; caption?: string };
  video?: { id: string; mime_type: string; caption?: string };
  document?: {
    id: string;
    mime_type: string;
    filename?: string;
    caption?: string;
  };
  /** Set on `type: 'edit'` — the customer edited a message they sent. */
  edit?: unknown;
  audio?: { id: string; mime_type: string };
  sticker?: { id: string; mime_type: string };
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  reaction?: { message_id: string; emoji: string };
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply' | 'call_permission_reply';
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string; description?: string };
    /** The customer's answer to a request to call them. */
    call_permission_reply?: {
      response?: 'accept' | 'reject';
      is_permanent?: boolean;
      expiration_timestamp?: number;
    };
  };
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string };
}

interface WhatsAppWebhookEntry {
  id: string;
  changes: Array<{
    value: {
      messaging_product: string;
      metadata: {
        display_phone_number: string;
        phone_number_id: string;
      };
      contacts?: Array<{
        profile: { name: string };
        wa_id: string;
      }>;
      messages?: WhatsAppMessage[];
      statuses?: Array<{
        id: string;
        status: string;
        timestamp: string;
        recipient_id: string;
        /** Populated on `status: 'failed'` — see formatStatusError. */
        errors?: WhatsAppStatusError[];
      }>;
    };
    field: string;
  }>;
}

// GET - Webhook verification
/**
 * Constant-time string comparison for secrets.
 *
 * `timingSafeEqual` throws on length mismatch, which would itself leak
 * the length — hash both sides to a fixed width first so every
 * comparison takes the same shape regardless of input.
 */
function timingSafeEqualStrings(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get('hub.mode');
    const challenge = searchParams.get('hub.challenge');
    const verifyToken = searchParams.get('hub.verify_token');

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      );
    }

    // Instance-level verify token, checked before the per-account rows.
    //
    // Under Embedded Signup the webhook is configured once on the Tech
    // Provider's Meta app, not per customer, so there is no
    // `whatsapp_config.verify_token` to match against — an ES-only
    // instance would fail this handshake outright and the callback URL
    // could never be saved. Constant-time compare so the token can't be
    // recovered a byte at a time.
    const envVerifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN;
    if (envVerifyToken && timingSafeEqualStrings(envVerifyToken, verifyToken)) {
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    // Fetch all whatsapp configs to check verify tokens
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, verify_token');

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError);
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      );
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null;
    for (const config of configs) {
      if (!config.verify_token) continue;
      try {
        if (decrypt(config.verify_token) === verifyToken) {
          matchedConfig = config;
          break;
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error
              );
            }
          });
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    );
  } catch (error) {
    console.error('Error in webhook GET verification:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * Find the App Secret to verify this delivery against.
 *
 * Meta identifies the destination differently per event family:
 * messaging events carry `value.metadata.phone_number_id`, while
 * template-lifecycle events only carry the WABA id on `entry[].id`. Try
 * both, in that order.
 *
 * Returns null when no configured secret is found, which leaves
 * `verifyMetaWebhookSignature` to fall back to `META_APP_SECRET` — the
 * pre-migration-041 arrangement, and still the right answer for a
 * single-tenant deployment that never fills the field in.
 */
async function resolveAppSecret(body: {
  entry?: WhatsAppWebhookEntry[];
}): Promise<string | null> {
  const phoneNumberIds = new Set<string>();
  const wabaIds = new Set<string>();

  for (const entry of body.entry ?? []) {
    if (entry.id) wabaIds.add(entry.id);
    for (const change of entry.changes ?? []) {
      const id = change.value?.metadata?.phone_number_id;
      if (id) phoneNumberIds.add(id);
    }
  }

  const lookups: Array<[column: string, values: string[]]> = [
    ['phone_number_id', [...phoneNumberIds]],
    ['waba_id', [...wabaIds]],
  ];

  for (const [column, values] of lookups) {
    if (values.length === 0) continue;
    const { data } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('app_secret')
      .in(column, values)
      .not('app_secret', 'is', null)
      .limit(1);

    const stored = data?.[0]?.app_secret;
    if (!stored) continue;
    try {
      return decrypt(stored);
    } catch {
      // A row encrypted under a different ENCRYPTION_KEY. Don't let it
      // mask the env fallback — the operator sees the reset banner in
      // Settings for this same reason.
      console.error(
        '[webhook] stored app_secret could not be decrypted; falling back'
      );
    }
  }

  return null;
}

// POST - Receive messages
export async function POST(request: Request) {
  // A batched broadcast that a template update starts below must finish
  // its run inside this request's time limit, counted from here.
  const requestStartedAt = Date.now();
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text();
  const signature = request.headers.get('x-hub-signature-256');

  let body: { entry?: WhatsAppWebhookEntry[] };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Parsing before verifying looks backwards, but it is the only way to
  // support a per-account App Secret: the payload has to be read to learn
  // *which* account this delivery is for, and therefore which key to
  // check the signature against. Nothing from the parsed body is trusted
  // or persisted here — it is used solely to select a candidate secret,
  // and the HMAC below still has to match the raw bytes before any of it
  // is acted on. An attacker naming someone else's phone number just
  // gets their signature checked against that account's key, and fails.
  const appSecret = await resolveAppSecret(body);

  if (!verifyMetaWebhookSignature(rawBody, signature, appSecret)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    const startedAt = Date.now();
    try {
      await processWebhook(body, requestStartedAt);
      log.info('processed', {
        entries: body.entry?.length ?? 0,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      console.error('Error processing webhook:', error);
    }
  });

  return NextResponse.json({ status: 'received' }, { status: 200 });
}

/**
 * Find the account whose config owns a business phone number.
 *
 * Shared by the inbound-message path and the coexistence echo handler —
 * both are handed only a `phone_number_id` and both need the same
 * diagnostics when the mapping is broken.
 *
 * `.single()` is deliberately avoided: it returns PGRST116 for both 0
 * rows AND ≥2 rows, and the two mean very different things to an
 * operator. ≥2 shouldn't happen post-migration 013 (UNIQUE constraint),
 * but a row created before the constraint, or a race, would still land
 * here. Returns null in every failure case; the caller skips the event.
 */
async function resolveConfigByPhoneNumberId(phoneNumberId: string): Promise<{
  account_id: string;
  user_id: string;
  access_token: string;
} | null> {
  const { data: configRows, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('phone_number_id', phoneNumberId);

  if (error) {
    console.error(
      'Error fetching whatsapp_config for phone_number_id:',
      phoneNumberId,
      error
    );
    return null;
  }

  if (!configRows || configRows.length === 0) {
    console.error('No config found for phone_number_id:', phoneNumberId);
    return null;
  }

  if (configRows.length > 1) {
    console.error(
      `Multiple configs (${configRows.length}) found for phone_number_id:`,
      phoneNumberId,
      '— event dropped. Resolve duplicates so each number maps to a single account.',
      'Account owners:',
      configRows.map(
        (r: { account_id: string; user_id: string }) =>
          `${r.account_id} (admin ${r.user_id})`
      )
    );
    return null;
  }

  return configRows[0];
}

/**
 * Map a WhatsApp message type onto the `messages.content_type` CHECK
 * constraint, which (widened in migration 010 to add 'interactive')
 * allows: text, image, document, audio, video, location, template,
 * interactive. Anything outside that list has to be folded onto the
 * closest allowed value or the INSERT fails.
 */
function toContentType(type: string): string {
  const ALLOWED_CONTENT_TYPES = new Set([
    'text',
    'image',
    'document',
    'audio',
    'video',
    'location',
    'template',
    'interactive',
  ]);
  if (ALLOWED_CONTENT_TYPES.has(type)) return type;
  if (type === 'sticker') return 'image'; // stickers are images
  return 'text'; // reaction, unknown → text fallback
}

async function processWebhook(
  body: { entry?: WhatsAppWebhookEntry[] },
  requestStartedAt: number
) {
  if (!body.entry) return;
  const changedTemplates = new Set<string>();

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      log.info('change received', {
        field: change.field,
        messages: change.value?.messages?.length ?? 0,
        statuses: change.value?.statuses?.length ?? 0,
      });

      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
          supabaseAdmin()
        );
        if (
          [
            'message_template_status_update',
            'template_category_update',
          ].includes(change.field)
        ) {
          const metaId = (
            change.value as { message_template_id?: string | number }
          ).message_template_id;
          if (metaId) changedTemplates.add(String(metaId));
        }
        continue;
      }

      // Coexistence echoes: messages the business owner sent from the
      // WhatsApp Business app on their own phone. Different field, and
      // a `message_echoes` array instead of `messages`, so route it
      // before the messaging branches below read message-shaped fields
      // off a payload that doesn't have them.
      if (change.field === 'smb_message_echoes') {
        await handleMessageEchoes(
          change.value as unknown as SmbMessageEchoValue
        );
        continue;
      }

      // WhatsApp voice calls: connect / terminate events and call
      // statuses. Never routed through processMessage, so a call can't
      // start a flow, an automation or an AI reply.
      if (change.field === 'calls') {
        await handleCallsWebhook(change.value as unknown as CallsWebhookValue, {
          db: supabaseAdmin(),
          ring: (call, caller) => ringPhones(supabaseAdmin(), call, caller),
          resolveAccount: async (phoneNumberId) => {
            const config = await resolveConfigByPhoneNumberId(phoneNumberId);
            return config
              ? { accountId: config.account_id, ownerUserId: config.user_id }
              : null;
          },
          resolveChat: async ({ accountId, ownerUserId, phone, name }) => {
            const contactOutcome = await findOrCreateContact(
              accountId,
              ownerUserId,
              normalizePhone(phone),
              name
            );
            if (!contactOutcome) return null;
            const convResult = await findOrCreateConversation(
              accountId,
              ownerUserId,
              contactOutcome.contact.id
            );
            if (!convResult) return null;
            return {
              contactId: contactOutcome.contact.id,
              conversationId: convResult.conversation.id,
            };
          },
        });
        continue;
      }

      const value = change.value;

      // Handle status updates
      if (value.statuses) {
        for (const status of value.statuses) {
          await handleStatusUpdate(status);
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue;

      const config = await resolveConfigByPhoneNumberId(
        value.metadata.phone_number_id
      );
      if (!config) continue;

      const decryptedAccessToken = decrypt(config.access_token);

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i];
        const contact = value.contacts[i] || value.contacts[0];

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken
        );
      }
    }
  }
  for (const metaId of changedTemplates) {
    const db = supabaseAdmin();
    const { data, error } = await db
      .from('message_templates')
      .select('id')
      .eq('meta_template_id', metaId);
    if (error) throw new Error(error.message);
    for (const template of data ?? []) {
      await processWaitingTemplates(db, {
        templateId: template.id,
        requestStartedAt,
      });
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const;

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s);
  return idx < 0 ? -1 : idx;
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent';
  }
  if (current === 'failed') {
    return false; // failed is terminal
  }
  const ci = ladderLevel(current);
  const ii = ladderLevel(incoming);
  if (ii < 0) return false; // unknown incoming status
  if (ci < 0) return true; // unknown current — accept anything on the ladder
  return ii > ci;
}

async function handleStatusUpdate(status: {
  id: string;
  status: string;
  timestamp: string;
  recipient_id: string;
  errors?: WhatsAppStatusError[];
}) {
  // `messages` has no column for a failure reason, so for inbox / API
  // sends the log is the only record of why Meta dropped it.
  if (status.status === 'failed') {
    console.warn(
      `[webhook] Meta failed message ${status.id}: ${formatStatusError(status.errors)}`
    );
  }

  // 1) Mirror onto messages (legacy behavior) — Meta's status values
  //    already match the CHECK constraint on messages.status. No
  //    `.select()`: message_id is NOT unique (migration 009 — Meta ids
  //    repeat across numbers), so this updates 0..N rows and must not
  //    assume a single row.
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({ status: status.status })
    .eq('message_id', status.id);

  if (msgErr) {
    console.error('Error updating message status:', msgErr);
  }

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString();

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', status.id)
    .maybeSingle();

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr);
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status };
    if (status.status === 'sent' && !('sent_at' in update))
      update.sent_at = tsIso;
    if (status.status === 'delivered') update.delivered_at = tsIso;
    if (status.status === 'read') update.read_at = tsIso;
    // The only place an asynchronous failure's reason ever appears —
    // a messaging-limit (131049) or quality-restriction (131048) drop
    // that Meta reports here rather than on the send call. Without this
    // the row says 'failed' and nothing else.
    if (status.status === 'failed') {
      update.error_message = formatStatusError(status.errors);
    }

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id);

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr);
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  //    Bounded to one row (message_id isn't unique) purely to resolve
  //    the owning account for delivery.
  const { data: msgRow } = await supabaseAdmin()
    .from('messages')
    .select('conversation_id, conversations(account_id)')
    .eq('message_id', status.id)
    .limit(1)
    .maybeSingle();

  if (msgRow) {
    const conv = msgRow.conversations as { account_id: string } | null;
    const accountId = conv?.account_id;
    if (accountId) {
      await dispatchWebhookEvent(
        supabaseAdmin(),
        accountId,
        'message.status_updated',
        {
          whatsapp_message_id: status.id,
          conversation_id: msgRow.conversation_id,
          status: status.status,
        }
      );
    }
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(
  accountId: string,
  contactId: string,
  messageId?: string,
  receivedAt = new Date().toISOString()
) {
  try {
    await recordBroadcastReply(
      supabaseAdmin(),
      accountId,
      contactId,
      receivedAt,
      messageId
    );
  } catch (error) {
    console.error('flagBroadcastReplyIfAny failed:', error);
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle();
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message);
    return null;
  }
  return data?.id ?? null;
}

/**
 * Persist a reaction against an already-resolved target message.
 * WhatsApp reactions are not new messages — they're per-(target, actor)
 * state. We upsert / delete on `message_reactions`, never write a row
 * into `messages`.
 */
async function applyReaction(
  reaction: { message_id: string; emoji: string },
  targetInternalId: string,
  conversationId: string,
  contactId: string,
  receivedAt: string
) {
  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId);
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message);
    }
    return;
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    );
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message);
  } else {
    const { data: conversation } = await supabaseAdmin()
      .from('conversations')
      .select('account_id')
      .eq('id', conversationId)
      .maybeSingle();
    if (conversation?.account_id)
      await flagBroadcastReplyIfAny(
        conversation.account_id,
        contactId,
        reaction.message_id,
        receivedAt
      );
  }
}

/**
 * Write the broadcast message `sent` describes into `messages`, so a
 * reaction has something to point at. Returns the new row's id.
 *
 * See lib/whatsapp/broadcast-message.ts for why broadcasts don't create
 * these rows up front.
 */
async function materializeBroadcastMessage(
  sent: BroadcastSentMessage,
  conversationId: string,
  wamid: string
): Promise<string | null> {
  // Re-check inside the resolved conversation. If it already existed,
  // a concurrent delivery of this same reaction (Meta retries) could
  // have materialized the message since our first lookup.
  const existing = await lookupInternalIdByMetaId(wamid, conversationId);
  if (existing) return existing;

  const { data, error } = await supabaseAdmin()
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      // A media header is stored as the media type, so the inbox renders
      // the image/video/file with the body as its caption.
      content_type: sent.mediaType ?? 'template',
      content_text: sent.bodyText,
      media_url: sent.mediaUrl,
      template_name: sent.templateName,
      message_id: wamid,
      status: sent.status,
      // Backdated to when the broadcast actually went out, so the bubble
      // sorts to when it was sent rather than landing at "now", above
      // every real message in the thread.
      ...(sent.sentAt ? { created_at: sent.sentAt } : {}),
    })
    .select('id')
    .single();

  if (error) {
    console.error(
      '[webhook] failed to materialize broadcast message:',
      error.message
    );
    return null;
  }
  return data.id as string;
}

/**
 * Handle an inbound reaction end to end.
 *
 * A reaction is always *about* a message we already delivered, so the
 * contact necessarily exists by the time one arrives. Running it through
 * the find-or-create path meant an unattachable reaction still minted a
 * contact + conversation and then gave up — leaving an empty thread in
 * the inbox with nothing to open. Everything here resolves by lookup,
 * and the only row we create is a conversation we're about to put a
 * real message into.
 *
 * Two kinds of target:
 *
 *   - A message in `messages` — anything sent or received through the
 *     inbox. Direct hit.
 *   - A broadcast, which has no `messages` row at all. Reconstructed
 *     from `broadcast_recipients` and written on demand, which is the
 *     case that used to produce the blank thread.
 */
async function handleInboundReaction(
  message: WhatsAppMessage,
  accountId: string,
  configOwnerUserId: string,
  senderPhone: string
) {
  const reaction = message.reaction;
  if (!reaction?.message_id) return;

  const contact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    senderPhone
  );
  if (!contact) {
    console.warn(
      '[webhook] reaction from unknown contact; skipping',
      senderPhone
    );
    return;
  }

  const { data: convRows } = await supabaseAdmin()
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contact.id)
    .order('created_at', { ascending: true })
    .limit(1);
  const existingConversation = convRows?.[0];

  if (existingConversation) {
    const targetId = await lookupInternalIdByMetaId(
      reaction.message_id,
      existingConversation.id
    );
    if (targetId) {
      await applyReaction(
        reaction,
        targetId,
        existingConversation.id,
        contact.id,
        new Date(Number(message.timestamp) * 1000).toISOString()
      );
      return;
    }
  }

  // Not a message we store — try the broadcast side. Note this runs even
  // when a conversation exists: someone who replied to a broadcast has a
  // thread, but the broadcast itself still isn't in it.
  const sent = await findBroadcastSentMessage(
    supabaseAdmin(),
    accountId,
    reaction.message_id
  );
  if (!sent) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    );
    return;
  }
  if (sent.contactId !== contact.id) {
    // The wamid resolved, but to a broadcast row for somebody else.
    // Attaching it here would file one contact's reaction under another's
    // thread, so drop it — this should not be reachable.
    console.warn(
      '[webhook] reaction target belongs to a different contact; skipping',
      reaction.message_id
    );
    return;
  }

  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contact.id
  );
  if (!convResult) return;
  const conversationId = convResult.conversation.id;

  const targetId = await materializeBroadcastMessage(
    sent,
    conversationId,
    reaction.message_id
  );
  if (!targetId) {
    // Roll back a conversation we created purely to hold this message.
    // Leaving it would recreate the empty-thread symptom this path
    // exists to prevent.
    if (convResult.created) {
      await supabaseAdmin()
        .from('conversations')
        .delete()
        .eq('id', conversationId);
    }
    return;
  }

  if (convResult.created) {
    // Fired only now that the thread has content in it. Setting
    // last_message_* here too keeps the new thread from sorting to the
    // bottom of the inbox on a null timestamp.
    await supabaseAdmin()
      .from('conversations')
      .update({
        last_message_text: sent.bodyText ?? `[${sent.templateName}]`,
        last_message_at: sent.sentAt ?? new Date().toISOString(),
      })
      .eq('id', conversationId);

    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'conversation.created',
      { conversation_id: conversationId, contact_id: contact.id }
    );
  }

  await applyReaction(
    reaction,
    targetId,
    conversationId,
    contact.id,
    new Date(Number(message.timestamp) * 1000).toISOString()
  );
}

/**
 * Shape of an `smb_message_echoes` webhook payload.
 *
 * Meta reuses the ordinary message object for each echo and adds `to`
 * (the customer) alongside the usual `from` (the business number), so
 * the parts we care about mirror `WhatsAppMessage`.
 */
interface SmbMessageEchoValue {
  metadata: { phone_number_id: string };
  message_echoes?: (WhatsAppMessage & { to?: string })[];
}

/**
 * Coexistence: mirror messages the owner sent from the WhatsApp
 * Business app into the shared inbox.
 *
 * Without this, a coexistence account sees a one-sided thread — the
 * customer's messages arrive over the normal `messages` field, but every
 * reply typed on the owner's phone is invisible to their team.
 *
 * Three things this deliberately does NOT do:
 *
 *   - It does not bump `unread_count`. The business sent these; there is
 *     nothing for the team to catch up on.
 *   - It does not run the flow / automation / AI-reply dispatch that
 *     `processMessage` does. Those trigger on *inbound* messages, and
 *     firing them on our own outbound traffic would loop.
 *   - It does not re-insert messages wacrm itself sent. Meta echoes
 *     those back too, and `send-message.ts` already stored them under
 *     the same Meta message_id.
 */
async function handleMessageEchoes(value: SmbMessageEchoValue) {
  const echoes = value?.message_echoes;
  if (!echoes?.length) return;

  const config = await resolveConfigByPhoneNumberId(
    value.metadata.phone_number_id
  );
  if (!config) return;

  const accessToken = decrypt(config.access_token);

  for (const echo of echoes) {
    // `to` is the customer's wa_id. Without it we have no thread to file
    // the echo under — skip rather than guess.
    if (!echo.to) {
      log.warn('echo without a recipient, skipped', { id: echo.id });
      continue;
    }

    // The owner edited a message on their phone. Update the stored one
    // instead of filing the edit event as a new message.
    if (echo.type === 'edit') {
      const outcome = await applyMessageEdit(
        supabaseAdmin(),
        config.account_id,
        normalizePhone(echo.to),
        echo,
        ['agent', 'bot']
      );
      log.info('business edit echo', { outcome });
      continue;
    }

    const contactOutcome = await findOrCreateContact(
      config.account_id,
      config.user_id,
      normalizePhone(echo.to),
      // Echoes carry no contact profile — the customer names the CRM
      // knows come from their own inbound messages. Fall back to the
      // number so a contact created here is still identifiable.
      echo.to
    );
    if (!contactOutcome) continue;

    const convResult = await findOrCreateConversation(
      config.account_id,
      config.user_id,
      contactOutcome.contact.id
    );
    if (!convResult) continue;
    const conversation = convResult.conversation;

    // De-duplicate against our own sends. `send-message.ts` stores
    // Meta's message_id on every outbound row, so a hit here means this
    // echo is wacrm's own message coming back to us.
    const alreadyStored = await lookupInternalIdByMetaId(
      echo.id,
      conversation.id
    );
    if (alreadyStored) continue;

    const { contentText, mediaUrl } = await parseMessageContent(
      echo,
      accessToken
    );

    const { error: msgError } = await supabaseAdmin()
      .from('messages')
      .insert({
        conversation_id: conversation.id,
        // The owner typed this on their phone, so it is an agent message
        // even though no wacrm user pressed send. `sender_id` is the
        // config owner, matching how every other webhook-side insert
        // attributes rows that have no interactive author.
        sender_type: 'agent',
        sender_id: config.user_id,
        content_type: toContentType(echo.type),
        content_text: contentText,
        media_url: mediaUrl,
        message_id: echo.id,
        // Meta only echoes messages it accepted, so 'sent' is the
        // truthful floor. Delivery / read updates arrive separately on
        // the normal statuses field and advance it from there.
        status: 'sent',
        created_at: new Date(parseInt(echo.timestamp) * 1000).toISOString(),
      });

    if (msgError) {
      console.error('Error inserting echoed message:', msgError);
      continue;
    }

    log.info('business-app echo stored', {
      conversation: conversation.id,
      type: echo.type,
      contact: contactOutcome.contact.id,
    });

    const { error: convError } = await supabaseAdmin()
      .from('conversations')
      .update({
        last_message_text: contentText || `[${echo.type}]`,
        last_message_at: new Date().toISOString(),
        // unread_count deliberately untouched — see the note above.
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversation.id);

    if (convError) {
      console.error('Error updating conversation after echo:', convError);
    }
  }
}

/**
 * Records a customer's answer to a call request in their chat. Meta
 * holds the permission itself; the chat only shows what they chose.
 */
async function storeCallPermissionReply(
  message: WhatsAppMessage,
  conversation: { id: string; unread_count?: number | null }
) {
  const db = supabaseAdmin();
  const { data: existing } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversation.id)
    .eq('message_id', message.id)
    .maybeSingle();
  if (existing) return;

  const accepted =
    message.interactive?.call_permission_reply?.response === 'accept';
  const text = accepted
    ? CALL_PERMISSION_REPLY_TEXT.accepted
    : CALL_PERMISSION_REPLY_TEXT.declined;
  const at = new Date(parseInt(message.timestamp) * 1000).toISOString();
  const { error } = await db.from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: 'interactive',
    content_text: text,
    message_id: message.id,
    status: 'delivered',
    created_at: at,
  });
  if (error) {
    log.error('call permission reply not stored', { error: error.message });
    return;
  }
  await db
    .from('conversations')
    .update({
      last_message_text: text,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);
  log.info('call permission reply', {
    conversation: conversation.id,
    accepted,
  });
}

async function processMessage(
  message: WhatsAppMessage,
  contact: { profile: { name: string }; wa_id: string },
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string
) {
  const senderPhone = normalizePhone(message.from);
  const contactName = contact.profile.name;

  // Reactions never reach the find-or-create path below. They aren't
  // messages, and routing them through it minted a contact + conversation
  // for events that then had nothing to attach to — see
  // handleInboundReaction for the full story.
  if (message.type === 'reaction') {
    await handleInboundReaction(
      message,
      accountId,
      configOwnerUserId,
      senderPhone
    );
    return;
  }

  // An edit changes a message we already have. It is not a new message, so
  // it must not create a contact, bump unread or trigger flows/AI replies.
  if (message.type === 'edit') {
    const outcome = await applyMessageEdit(
      supabaseAdmin(),
      accountId,
      senderPhone,
      message,
      ['customer']
    );
    log.info('customer edit', { outcome });
    return;
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName
  );
  if (!contactOutcome) return;
  const contactRecord = contactOutcome.contact;

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  );
  if (!convResult) return;
  const conversation = convResult.conversation;

  // Emit conversation.created as soon as the thread is opened, so a
  // subscriber always sees the thread open before its first
  // message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'conversation.created',
      {
        conversation_id: conversation.id,
        contact_id: contactRecord.id,
      }
    );
  }

  // The customer answered a request to call them. Shown in the chat
  // like any message, but it is about calls, so like calls it never
  // starts automations, flows or AI replies.
  if (
    message.type === 'interactive' &&
    message.interactive?.type === 'call_permission_reply'
  ) {
    await storeCallPermissionReply(message, conversation);
    return;
  }

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, interactiveReplyId } =
    await parseMessageContent(message, accessToken);

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null;
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    );
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      );
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, template_name, message_id, status, created_at
  // `mediaType` is intentionally unused — the schema has no media_type
  // column; the MIME type is only used to construct the proxy URL during
  // parseMessageContent. Silence the unused-var warning:
  void mediaType;

  const contentType = toContentType(message.type);

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer');
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0;

  const { error: msgError } = await supabaseAdmin()
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      sender_type: 'customer',
      content_type: contentType,
      content_text: contentText,
      media_url: mediaUrl,
      media_filename: message.document?.filename ?? null,
      message_id: message.id,
      status: 'delivered',
      created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
      reply_to_message_id: replyToInternalId,
      // Only populated for content_type='interactive'. Migration 010 added
      // the column; null for every other content_type so existing inserts
      // behave identically.
      interactive_reply_id: interactiveReplyId,
    });

  if (msgError) {
    console.error('Error inserting message:', msgError);
    return;
  }

  log.info('inbound message stored', {
    conversation: conversation.id,
    type: contentType,
    // The phone number itself stays out of the line — an operator
    // tailing logs doesn't need customer PII to confirm delivery works.
    contact: contactRecord.id,
  });

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${message.type}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);

  if (convError) {
    console.error('Error updating conversation:', convError);
  }

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(
    accountId,
    contactRecord.id,
    message.context?.id,
    new Date(Number(message.timestamp) * 1000).toISOString()
  );

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: interactiveReplyId
      ? {
          kind: 'interactive_reply',
          reply_id: interactiveReplyId,
          reply_title: contentText ?? '',
          meta_message_id: message.id,
        }
      : {
          kind: 'text',
          text: contentText ?? message.text?.body ?? '',
          meta_message_id: message.id,
        },
    isFirstInboundMessage,
  });
  const flowConsumed = flowResult.consumed;

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? message.text?.body ?? '';
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = [];
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match');
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply');
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated)
    automationTriggers.unshift('new_contact_created');
  if (isFirstInboundMessage)
    automationTriggers.unshift('first_inbound_message');
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err));
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws.
  if (!flowConsumed && !interactiveReplyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
    });
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  });
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string
): Promise<{
  contentText: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null;
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (mediaId: string): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken });
      return `/api/whatsapp/media/${mediaId}`;
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      );
      return null;
    }
  };

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  };

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null };

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        };
      }
      return empty;

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        };
      }
      return empty;

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        };
      }
      return empty;

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        };
      }
      return empty;

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        };
      }
      return empty;

    case 'location':
      if (message.location) {
        const loc = message.location;
        const locationText = [
          loc.name,
          loc.address,
          `${loc.latitude},${loc.longitude}`,
        ]
          .filter(Boolean)
          .join(' - ');
        return { ...empty, contentText: locationText };
      }
      return empty;

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null };

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply;
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        };
      }
      return { ...empty, contentText: '[Interactive reply]' };
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any;

interface ContactOutcome {
  contact: ContactRow;
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean;
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  const existingContact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    phone
  );

  if (existingContact) {
    // Keep the customer's WhatsApp profile name in its own column. `name`
    // is whatever the CRM set and must not be overwritten by it.
    if (name && name !== existingContact.profile_name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ profile_name: name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id);
      existingContact.profile_name = name;
    }
    return { contact: existingContact, wasCreated: false };
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  await prepareContactPhones(
    supabaseAdmin(),
    accountId,
    [phone],
    DEFAULT_COUNTRY_CODE
  );
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: internationalPhone(`+${phone}`),
      name: name || internationalPhone(`+${phone}`),
      profile_name: name || null,
    })
    .select()
    .single();

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(
        supabaseAdmin(),
        accountId,
        phone
      );
      if (raced) return { contact: raced, wasCreated: false };
    }
    console.error('Error creating contact:', createError);
    return null;
  }

  return { contact: newContact, wasCreated: true };
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1);

  if (findError) {
    console.error('Error finding conversation:', findError);
    return null;
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false };
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single();

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1);
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false };
      }
    }
    console.error('Error creating conversation:', createError);
    return null;
  }

  return { conversation: newConv, created: true };
}
