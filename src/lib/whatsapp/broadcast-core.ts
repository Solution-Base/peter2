// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { maxLateMs } from '@/lib/broadcasts/max-late';
import {
  reviewColumns,
  verifyBroadcastTemplate,
  type ReviewedBroadcast,
} from '@/lib/broadcasts/template-review';
import { sendTemplateMessage, getPhoneNumberThroughput } from '@/lib/whatsapp/meta-api';
import { chunkRows, fetchAllRows } from '@/lib/supabase/batching';
import { isMetaMediaIdExpired } from '@/lib/whatsapp/media-expiry';
import { uploadMediaFromUrl } from '@/lib/whatsapp/media-upload';
import { isHeaderMediaKind, type HeaderMediaKind } from '@/lib/media-specs';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  BATCH_DELIVER_BUDGET_MS,
  BATCH_MAX_ROWS,
  DELIVER_BUDGET_MS,
  DISPATCH_STALE_MS,
  SEND_LEASE_MS,
  getSendPacing,
  MAX_IN_FLIGHT,
  META_SEND_TIMEOUT_MS,
  STOP_CHECK_INTERVAL_MS,
  STOP_DRAIN_POLL_INTERVAL_MS,
} from '@/lib/whatsapp/broadcast-limits';
import {
  toMetaPhone,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import type { Contact, MessageTemplate, WhatsAppConnectionType } from '@/types';
import { findOrCreateContactsBulk } from '@/lib/api/v1/contacts';
import { internationalPhone } from '@/lib/whatsapp/international-phone';
import {
  bodyPlaceholderKeys,
  buttonVariables,
  fetchCustomValueIndex,
  isValidHttpUrl,
  resolveVariables,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import { isUniqueViolation } from '@/lib/contacts/dedupe';
import { createLogger } from '@/lib/log';
import { getBroadcastDeliveryMode } from '@/lib/broadcasts/delivery-mode';

const log = createLogger('broadcast');

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  /**
   * Extra machine-readable context for errors the UI has to act on
   * rather than just display — e.g. `header_media_required` carries
   * the header type so the prompt can label itself and preview an
   * image correctly.
   */
  readonly details?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    status: number,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
  /** Saved on the contact when this creates it. */
  name?: string | null;
}

/** A recipient already resolved to a contact (the dashboard wizard). */
export interface BroadcastContactRecipient {
  contactId: string;
  params: string[];
  buttonParams?: Record<number, string> | null;
  headerText?: string | null;
}

export interface CreateBroadcastParams {
  /** Chosen by the caller, so a lost reply still knows which broadcast it made. */
  id?: string;
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  /**
   * The wizard's template. Its broadcast waits for Meta's review of it:
   * saved as a draft, it is started through the template review route.
   */
  template?: { id: string; category: string } | null;
  /** The hand-off (another app's prepared broadcast) it was saved from. */
  handoffId?: string | null;
  /** Phones to find or create contacts for (the API). */
  recipients?: BroadcastRecipientInput[];
  /** Contacts already chosen, or found once it is saved (the dashboard wizard). */
  contacts?: BroadcastContactRecipient[] | (() => Promise<BroadcastContactRecipient[]>);
  /** The wizard's variable mapping, kept so older rows can be retried. */
  variables?: Record<string, VariableMapping> | null;
  audienceFilter?: Record<string, unknown> | null;
  /** A header media link; defaults to the template's own. */
  headerMediaUrl?: string | null;
  /** A Meta media id for a file already uploaded. */
  headerMediaId?: string | null;
  /** Save as 'scheduled' for this time instead of sending now. */
  scheduledAt?: string | null;
  /** Save as a draft: nothing is scheduled or sent. */
  draft?: boolean;
}

export interface CreatedBroadcast {
  broadcastId: string;
  status: 'draft' | 'scheduled' | 'sending';
  scheduledAt: string | null;
  accepted: number;
  rejected: number;
  /** Set when it starts now: hand it to deliverBroadcast. */
  plan: BroadcastPlan | null;
}

interface PlannedRecipient {
  recipientRowId: string;
  /**
   * The row's `attempt_count` this plan was made for. A retry claims the
   * row with a higher one, so deliverBroadcast can tell the row has moved
   * on to a newer send and must not be sent again by this one.
   */
  attemptCount: number;
  phone: string;
  params: string[];
  /**
   * Structured send-time values (currently the media-header URL). Set
   * on retries of media-header templates, where the URL comes from
   * `broadcasts.header_media_url` rather than the template default.
   */
  messageParams?: SendTimeParams;
}

export interface BroadcastPlan {
  reviewedTemplateId?: string;
  broadcastId: string;
  runStartedAt?: string | null;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
  /**
   * `whatsapp_config.connection_type` for this account. Used by
   * `deliverBroadcast` for exactly one thing: clamping pacing to the
   * coexistence ceiling (see `getSendPacing` in
   * broadcast-limits.ts) when `'coexistence'` — otherwise pacing comes
   * from a live Meta throughput check, not this field. Undefined only
   * on the zero-`sendable`-rows early return in
   * `planBroadcastRetry`/`planBroadcastSend`.
   */
  connectionType?: WhatsAppConnectionType;
  sendMps?: number | null;
  /**
   * True when this plan re-sends already-failed rows. Changes how the
   * terminal broadcast status is computed: a retry where everything
   * fails again must not mark a partially-successful broadcast
   * 'failed'.
   */
  isRetry?: boolean;
  /**
   * Failed rows still awaiting a retry after this call's claim — a true
   * count, so the caller can tell how many more passes are needed.
   */
  remaining?: number;
}

/** Rows one retry claim request covers (ids go in the URL, so keep it modest). */
const CLAIM_BATCH_SIZE = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Every broadcast sends its media header by Meta media id, never by
 * link: an id is uploaded once and Meta reuses it, whereas a link makes
 * Meta re-download the same file for every single recipient. When the
 * media only exists as a URL, upload it here and return the id.
 *
 * A failure is a 502 — deliberately NOT a silent fall back to sending
 * the link, which is exactly the slow path this exists to prevent.
 */
async function uploadHeaderMediaOrThrow(
  kind: HeaderMediaKind,
  url: string,
  phoneNumberId: string,
  accessToken: string
): Promise<string> {
  try {
    const { id } = await uploadMediaFromUrl({ url, kind, phoneNumberId, accessToken });
    return id;
  } catch (e) {
    throw new BroadcastError(
      'media_upload_failed',
      `Could not upload the ${kind} to WhatsApp: ${e instanceof Error ? e.message : 'unknown error'}`,
      502,
      { headerType: kind }
    );
  }
}

interface BroadcastMediaRow {
  id: string;
  created_at: string;
  header_media_url: string | null;
  header_media_id: string | null;
  header_media_uploaded_at: string | null;
}

/**
 * The Meta media id a broadcast's media header goes out with.
 *
 *   1. A media id the caller just supplied (a fresh upload) wins.
 *   2. Else the stored id, while it is fresh — Meta drops uploaded media
 *      after 30 days.
 *   3. Else upload a link (supplied, or the source kept on the broadcast)
 *      and keep the new id for next time.
 *
 * With nothing usable it throws rather than guessing — in particular it
 * never falls back to the template's current default, which could re-send
 * a different file than the original.
 */
async function resolveHeaderMediaId(
  db: SupabaseClient,
  broadcast: BroadcastMediaRow,
  kind: HeaderMediaKind,
  phoneNumberId: string,
  accessToken: string,
  supplied: { id?: string; url?: string } = {}
): Promise<string> {
  const suppliedId = supplied.id?.trim();
  const storedId = broadcast.header_media_id?.trim();

  if (suppliedId) {
    if (suppliedId !== storedId) {
      // A directly uploaded file has no source URL to keep.
      await db
        .from('broadcasts')
        .update({
          header_media_id: suppliedId,
          header_media_uploaded_at: new Date().toISOString(),
          header_media_url: null,
        })
        .eq('id', broadcast.id);
    }
    return suppliedId;
  }

  // `created_at` bounds the upload time for rows that predate
  // `header_media_uploaded_at`.
  const expired =
    !!storedId &&
    isMetaMediaIdExpired(broadcast.header_media_uploaded_at ?? broadcast.created_at);
  if (storedId && !expired) return storedId;

  const url = supplied.url?.trim() || broadcast.header_media_url?.trim();
  if (!url) {
    throw expired
      ? new BroadcastError(
          'header_media_expired',
          `The ${kind} uploaded for this broadcast has expired (WhatsApp keeps uploaded media for 30 days). Upload it again to retry.`,
          422,
          { headerType: kind }
        )
      : new BroadcastError(
          'header_media_required',
          `This broadcast's ${kind} header was not recorded, so we cannot tell which ${kind} it sent. Supply the media to retry with.`,
          422,
          { headerType: kind }
        );
  }
  if (!isValidHttpUrl(url)) {
    throw new BroadcastError('bad_request', 'The media URL must be a valid http(s) URL.', 400);
  }

  const id = await uploadHeaderMediaOrThrow(kind, url, phoneNumberId, accessToken);
  await db
    .from('broadcasts')
    .update({
      header_media_id: id,
      header_media_uploaded_at: new Date().toISOString(),
      header_media_url: url,
    })
    .eq('id', broadcast.id);
  return id;
}

/**
 * Load the per-account send context: Meta credentials plus the local
 * template row used to build header/button components.
 *
 * Shared by createBroadcast and planBroadcastRetry — loading it once
 * per broadcast rather than per recipient avoids an N+1, and guarding
 * a malformed local row here fails loudly once instead of producing N
 * identical opaque TypeErrors inside the send loop.
 */
async function loadSendContext(
  db: SupabaseClient,
  accountId: string,
  templateName: string,
  templateLanguage: string,
  templateId?: string | null
): Promise<{
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  connectionType: WhatsAppConnectionType;
  sendMps: number | null;
}> {
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  let templateQuery = db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('name', templateName)
    .eq('language', templateLanguage);
  if (templateId) templateQuery = templateQuery.eq('id', templateId);
  const [
    { data: rawTemplateRow, error: templateError },
    { data: account, error: accountError },
  ] = await Promise.all([
    templateQuery.maybeSingle(),
    db.from('accounts').select('broadcast_send_mps').eq('id', accountId).maybeSingle(),
  ]);
  if (templateId && (templateError || !rawTemplateRow)) {
    throw new BroadcastError('template_missing', 'This broadcast template is unavailable.', 409);
  }
  if (accountError) {
    console.error('[broadcast-core] send speed read error:', accountError);
    throw new BroadcastError('internal', 'Failed to read broadcast send speed', 500);
  }
  if (rawTemplateRow && !isMessageTemplate(rawTemplateRow)) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }

  return {
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
    templateRow: (rawTemplateRow as MessageTemplate | null) ?? null,
    // `connection_type` defaults to 'manual' at the DB level (migration
    // 042), so this is only ever missing on a malformed row — fall back
    // to the pacing-conservative 'coexistence' rather than assume the
    // faster profile is safe.
    connectionType: (config.connection_type as WhatsAppConnectionType) ?? 'coexistence',
    sendMps: account?.broadcast_send_mps ?? null,
  };
}

interface ResolvedRecipient {
  contactId: string;
  phone: string;
  params: string[];
}

/**
 * Turn API recipients into contacts: invalid phones are counted as
 * rejected, the rest are found or created in a few round trips, and a
 * contact listed twice is kept once (its first params win).
 */
async function resolveRecipients(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  recipients: BroadcastRecipientInput[]
): Promise<{ recipients: ResolvedRecipient[]; rejected: number }> {
  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  const resolved: ResolvedRecipient[] = [];
  let rejected = 0;
  // Sanitize and validate first — pure, no I/O — so the contact lookup
  // sees only phones worth resolving.
  const prepared: { input: string; phone: string; params: string[] }[] = [];
  const names = new Map<string, { name: string }>();
  for (const r of recipients) {
    const sanitized = internationalPhone(typeof r.to === 'string' ? r.to : '');
    if (!isValidE164(sanitized)) {
      rejected++;
      continue;
    }
    if (typeof r.name === 'string' && r.name.trim()) names.set(r.to, { name: r.name.trim() });
    prepared.push({
      input: r.to,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Resolve every recipient in a handful of round trips. This used to be
  // a sequential `await` per recipient, which put N round trips of
  // Postgres latency on the request path before the `after()` fan-out
  // even began — the cost scaled with the recipient cap and had nothing
  // to do with Meta throughput.
  const contactIdByPhone = await findOrCreateContactsBulk(
    db,
    accountId,
    auditUserId,
    prepared.map((p) => p.input),
    names
  );

  for (const p of prepared) {
    const contactId = contactIdByPhone.get(p.input);
    if (!contactId) {
      // The resolver throws on any real failure, so a gap here would
      // mean a silently dropped recipient — louder is better.
      throw new BroadcastError(
        'internal',
        'Failed to resolve every recipient to a contact',
        500
      );
    }
    resolved.push({ contactId, phone: p.phone, params: p.params });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  return { recipients: deduped, rejected };
}

/**
 * Save a broadcast and its recipients. This is the one way a broadcast is
 * created, from the dashboard wizard and from the API alike. Recipients
 * come as phones (found or created as contacts) or as contacts already
 * chosen. It is then kept as a draft, scheduled, or started now through
 * {@link planBroadcastStart}, the same start the cron and "Start now" use.
 * One started now comes back with a plan for {@link deliverBroadcast}.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcast> {
  const { templateName } = params;
  const templateLanguage = params.templateLanguage || 'en_US';
  const draft = params.draft === true;
  const scheduledAt =
    params.scheduledAt == null ? null : parseScheduleTime(params.scheduledAt);
  const startNow = !draft && !scheduledAt;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (params.template && !draft) {
    throw new BroadcastError('bad_request', 'Save it as a draft, then start it through its template review.', 400);
  }
  if (draft && scheduledAt) {
    throw new BroadcastError('bad_request', 'A draft cannot also be scheduled', 400);
  }
  const recipients = params.recipients ?? [];
  // A draft or scheduled broadcast may start empty: people can be added until it goes.
  if (!params.contacts && (!Array.isArray(recipients) || (recipients.length === 0 && startNow))) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }

  // Fail fast on missing config or a malformed template, before anything is saved.
  const { phoneNumberId, accessToken, templateRow } = await loadSendContext(
    db,
    accountId,
    templateName,
    templateLanguage,
    params.template?.id
  );
  const mediaKind = templateRow?.header_type;
  let headerMediaId: string | null = null;
  let headerMediaUrl: string | null = null;
  if (isHeaderMediaKind(mediaKind)) {
    headerMediaId = params.headerMediaId?.trim() || null;
    headerMediaUrl = headerMediaId
      ? params.headerMediaUrl?.trim() || null
      : params.headerMediaUrl?.trim() || templateRow?.header_media_url?.trim() || null;
    if (headerMediaUrl && !isValidHttpUrl(headerMediaUrl)) {
      throw new BroadcastError('bad_request', 'The media URL must be a valid http(s) URL.', 400);
    }
  }

  // Saved first as 'preparing' so it shows in the list at once. Nothing
  // starts it in that state; on any failure below it is removed again.
  const { data: broadcast, error: bErr } = await db
    .from('broadcasts')
    .insert({
      ...(params.id ? { id: params.id } : {}),
      account_id: accountId,
      user_id: auditUserId,
      name: params.name?.trim() || `API broadcast (${templateName})`,
      template_name: templateName,
      template_language: templateLanguage,
      ...(params.template
        ? {
            template_id: params.template.id,
            template_category: params.template.category,
            template_review: 'pending',
          }
        : {}),
      ...(params.handoffId ? { handoff_id: params.handoffId } : {}),
      ...(params.variables ? { template_variables: params.variables } : {}),
      ...(params.audienceFilter ? { audience_filter: params.audienceFilter } : {}),
      header_media_url: headerMediaUrl,
      status: 'preparing',
      total_recipients: 0,
    })
    .select('id')
    .single();
  if (bErr || !broadcast) {
    if (params.id && isUniqueViolation(bErr)) {
      throw new BroadcastError('already_saved', 'This broadcast was already saved.', 409);
    }
    console.error('[broadcast-core] create broadcast error:', bErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }
  const broadcastId = broadcast.id as string;

  let rows: BroadcastContactRecipient[];
  let rejected = 0;
  try {
    if (params.contacts) {
      const contacts =
        typeof params.contacts === 'function' ? await params.contacts() : params.contacts;
      const seen = new Set<string>();
      rows = contacts.filter((c) => !seen.has(c.contactId) && !!seen.add(c.contactId));
    } else {
      const resolved = recipients.length
        ? await resolveRecipients(db, accountId, auditUserId, recipients)
        : { recipients: [], rejected: 0 };
      rows = resolved.recipients.map((r) => ({ contactId: r.contactId, params: r.params }));
      rejected = resolved.rejected;
    }
    if (rows.length === 0 && startNow) {
      throw new BroadcastError(
        'bad_request',
        params.contacts
          ? 'No contacts found for this audience.'
          : 'No recipients had a valid E.164 phone number',
        400
      );
    }

    // Media headers: a picked file comes as a Meta id; a link (or the
    // template's own) is uploaded once now when sending now. A later send
    // keeps the link and uploads when it starts, so the id cannot expire
    // meanwhile. The link is kept as the source a retry re-uploads from.
    if (isHeaderMediaKind(mediaKind) && !headerMediaId && headerMediaUrl && startNow) {
      headerMediaId = await uploadHeaderMediaOrThrow(
        mediaKind,
        headerMediaUrl,
        phoneNumberId,
        accessToken
      );
    }

    // Params are stored now, not at send, so a retry replays exactly them.
    for (const batch of chunkRows(rows)) {
      const { error } = await db.from('broadcast_recipients').insert(
        batch.map((r) => ({
          broadcast_id: broadcastId,
          contact_id: r.contactId,
          status: 'pending' as const,
          template_params: r.params,
          ...(r.buttonParams != null ? { template_button_params: r.buttonParams } : {}),
          ...(r.headerText != null ? { template_header_text: r.headerText } : {}),
        }))
      );
      if (error) {
        console.error('[broadcast-core] create recipients error:', error);
        throw new BroadcastError('internal', 'Failed to save the recipients', 500);
      }
    }

    // The count columns belong to the DB aggregate trigger; only the total is set here.
    const { error: readyErr } = await db
      .from('broadcasts')
      .update({
        status: 'draft',
        total_recipients: rows.length,
        header_media_id: headerMediaId,
        header_media_uploaded_at: headerMediaId ? new Date().toISOString() : null,
      })
      .eq('id', broadcastId);
    if (readyErr) {
      console.error('[broadcast-core] finish saving broadcast error:', readyErr);
      throw new BroadcastError('internal', 'Failed to save the broadcast', 500);
    }
  } catch (err) {
    // Recipients go with it (ON DELETE CASCADE).
    await db.from('broadcasts').delete().eq('id', broadcastId);
    throw err;
  }

  const created = { broadcastId, accepted: rows.length, rejected };
  if (draft) return { ...created, status: 'draft', scheduledAt: null, plan: null };

  if (scheduledAt) {
    const { data, error } = await db
      .from('broadcasts')
      .update({ status: 'scheduled', scheduled_at: scheduledAt })
      .eq('id', broadcastId)
      .eq('status', 'draft')
      .select('id');
    if (error || !data?.length) {
      console.error('[broadcast-core] schedule new broadcast error:', error);
      throw new BroadcastError('internal', 'Failed to schedule the broadcast', 500);
    }
    return { ...created, status: 'scheduled', scheduledAt, plan: null };
  }

  const plan = await planBroadcastStart(db, accountId, broadcastId, ['draft']);
  if (plan.planned.length === 0) {
    // Every contact was removed meanwhile: close it, or it reads 'sending' forever.
    await finalizeBroadcastStatus(db, broadcastId, 0);
    return { ...created, status: 'sending', scheduledAt: null, plan: null };
  }
  return { ...created, status: 'sending', scheduledAt: null, plan };
}

const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

/** An ISO time in the future (within a year), as stored; else a 400. */
function parseScheduleTime(value: unknown): string {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) {
    throw new BroadcastError('bad_request', "'scheduled_at' must be an ISO 8601 time", 400);
  }
  if (time <= Date.now()) {
    throw new BroadcastError('bad_request', "'scheduled_at' must be in the future", 400);
  }
  if (time > Date.now() + MAX_SCHEDULE_AHEAD_MS) {
    throw new BroadcastError('bad_request', "'scheduled_at' must be within a year", 400);
  }
  return new Date(time).toISOString();
}

/**
 * Add people to a broadcast that already exists. A draft or scheduled one
 * keeps them for its send. One that already went out sends to just them,
 * as a new run of the same broadcast, so its page shows every message. One
 * still sending is refused (409 'broadcast_busy'); try again shortly.
 *
 * The status read, the insert and the move to 'sending' happen under one
 * row lock (append_broadcast_recipients), so a cron start or a retry
 * cannot run in between.
 */
export async function appendBroadcastRecipients(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  broadcastId: string,
  recipients: BroadcastRecipientInput[]
): Promise<{ status: 'queued' | 'sending'; accepted: number; rejected: number; plan: BroadcastPlan | null }> {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  await readOwnBroadcast(db, accountId, broadcastId);
  const { recipients: resolved, rejected } = await resolveRecipients(
    db,
    accountId,
    auditUserId,
    recipients
  );
  if (resolved.length === 0) {
    throw new BroadcastError('bad_request', 'No recipients had a valid E.164 phone number', 400);
  }

  const { data, error } = await db.rpc('append_broadcast_recipients', {
    p_account_id: accountId,
    p_broadcast_id: broadcastId,
    p_rows: resolved.map((r) => ({ contact_id: r.contactId, params: r.params })),
  });
  if (error) {
    console.error('[broadcast-core] append recipients error:', error);
    throw new BroadcastError('internal', 'Failed to add recipients', 500);
  }
  const result = (Array.isArray(data) ? data[0] : data) as {
    result?: string;
    run_started_at?: string | null;
  } | null;
  if (result?.result === 'not_found') {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  if (result?.result === 'busy') {
    throw new BroadcastError(
      'broadcast_busy',
      'This broadcast is still sending. Add these recipients again when it has finished.',
      409
    );
  }
  if (result?.result === 'queued') {
    return { status: 'queued', accepted: resolved.length, rejected, plan: null };
  }
  if (result?.result !== 'sending') {
    throw new BroadcastError('internal', 'Failed to add recipients', 500);
  }
  // This call opened the run, so it must also close it on every path, or
  // the broadcast reads 'sending' forever and refuses later additions.
  // The run's own start time guards each close, as deliverBroadcast does.
  const runStartedAt = result.run_started_at ?? null;
  let plan: BroadcastPlan;
  try {
    plan = await planBroadcastSend(db, accountId, broadcastId);
  } catch (e) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: e instanceof Error ? e.message : 'Could not start the broadcast',
      })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending');
    await finalizeBroadcastStatus(db, broadcastId, 0, true, runStartedAt);
    throw e;
  }
  if (plan.planned.length === 0) {
    await finalizeBroadcastStatus(db, broadcastId, 0, true, runStartedAt);
    return { status: 'sending', accepted: resolved.length, rejected, plan: null };
  }
  return { status: 'sending', accepted: resolved.length, rejected, plan };
}

/**
 * Make a draft or scheduled broadcast's recipients exactly this list, so a
 * caller can keep a scheduled send in step with its own list. Refused once
 * the broadcast has started (409).
 */
export async function replaceBroadcastRecipients(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  broadcastId: string,
  recipients: BroadcastRecipientInput[]
): Promise<{ accepted: number; rejected: number }> {
  if (!Array.isArray(recipients)) {
    throw new BroadcastError('bad_request', "'recipients' must be an array of { to, params? }", 400);
  }
  await readOwnBroadcast(db, accountId, broadcastId);
  const { recipients: resolved, rejected } = recipients.length
    ? await resolveRecipients(db, accountId, auditUserId, recipients)
    : { recipients: [], rejected: 0 };

  const { data, error } = await db.rpc('replace_broadcast_recipients', {
    p_account_id: accountId,
    p_broadcast_id: broadcastId,
    p_rows: resolved.map((r) => ({ contact_id: r.contactId, params: r.params })),
  });
  if (error) {
    console.error('[broadcast-core] replace recipients error:', error);
    throw new BroadcastError('internal', 'Failed to replace recipients', 500);
  }
  if (data === 'not_found') throw new BroadcastError('not_found', 'Broadcast not found', 404);
  if (data === 'started') {
    throw new BroadcastError('conflict', 'This broadcast has already started, so its recipients cannot be replaced.', 409);
  }
  if (data !== 'replaced') throw new BroadcastError('internal', 'Failed to replace recipients', 500);
  return { accepted: resolved.length, rejected };
}

/**
 * Move a draft or scheduled broadcast to a new time, or with null take it
 * off the schedule (back to draft). The compare-and-set on status keeps a
 * broadcast the cron has just started from being moved.
 */
export async function rescheduleBroadcast(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  scheduledAt: unknown
): Promise<{ status: 'draft' | 'scheduled'; scheduled_at: string | null }> {
  const time = scheduledAt === null ? null : parseScheduleTime(scheduledAt);
  await readOwnBroadcast(db, accountId, broadcastId);
  const { data, error } = await db
    .from('broadcasts')
    .update({ status: time ? 'scheduled' : 'draft', scheduled_at: time, updated_at: new Date().toISOString() })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .in('status', ['draft', 'scheduled'])
    .select('id');
  if (error) {
    console.error('[broadcast-core] reschedule error:', error);
    throw new BroadcastError('internal', 'Failed to change the schedule', 500);
  }
  if (!data || data.length === 0) {
    throw new BroadcastError('conflict', 'This broadcast has already started, so its time cannot change.', 409);
  }
  return { status: time ? 'scheduled' : 'draft', scheduled_at: time };
}

/** 404 unless the broadcast belongs to this account. */
async function readOwnBroadcast(db: SupabaseClient, accountId: string, broadcastId: string) {
  const { data, error } = await db
    .from('broadcasts')
    .select('id')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    console.error('[broadcast-core] read broadcast error:', error);
    throw new BroadcastError('internal', 'Failed to read broadcast', 500);
  }
  if (!data) throw new BroadcastError('not_found', 'Broadcast not found', 404);
}

/** A failed recipient row joined to its contact, as read for a retry. */
interface FailedRecipientRow {
  id: string;
  contact_id: string | null;
  attempt_count: number | null;
  template_params: unknown;
  template_header_text?: string | null;
  template_button_params?: Record<number, string> | null;
  contact: Contact | null;
}

/**
 * Build a {@link BroadcastPlan} that re-sends only the *failed*
 * recipients of an existing broadcast.
 *
 * Params are resolved through a four-case ladder, because what is
 * recoverable depends on when and how the broadcast was created:
 *
 *   1. `recipient.template_params` — the values actually sent. Exact
 *      replay. Present on everything sent after migration 037.
 *   2. `broadcasts.template_variables` — a mapping, re-resolved
 *      against the contact. Covers wizard broadcasts predating 037.
 *   3. Template has no body placeholders — nothing to recover.
 *   4. Otherwise refuse. API broadcasts predating 037 stored
 *      per-recipient params nowhere, and re-sending a personalized
 *      template with blank variables is worse than not sending.
 *
 * Case 4 throws *before* any row is claimed, so a refusal never
 * consumes the failures it declined to retry.
 *
 * The claim itself (failed → pending) is a compare-and-set and doubles
 * as the concurrency guard: a second concurrent retry claims nothing.
 * Resetting to 'pending' also matters for correctness downstream —
 * 'failed' is terminal in the webhook status ladder, so a row left at
 * 'failed' would have the new send's delivered/read callbacks
 * rejected.
 */
export async function planBroadcastRetry(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  opts: { recipientId?: string; headerMediaUrl?: string; headerMediaId?: string } = {}
): Promise<BroadcastPlan> {
  const { data: broadcast, error: bErr } = await db
    .from('broadcasts')
    .select(
      `created_at,template_name,template_language,template_variables,header_media_url,header_media_id,header_media_uploaded_at,${reviewColumns}`
    )
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (bErr) {
    console.error('[broadcast-core] retry read broadcast error:', bErr);
    throw new BroadcastError('internal', 'Failed to read broadcast', 500);
  }
  if (!broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  if (broadcast.status === 'sending') {
    throw new BroadcastError(
      'conflict',
      'This broadcast is still sending. Wait for it to finish before retrying.',
      409
    );
  }

  if (broadcast.template_review || broadcast.template_category) {
    if (['draft', 'scheduled', 'awaiting_template'].includes(broadcast.status)) {
      throw new BroadcastError('template_review', 'This broadcast is waiting to start.', 409);
    }
    const review = await verifyBroadcastTemplate(db, accountId, broadcast as ReviewedBroadcast);
    if (!review.saved || review.review !== 'ready') {
      throw new BroadcastError('template_review', review.reason ?? 'Review the template on the broadcast before retrying.', 409);
    }
  }

  const templateLanguage = broadcast.template_language || 'en_US';

  // `count: 'exact'` reports how many failed rows match in total,
  // independent of the row window returned — so `remaining` below is a
  // true count rather than a "there is at least one more" flag.
  // PostgREST computes it in the same round trip; no second query.
  //
  // Read in `.range()` pages, unbounded: a plain `.limit(N)` is clipped
  // to the server's `max_rows` (1,000 by default), which capped every
  // retry at 1,000 rows regardless of how many actually failed. There
  // is no ceiling here on purpose — the thing that bounds how many
  // rows a single call can actually *send* is deliverBroadcast's own
  // time budget, not how many this claims; anything not sent within
  // that budget is continued by the cron (batched) or written back to
  // 'failed' for the next retry (continuous).
  // `id` breaks `created_at` ties (a bulk insert stamps its whole batch
  // with one timestamp) so paging is deterministic.
  const {
    rows: rawRows,
    count,
    error: rErr,
  } = await fetchAllRows<Record<string, unknown>>((from, to) => {
    let query = db
      .from('broadcast_recipients')
      .select(
        'id, contact_id, attempt_count, template_params, template_header_text, template_button_params, contact:contacts(*)',
        { count: 'exact' }
      )
      .eq('broadcast_id', broadcastId)
      .eq('status', 'failed');
    if (opts.recipientId) query = query.eq('id', opts.recipientId);
    return query
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);
  });
  if (rErr) {
    console.error('[broadcast-core] retry read recipients error:', rErr);
    throw new BroadcastError('internal', 'Failed to read recipients', 500);
  }

  const rows = (rawRows ?? []) as unknown as FailedRecipientRow[];
  // Fall back to the claimed rows when the driver reports no count: that
  // yields remaining = 0, which understates rather than inventing a
  // number the caller would act on.
  const totalFailed = typeof count === 'number' ? count : rows.length;
  const remaining = Math.max(0, totalFailed - rows.length);

  // A contact deleted since the send leaves contact_id NULL (migration
  // 004), so there is no number to dial. Re-stamp with a reason rather
  // than letting the row silently disappear from the retry.
  const orphaned = rows.filter((r) => !r.contact?.phone);
  const sendable = rows.filter((r) => r.contact?.phone);
  for (const row of orphaned) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: 'Contact no longer exists',
        last_attempt_at: new Date().toISOString(),
      })
      .eq('id', row.id);
  }

  if (sendable.length === 0) {
    return {
      broadcastId,
      templateName: broadcast.template_name,
      templateLanguage,
      phoneNumberId: '',
      accessToken: '',
      templateRow: null,
      planned: [],
      rejected: 0,
      isRetry: true,
      remaining,
    };
  }

  const { phoneNumberId, accessToken, templateRow, connectionType, sendMps } =
    await loadSendContext(db, accountId, broadcast.template_name, templateLanguage, broadcast.template_id);

  // Without the local template row we cannot tell whether this template
  // has a media header or body placeholders, so every downstream
  // decision would be a guess. createBroadcast tolerates a null row
  // because its caller supplies everything explicitly; a retry has no
  // such caller, so refuse rather than send a degraded message.
  if (!templateRow) {
    throw new BroadcastError(
      'template_missing',
      `Template "${broadcast.template_name}" (${templateLanguage}) is no longer in this account, so the original message cannot be rebuilt. Run "Sync from Meta" in Settings, then retry.`,
      422
    );
  }

  if (templateRow.header_type === 'text' && bodyPlaceholderKeys(templateRow.header_content).length > 0 &&
      sendable.some((row) => !row.template_header_text?.trim())) {
    throw new BroadcastError('params_unrecoverable',
      'The original header value is unavailable. Create a new broadcast with a header value.', 422);
  }

  if (buttonVariables(templateRow).some(({ index }) =>
    sendable.some((row) => !row.template_button_params?.[index]?.trim()))) {
    throw new BroadcastError('params_unrecoverable',
      'The original button value is unavailable. Create a new broadcast with button values.', 422);
  }

  // Media headers need a media id on every send; see resolveHeaderMediaId.
  // Resolved before any row is claimed, so a refusal or a failed upload
  // consumes no failures.
  const headerType = templateRow.header_type;
  const headerMediaId = isHeaderMediaKind(headerType)
    ? await resolveHeaderMediaId(db, broadcast, headerType, phoneNumberId, accessToken, {
        id: opts.headerMediaId,
        url: opts.headerMediaUrl,
      })
    : undefined;

  // Case 2 is the only one needing custom-field lookups; skip the
  // round-trips entirely when every row already carries its params.
  const needsResolution = sendable.filter((r) => !Array.isArray(r.template_params));
  const templateVariables = (broadcast.template_variables ?? null) as Record<
    string,
    VariableMapping
  > | null;
  const templateHasPlaceholders =
    bodyPlaceholderKeys(templateRow.body_text).length > 0;

  if (needsResolution.length > 0 && !templateVariables && templateHasPlaceholders) {
    // Case 4 — thrown before any claim, so the rows stay 'failed'.
    throw new BroadcastError(
      'params_unrecoverable',
      'This broadcast was created before per-recipient template values were stored, so its personalization cannot be reproduced. Create a new broadcast for these recipients instead.',
      422
    );
  }

  const customValues =
    needsResolution.length > 0 && templateVariables
      ? await fetchCustomValueIndex(
          db,
          needsResolution.map((r) => r.contact!.id)
        )
      : new Map();

  const messageParams: SendTimeParams | undefined = headerMediaId
    ? { headerMediaId }
    : undefined;

  // Claim: compare-and-set on status and attempt number. Only rows we
  // actually win are planned, so concurrent retries can't double-send.
  //
  // Rows that already carry their params are claimed in batches, one
  // request per CLAIM_BATCH_SIZE rows of the same attempt number, so a
  // large retry fits inside a short (Vercel) request. Rows whose params
  // are resolved here are claimed one by one, with the resolved params
  // stored on the row so a later batched run can send them as they are.
  const claimedAt = new Date().toISOString();
  const claimed = new Map<string, { attemptCount: number; params: string[] }>();
  const groups = new Map<number | null, FailedRecipientRow[]>();
  for (const row of sendable) {
    if (!Array.isArray(row.template_params)) {
      const contact = row.contact!;
      const attemptCount = (row.attempt_count ?? 1) + 1;
      const params = templateVariables
        ? resolveVariables(templateVariables, contact, customValues.get(contact.id))
        : [];
      const { data: won, error: claimErr } = await db
        .from('broadcast_recipients')
        .update({
          status: 'pending',
          error_message: null,
          attempt_count: attemptCount,
          last_attempt_at: claimedAt,
          template_params: params,
        })
        .eq('id', row.id)
        .eq('status', 'failed')
        .select('id');
      if (claimErr) {
        console.error('[broadcast-core] retry claim error:', claimErr);
        continue;
      }
      if (won?.length) claimed.set(row.id, { attemptCount, params });
      continue;
    }
    const key = row.attempt_count ?? null;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const [stored, rowsInGroup] of groups) {
    const attemptCount = (stored ?? 1) + 1;
    for (let i = 0; i < rowsInGroup.length; i += CLAIM_BATCH_SIZE) {
      const batch = rowsInGroup.slice(i, i + CLAIM_BATCH_SIZE);
      let claim = db
        .from('broadcast_recipients')
        .update({
          status: 'pending',
          error_message: null,
          attempt_count: attemptCount,
          last_attempt_at: claimedAt,
        })
        .in('id', batch.map((row) => row.id))
        .eq('status', 'failed');
      claim = stored === null ? claim.is('attempt_count', null) : claim.eq('attempt_count', stored);
      const { data: won, error: claimErr } = await claim.select('id');
      if (claimErr) {
        console.error('[broadcast-core] retry claim error:', claimErr);
        continue;
      }
      const wonIds = new Set((won ?? []).map((r) => r.id as string));
      for (const row of batch) {
        if (wonIds.has(row.id)) {
          claimed.set(row.id, { attemptCount, params: row.template_params as string[] });
        }
      }
    }
  }

  const planned: PlannedRecipient[] = [];
  for (const row of sendable) {
    const claim = claimed.get(row.id);
    if (!claim) continue; // lost the race
    planned.push({
      recipientRowId: row.id,
      attemptCount: claim.attemptCount,
      phone: row.contact!.phone as string,
      params: claim.params,
      ...((messageParams || row.template_header_text != null || row.template_button_params != null) ? {
        messageParams: {
          ...messageParams,
          ...(row.template_header_text != null ? { headerText: row.template_header_text } : {}),
          ...(row.template_button_params != null ? { buttonParams: row.template_button_params } : {}),
        },
      } : {}),
    });
  }

  // Back to 'sending' so the list page resumes polling and Delete stays
  // disabled while the fan-out runs.
  let runStartedAt: string | null | undefined;
  if (planned.length > 0) {
    const { data: run } = await db
      .from('broadcasts')
      .update({ status: 'sending', updated_at: new Date().toISOString() })
      .eq('id', broadcastId)
      .select('started_at')
      .single();
    runStartedAt = run?.started_at;
  }

  return {
    broadcastId,
    runStartedAt,
    templateName: broadcast.template_name,
    reviewedTemplateId: broadcast.template_id ?? undefined,
    templateLanguage,
    phoneNumberId,
    accessToken,
    templateRow,
    connectionType,
    sendMps,
    planned,
    rejected: 0,
    isRetry: true,
    remaining,
  };
}

/** A pending recipient row joined to its contact, as read for a send. */
interface PendingRecipientRow {
  id: string;
  contact_id: string | null;
  attempt_count: number | null;
  template_params: unknown;
  template_header_text?: string | null;
  template_button_params?: Record<number, string> | null;
  contact: Contact | null;
}

/**
 * Build a {@link BroadcastPlan} for a broadcast whose `broadcasts` row
 * and `pending` `broadcast_recipients` rows already exist — saved by the
 * dashboard wizard (`use-broadcast-sending`), which resolves the audience,
 * creates the broadcast, and inserts recipient rows (each already carrying
 * its resolved `template_params`) client-side.
 *
 * Only {@link planBroadcastStart} calls this, after it has claimed the
 * broadcast as 'sending'. Its job is turning those rows into a plan for
 * {@link deliverBroadcast}, the same way {@link planBroadcastRetry}
 * does for a retry. Unlike a retry there is no prior attempt to reconcile:
 * no variable re-resolution, no per-row claim (the start's status claim
 * already keeps a second start out), no media-URL prompt (the wizard
 * collected it before insert).
 */
export async function planBroadcastSend(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<BroadcastPlan> {
  const { data: broadcast, error: bErr } = await db
    .from('broadcasts')
    .select(
      'id, created_at, template_id, template_name, template_language, header_media_url, header_media_id, header_media_uploaded_at, status, started_at'
    )
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (bErr) {
    console.error('[broadcast-core] send read broadcast error:', bErr);
    throw new BroadcastError('internal', 'Failed to read broadcast', 500);
  }
  if (!broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  // Scheduled and draft broadcasts also hold pending rows; only one that
  // planBroadcastStart has claimed as 'sending' may send.
  if (broadcast.status !== 'sending') {
    throw new BroadcastError('conflict', 'This broadcast is not ready to send.', 409);
  }

  const templateLanguage = broadcast.template_language || 'en_US';

  // Paged for the same reason noted in planBroadcastRetry above: a plain
  // `.limit()` is clipped to the server's `max_rows`, so a broadcast
  // larger than that planned only its first 1,000 recipients and
  // stranded the rest in 'pending'. A continuous run reads every row:
  // nothing picks its leftover 'pending' rows back up. A batched run only
  // reads what it can send before its deadline; the broadcast cron plans
  // the rest in the next run (planBroadcastResume).
  const maxRows =
    getBroadcastDeliveryMode() === 'batched' ? BATCH_MAX_ROWS : undefined;
  const { rows: rawRows, error: rErr } = await fetchAllRows<
    Record<string, unknown>
  >(
    (from, to) =>
      db
        .from('broadcast_recipients')
        .select('id, contact_id, attempt_count, template_params, template_header_text, template_button_params, contact:contacts(*)')
        .eq('broadcast_id', broadcastId)
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows }
  );
  if (rErr) {
    console.error('[broadcast-core] send read recipients error:', rErr);
    throw new BroadcastError('internal', 'Failed to read recipients', 500);
  }

  const rows = (rawRows ?? []) as unknown as PendingRecipientRow[];

  // A contact deleted in the gap between the wizard's insert and this
  // call leaves nothing to dial. Rare, but the window is real, and
  // failing loudly here beats a row silently stuck 'pending' forever.
  const orphaned = rows.filter((r) => !r.contact?.phone);
  const sendable = rows.filter((r) => r.contact?.phone);
  for (const row of orphaned) {
    await db
      .from('broadcast_recipients')
      .update({ status: 'failed', error_message: 'Contact no longer exists' })
      .eq('id', row.id);
  }

  if (sendable.length === 0) {
    return {
      broadcastId,
      templateName: broadcast.template_name,
      templateLanguage,
      phoneNumberId: '',
      accessToken: '',
      templateRow: null,
      planned: [],
      rejected: 0,
    };
  }

  const { phoneNumberId, accessToken, templateRow, connectionType, sendMps } =
    await loadSendContext(db, accountId, broadcast.template_name, templateLanguage, broadcast.template_id);

  // `template_params` was resolved and stored by the wizard at insert
  // time, so every row already carries exactly what to send — no
  // variable resolution happens here, only the message shape.
  const headerType = templateRow?.header_type;
  // Media headers go out by Meta media id (see resolveHeaderMediaId). The
  // wizard has already uploaded it, so this normally just reads the stored id.
  let messageParams: SendTimeParams | undefined;
  if (isHeaderMediaKind(headerType)) {
    try {
      const headerMediaId = await resolveHeaderMediaId(
        db,
        broadcast,
        headerType,
        phoneNumberId,
        accessToken
      );
      messageParams = { headerMediaId };
    } catch (e) {
      // The start already stamped the broadcast 'sending'. Fail the
      // pending rows with the reason and close the broadcast,
      // otherwise it polls 'sending' forever; a retry can pick them up
      // once the media is fixed.
      await db
        .from('broadcast_recipients')
        .update({
          status: 'failed',
          error_message: e instanceof Error ? e.message : 'Media upload failed',
        })
        .eq('broadcast_id', broadcastId)
        .eq('status', 'pending');
      await finalizeBroadcastStatus(db, broadcastId, 0);
      throw e;
    }
  }

  const planned: PlannedRecipient[] = sendable.map((row) => ({
    recipientRowId: row.id,
    attemptCount: row.attempt_count ?? 1,
    phone: row.contact!.phone as string,
    params: Array.isArray(row.template_params) ? (row.template_params as string[]) : [],
    ...((messageParams || row.template_header_text != null || row.template_button_params != null) ? {
        messageParams: {
          ...messageParams,
          ...(row.template_header_text != null ? { headerText: row.template_header_text } : {}),
          ...(row.template_button_params != null ? { buttonParams: row.template_button_params } : {}),
        },
      } : {}),
  }));

  return {
    broadcastId,
    runStartedAt: broadcast.started_at,
    templateName: broadcast.template_name,
    reviewedTemplateId: broadcast.template_id ?? undefined,
    templateLanguage,
    phoneNumberId,
    accessToken,
    templateRow,
    connectionType,
    sendMps,
    planned,
    rejected: 0,
  };
}

/**
 * Start a broadcast that has not gone out yet (the wizard's "Send now", a
 * scheduled one, or a cancelled schedule). Its `broadcasts` row and
 * `pending` recipient rows were saved earlier, so this flips it to
 * 'sending' and plans it ({@link planBroadcastSend}).
 *
 * `from` is the statuses it may start from. The cron leaves the default
 * ('scheduled'), so it can never send a schedule that was cancelled a
 * moment after it looked. A "Start now" click also allows 'draft': a
 * cancelled schedule keeps its recipients and can still be sent.
 *
 * The flip is a compare-and-set on status, so the cron and a "Start now"
 * click can't both start it — the loser gets a 409. With `dueBy` (the cron)
 * it also needs the scheduled time to have come, so a schedule moved later
 * after the cron looked is not started early.
 *
 * When planning fails the pending rows are failed with the reason and the
 * broadcast is closed. Retry can pick them up; otherwise the row would
 * sit on 'sending' forever.
 */
export async function planBroadcastStart(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  from: ('scheduled' | 'draft' | 'awaiting_template')[] = ['scheduled'],
  dueBy?: string
): Promise<BroadcastPlan> {
  // The wizard saves the broadcast first and its recipients after, and sets
  // the total last. A broadcast whose saved recipients don't match its total
  // is still being saved, or was cut off. Starting it would send to only
  // part of the list.
  const { data: expected, error: expectedError } = await db
    .from('broadcasts')
    .select(`total_recipients,${reviewColumns}`)
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  const { count: saved, error: savedError } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);
  if (expectedError || savedError) {
    console.error('[broadcast-core] start check error:', expectedError ?? savedError);
    throw new BroadcastError('internal', 'Failed to start broadcast', 500);
  }
  if (
    expected &&
    typeof expected.total_recipients === 'number' &&
    typeof saved === 'number' &&
    saved !== expected.total_recipients
  ) {
    throw new BroadcastError(
      'incomplete',
      'This broadcast has not finished saving its recipients, so it was not started. Create it again.',
      409
    );
  }

  let checked: string | undefined;
  if (expected?.template_review || expected?.template_category) {
    if (!expected.total_recipients) {
      throw new BroadcastError('incomplete', 'Save the recipients before starting this broadcast.', 409);
    }
    if (dueBy && expected.scheduled_at) {
      const late = Date.parse(dueBy) - Date.parse(expected.scheduled_at);
      if (late < 0 || late > maxLateMs()) {
        throw new BroadcastError('conflict', 'The schedule changed.', 409);
      }
    }
    if (!from.includes(expected.status as (typeof from)[number])) {
      throw new BroadcastError('conflict', 'This broadcast can no longer be started.', 409);
    }
    const review = await verifyBroadcastTemplate(db, accountId, expected);
    if (!review.saved || review.review !== 'ready') {
      throw new BroadcastError('template_review', review.reason ?? 'Template review is required before sending.', 409);
    }
    checked = review.checked;
  }
  let claim = db
    .from('broadcasts')
    .update({ status: 'sending', scheduled_at: null })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .in('status', from);
  if (checked && expected?.template_id) {
    claim = claim
      .eq('template_checked_at', checked)
      .eq('template_review', 'ready')
      .eq('template_id', expected.template_id);
    claim = expected.scheduled_at
      ? claim.eq('scheduled_at', expected.scheduled_at)
      : claim.is('scheduled_at', null);
  }
  if (dueBy && (!expected?.template_category || expected.scheduled_at)) {
    claim = claim.lte('scheduled_at', dueBy);
  }
  const { data: claimed, error } = await claim.select('id');
  if (error) {
    console.error('[broadcast-core] start claim error:', error);
    throw new BroadcastError('internal', 'Failed to start broadcast', 500);
  }
  if (!claimed || claimed.length === 0) {
    throw new BroadcastError('conflict', 'This broadcast can no longer be started.', 409);
  }

  try {
    return await planBroadcastSend(db, accountId, broadcastId);
  } catch (e) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: e instanceof Error ? e.message : 'Could not start the broadcast',
      })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending');
    await finalizeBroadcastStatus(db, broadcastId, 0);
    throw e;
  }
}

const SEND_WINDOW_ELAPSED = 'Send window elapsed — retry again';

/** True once something other than a running fan-out moved the broadcast off 'sending'. */
async function wasStopped(db: SupabaseClient, broadcastId: string): Promise<boolean> {
  const { data } = await db
    .from('broadcasts')
    .select('status')
    .eq('id', broadcastId)
    .maybeSingle();
  return typeof data?.status === 'string' && data.status !== 'sending';
}

/**
 * Stop a running broadcast. Recipients not yet sent become 'failed' so
 * the normal retry resumes them. Wait for recipients already claimed by
 * the worker to settle before opening the broadcast for retry.
 */
export async function stopBroadcast(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<void> {
  const { data: broadcast, error } = await db
    .from('broadcasts')
    .select('id, status, started_at')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    console.error('[broadcast-core] stop read broadcast error:', error);
    throw new BroadcastError('internal', 'Failed to read broadcast', 500);
  }
  if (!broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  if (broadcast.status !== 'sending') {
    throw new BroadcastError('conflict', 'This broadcast is not sending.', 409);
  }

  const { error: updateError } = await db
    .from('broadcast_recipients')
    .update({
      status: 'failed',
      error_message: 'Stopped — retry to resume',
      dispatch_started_at: null,
    })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending')
    .or(`dispatch_started_at.is.null,dispatch_started_at.lt.${new Date(Date.now() - DISPATCH_STALE_MS).toISOString()}`);
  if (updateError) {
    console.error('[broadcast-core] stop recipients error:', updateError);
    throw new BroadcastError('internal', 'Failed to stop broadcast', 500);
  }

  // Let accepted requests record their result before allowing a retry.
  const drainDeadline = Date.now() + META_SEND_TIMEOUT_MS + STOP_CHECK_INTERVAL_MS;
  while (true) {
    const { data: active, error } = await db.from('broadcast_recipients')
      .select('id').eq('broadcast_id', broadcastId).eq('status', 'pending')
      .not('dispatch_started_at', 'is', null).limit(1);
    if (error) throw new BroadcastError('internal', 'Failed to check in-flight messages', 500);
    if (!active?.length) break;
    if (Date.now() >= drainDeadline) {
      throw new BroadcastError('conflict', 'Some messages are still sending. Try stopping again shortly.', 409);
    }
    await sleep(STOP_DRAIN_POLL_INTERVAL_MS);
  }
  await finalizeBroadcastStatus(db, broadcastId, 0, true, broadcast.started_at);
}

export interface DeliverOptions {
  /**
   * When the request running this fan-out began. Vercel's limit counts
   * from the start of the request, `after()` work included, so a batched
   * run's deadline is measured from here. Defaults to now.
   */
  requestStartedAt?: number;
  /** The caller already holds the broadcast's send lease (the cron's resume). */
  leaseHeld?: boolean;
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * Sends overlap while their starts are spaced at the workspace speed,
 * capped by the live Meta tier and coexistence limit.
 *
 * `BROADCAST_DELIVERY_MODE` decides how long it runs:
 *
 * - continuous: until every planned row is sent, or DELIVER_BUDGET_MS;
 *   rows not reached by then are failed so retry can resend them.
 * - batched: under a send lease, until BATCH_DELIVER_BUDGET_MS after the
 *   request began. Requests already with Meta finish and are recorded;
 *   rows not reached stay 'pending' (attempt number unchanged), the lease
 *   is let go, and the broadcast cron continues with the next run
 *   ({@link planBroadcastResume}). Only the run that finds nothing left
 *   pending closes the broadcast.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan,
  opts: DeliverOptions = {}
): Promise<void> {
  const batched = getBroadcastDeliveryMode() === 'batched';
  let sentCount = 0;
  let superseded = false;
  let stopped = false;
  // Set when the reviewed template stopped being sendable mid-run.
  let awaitingTemplate = false;
  // Batched only: the deadline came, so this run hands over to the next.
  let outOfTime = false;
  const startedAt = Date.now();
  const deadlineAt = batched
    ? (opts.requestStartedAt ?? startedAt) + BATCH_DELIVER_BUDGET_MS
    : startedAt + DELIVER_BUDGET_MS;
  const expired = () => Date.now() >= deadlineAt;
  let lastStopCheck = startedAt;
  let nextRecipient = 0;
  let nextSendAt = 0;
  let turn = Promise.resolve();

  if (batched && !opts.leaseHeld) {
    const lease = await takeSendLease(db, plan.broadcastId);
    if (lease === 'lost') {
      // Stopped already, or another run is sending this broadcast.
      log.info('fan-out skipped, the broadcast is not free to send', {
        broadcast: plan.broadcastId,
      });
      return;
    }
    // On 'error' send anyway: each row is still claimed on its own, so
    // nothing can go out twice, and the run lets go of the lease at the
    // end, which is what lets the cron continue it.
  }

  async function deliverRecipient(recipient: PlannedRecipient, intervalMs: number) {
    async function failUnclaimed(message: string) {
      await db.from('broadcast_recipients').update({
        status: 'failed',
        error_message: message,
        phone_attempted: internationalPhone(`+${toMetaPhone(recipient.phone)}`),
        template_params: recipient.params,
      }).eq('id', recipient.recipientRowId).eq('attempt_count', recipient.attemptCount)
        .eq('status', 'pending').is('dispatch_started_at', null);
    }

    if (expired()) {
      if (batched) outOfTime = true;
      else await failUnclaimed(SEND_WINDOW_ELAPSED);
      return;
    }

    // A stop can fail an unclaimed row, but a claimed row has to settle
    // before the same recipient can be retried.
    const { data: owned, error: ownedError } = await db.from('broadcast_recipients')
      .update({ dispatch_started_at: new Date().toISOString() })
      .eq('id', recipient.recipientRowId)
      .eq('status', 'pending')
      .eq('attempt_count', recipient.attemptCount)
      .is('dispatch_started_at', null)
      .select(plan.reviewedTemplateId ? 'id,broadcasts!inner(status,template_id,template_review)' : 'id');
    if (ownedError) {
      await failUnclaimed(`Could not check the message before sending: ${ownedError.message}`);
      return;
    }
    if (plan.reviewedTemplateId && owned?.length) {
      const campaign = (owned[0] as unknown as { broadcasts: ReviewedBroadcast }).broadcasts;
      if (
        campaign?.status !== 'sending' ||
        campaign.template_id !== plan.reviewedTemplateId ||
        campaign.template_review !== 'ready'
      ) {
        // The template changed or lost its approval mid-send. Hand this
        // row back unsent and stop claiming more. Other workers may still
        // have a request with Meta, so the broadcast only moves to
        // awaiting_template once they have all settled (see the finally
        // below): a restart before then would trip over their claims.
        await db.from('broadcast_recipients')
          .update({ dispatch_started_at: null })
          .eq('id', recipient.recipientRowId)
          .eq('attempt_count', recipient.attemptCount)
          .eq('status', 'pending');
        if (campaign?.status === 'sending' && campaign.template_id === plan.reviewedTemplateId) {
          awaitingTemplate = true;
        }
        superseded = true;
        return;
      }
    }
    if (!owned?.length) {
      superseded = true;
      return;
    }

    const variants = phoneVariants(toMetaPhone(recipient.phone));
    let sentMessageId: string | null = null;
    let lastError: string | null = null;
    // Batched only: the deadline came before this row's turn to send.
    let deferred = false;
    // The number we actually dialled — a trunk-prefix variant may win,
    // and that is what deserves recording, not the stored contact
    // number.
    let attemptedPhone = recipient.phone;

    for (const variant of variants) {
      attemptedPhone = variant;

      try {
        let messageParams = recipient.messageParams;
        const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, '');
        for (const [index, button] of (plan.templateRow?.buttons ?? []).entries()) {
          if (!site || button.type !== 'URL' || button.url !== site + '/r/{{1}}') continue;
          const destination = new URL(recipient.messageParams?.buttonParams?.[index] ?? '');
          if (destination.protocol !== 'https:' || destination.username || destination.password) {
            throw new Error('Tracked buttons require an HTTPS destination.');
          }
          const { data: link, error } = await db.from('broadcast_button_links')
            .insert({ recipient_id: recipient.recipientRowId, destination: destination.href })
            .select('token').single();
          if (error || !link) throw new Error('Could not create tracked button link.');
          const { error: countError } = await db.from('broadcasts').update({ link_click_count: 0 })
            .eq('id', plan.broadcastId).is('link_click_count', null);
          if (countError) throw new Error('Could not initialize click tracking.');
          messageParams = { ...messageParams, buttonParams: { ...messageParams?.buttonParams, [index]: link.token } };
        }
        let request: ReturnType<typeof sendTemplateMessage> | undefined;
        const slot = turn.then(async () => {
          const wait = Math.ceil(nextSendAt - Date.now());
          if (wait > 0) await sleep(wait);
          if (expired()) {
            if (batched) deferred = outOfTime = true;
            else lastError = SEND_WINDOW_ELAPSED;
            return;
          }
          if (Date.now() - lastStopCheck >= STOP_CHECK_INTERVAL_MS) {
            lastStopCheck = Date.now();
            if (await wasStopped(db, plan.broadcastId)) stopped = superseded = true;
          }
          if (stopped) {
            lastError = 'Stopped — retry to resume';
            return;
          }

          nextSendAt = Date.now() + intervalMs;
          request = sendTemplateMessage({
            phoneNumberId: plan.phoneNumberId,
            accessToken: plan.accessToken,
            to: variant,
            templateName: plan.templateName,
            language: plan.templateLanguage,
            template: plan.templateRow ?? undefined,
            messageParams,
            params: recipient.params,
            signal: AbortSignal.timeout(META_SEND_TIMEOUT_MS),
          });
        });
        turn = slot.catch(() => {});
        await slot;
        if (!request) break;
        sentMessageId = (await request).messageId;
        lastError = null;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        lastError = message;

        // Throttling gets no special handling in-loop: the row is
        // stamped failed with Meta's message and recovered by the retry
        // endpoint, the same path every other failure takes. Re-sending
        // inside the invocation only spent budget to reach the same row.
        //
        // Only a "recipient not allowed" error is worth another variant.
        if (!isRecipientNotAllowedError(lastError)) break;
      }
    }

    if (deferred) {
      // Nothing went to Meta for it in this run: hand the row back as it
      // was, for the next run to send.
      await db.from('broadcast_recipients').update({ dispatch_started_at: null })
        .eq('id', recipient.recipientRowId).eq('attempt_count', recipient.attemptCount)
        .eq('status', 'pending');
      return;
    }

    if (sentMessageId) sentCount++;
    await db.from('broadcast_recipients').update({
      ...(sentMessageId ? {
        status: 'sent',
        sent_at: new Date().toISOString(),
        whatsapp_message_id: sentMessageId,
        error_message: null,
      } : {
        status: 'failed',
        error_message: lastError || 'Unknown error',
      }),
      dispatch_started_at: null,
      phone_attempted: internationalPhone(`+${toMetaPhone(attemptedPhone)}`),
      template_params: recipient.params,
    }).eq('id', recipient.recipientRowId).eq('attempt_count', recipient.attemptCount)
      .eq('status', 'pending');
  }

  try {
    const throughput = plan.planned.length ? await getPhoneNumberThroughput({
      phoneNumberId: plan.phoneNumberId,
      accessToken: plan.accessToken,
    }) : null;
    const { messagesPerSecond, intervalMs } = getSendPacing(
      throughput?.level, plan.connectionType === 'coexistence', plan.sendMps,
    );
    const workers = Math.min(plan.planned.length, MAX_IN_FLIGHT, messagesPerSecond * 2);
    log.info('fan-out started', {
      broadcast: plan.broadcastId,
      recipients: plan.planned.length,
      throughputLevel: throughput?.level,
      messagesPerSecond,
      workers,
      mode: batched ? 'batched' : 'continuous',
    });

    const results = await Promise.allSettled(Array.from({ length: workers }, async () => {
      while (!superseded && !outOfTime && nextRecipient < plan.planned.length) {
        await deliverRecipient(plan.planned[nextRecipient++], intervalMs);
      }
    }));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    // Terminal status only — counts are trigger-owned (see the note
    // above). If nothing sent, the broadcast failed outright; a partial
    // send is still 'sent' (per-recipient failures show in failed_count).
    //
    // On a retry, this run's tally is the wrong basis: a broadcast that
    // originally sent 90 of 100 and then fails all 10 retries has
    // sentCount === 0 here, and marking it 'failed' would erase the 90
    // successes from the UI. Use the trigger-maintained total instead.
    // The same goes for every batched run, which only sees its own part.
    //
    // A superseded fan-out sets no status: a stop already did, or a newer
    // send is running and owns it.
    //
    // Guarded on its own so a failure here can't mask whatever error
    // brought us into the `finally` — that error still propagates to the
    // caller's logs.
    try {
      if (awaitingTemplate) {
        await db.from('broadcasts')
          .update({ status: 'awaiting_template' })
          .eq('id', plan.broadcastId)
          .eq('status', 'sending')
          .eq('template_id', plan.reviewedTemplateId);
        log.info('fan-out paused for template review', { broadcast: plan.broadcastId, sent: sentCount });
      } else if (superseded) {
        log.info('fan-out superseded', { broadcast: plan.broadcastId, sent: sentCount });
      } else if (batched) {
        const outcome = await settleBroadcastRun(db, plan, sentCount);
        log.info(outcome === 'paused' ? 'fan-out paused for the next run' : 'fan-out finished', {
          broadcast: plan.broadcastId,
          sent: sentCount,
          of: plan.planned.length,
          ms: Date.now() - startedAt,
        });
      } else {
        await finalizeBroadcastStatus(db, plan.broadcastId, sentCount, plan.isRetry, plan.runStartedAt);
        log.info('fan-out finished', {
          broadcast: plan.broadcastId,
          sent: sentCount,
          of: plan.planned.length,
          ms: Date.now() - startedAt,
        });
      }
    } catch (error) {
      console.error(
        `[broadcast-core] failed to finalize status for ${plan.broadcastId}:`,
        error
      );
    }
  }
}

/**
 * Take a sending broadcast's lease (`broadcasts.send_lease_until`, see
 * migration 079) for one batched run: a compare-and-set, so two runs can't
 * both hold it.
 *
 * A new run (start, retry, API) may take a lease that is unset or has run
 * out. `expiredOnly` (the cron's resume) takes only one that has run out,
 * so a broadcast started before batched delivery existed, which has none,
 * is never picked up by surprise.
 */
export async function takeSendLease(
  db: SupabaseClient,
  broadcastId: string,
  expiredOnly = false
): Promise<'taken' | 'lost' | 'error'> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let claim = db
    .from('broadcasts')
    .update({ send_lease_until: new Date(now + SEND_LEASE_MS).toISOString() })
    .eq('id', broadcastId)
    .eq('status', 'sending');
  claim = expiredOnly
    ? claim.lt('send_lease_until', nowIso)
    : claim.or(`send_lease_until.is.null,send_lease_until.lt.${nowIso}`);
  const { data, error } = await claim.select('id');
  if (error) {
    console.error('[broadcast-core] send lease error:', error);
    return 'error';
  }
  return data?.length ? 'taken' : 'lost';
}

/**
 * End a batched run: close the broadcast when nothing is left pending,
 * otherwise let go of the lease (set it to now, so the next cron tick
 * finds it run out) and leave the broadcast 'sending' for the next run.
 */
export async function settleBroadcastRun(
  db: SupabaseClient,
  plan: Pick<BroadcastPlan, 'broadcastId' | 'runStartedAt'>,
  sentThisRun: number
): Promise<'paused' | 'finished'> {
  const { count, error } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', plan.broadcastId)
    .eq('status', 'pending');
  if (error || (count ?? 0) > 0) {
    // On a failed count, pausing is the safe guess: the next run finds
    // out what is left and closes the broadcast if it is nothing.
    if (error) console.error('[broadcast-core] pending count error:', error);
    await db
      .from('broadcasts')
      .update({ send_lease_until: new Date().toISOString() })
      .eq('id', plan.broadcastId)
      .eq('status', 'sending');
    return 'paused';
  }
  await finalizeBroadcastStatus(db, plan.broadcastId, sentThisRun, true, plan.runStartedAt);
  return 'finished';
}

/** A sending broadcast whose batched run ended or died. */
export interface StalledBroadcast {
  id: string;
  account_id: string;
  send_lease_until: string;
}

/** Sending broadcasts whose lease has run out, longest waiting first. */
export async function findStalledBroadcasts(
  db: SupabaseClient,
  limit: number
): Promise<StalledBroadcast[]> {
  const { data, error } = await db
    .from('broadcasts')
    .select('id, account_id, send_lease_until')
    .eq('status', 'sending')
    .lt('send_lease_until', new Date().toISOString())
    .order('send_lease_until', { ascending: true })
    .limit(limit);
  if (error) {
    throw new BroadcastError('internal', `Failed to find broadcasts to continue: ${error.message}`, 500);
  }
  return (data ?? []) as StalledBroadcast[];
}

const PAUSED_TOO_LONG = 'Sending was paused for too long — retry to resume';
const INTERRUPTED = 'Sending was interrupted, so this message may already have gone out';

/**
 * Continue a broadcast whose batched run ended or died (the cron calls
 * this for each {@link findStalledBroadcasts} row). Returns the next
 * run's plan, holding the lease, or null when there is nothing to send:
 * another tick took it, or it was closed here.
 *
 * - The lease is taken first, so only one tick continues a broadcast.
 * - A broadcast whose lease ran out longer ago than
 *   `BROADCAST_MAX_LATE_HOURS` (the cron was down, say) is not continued
 *   at a surprising time: its pending rows are failed for retry, and it
 *   is closed.
 * - Rows a dead run had already claimed may have reached Meta, so they
 *   are failed with a note rather than sent again.
 * - Rows not reached keep their attempt number: a pause is not an attempt.
 */
export async function planBroadcastResume(
  db: SupabaseClient,
  stalled: StalledBroadcast
): Promise<BroadcastPlan | null> {
  const lease = await takeSendLease(db, stalled.id, true);
  if (lease !== 'taken') return null;

  const failPending = (message: string, claimedOnly: boolean) => {
    let update = db
      .from('broadcast_recipients')
      .update({ status: 'failed', error_message: message, dispatch_started_at: null })
      .eq('broadcast_id', stalled.id)
      .eq('status', 'pending');
    if (claimedOnly) update = update.not('dispatch_started_at', 'is', null);
    return update;
  };

  if (Date.now() - Date.parse(stalled.send_lease_until) > maxLateMs()) {
    log.warn('paused too long, not continuing', { broadcast: stalled.id });
    await failPending(PAUSED_TOO_LONG, false);
    await finalizeBroadcastStatus(db, stalled.id, 0, true);
    return null;
  }

  // The lease outlives the run that held it, so no run owns these claims.
  const { error: interruptedError } = await failPending(INTERRUPTED, true);
  if (interruptedError) {
    // Planning reads every pending row, claimed ones included; continuing
    // now could send one of them a second time. The next tick tries again.
    console.error('[broadcast-core] resume interrupted rows error:', interruptedError);
    await settleBroadcastRun(db, { broadcastId: stalled.id }, 0);
    return null;
  }

  try {
    return await planBroadcastSend(db, stalled.account_id, stalled.id);
  } catch (e) {
    // Stopped since the scan: nothing to do.
    if (e instanceof BroadcastError && e.code === 'conflict') return null;
    // Same as a start that can't be planned: fail what is left with the
    // reason, so retry can pick it up, and close the broadcast.
    await failPending(e instanceof Error ? e.message : 'Could not continue the broadcast', false);
    await finalizeBroadcastStatus(db, stalled.id, 0, true);
    throw e;
  }
}

/**
 * Move a broadcast off `sending` onto its terminal status.
 *
 * `sentThisRun` is what the current invocation managed to send. On a
 * retry (or when the caller has no tally of its own, e.g. a plan that
 * turned out to have nothing to deliver) the trigger-maintained
 * `sent_count` is consulted instead, so an earlier partial success isn't
 * relabelled as an outright failure.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  broadcastId: string,
  sentThisRun: number,
  consultStoredCount = false,
  runStartedAt?: string | null,
): Promise<void> {
  let succeeded = sentThisRun > 0;
  if (consultStoredCount || sentThisRun === 0) {
    const { data: counts } = await db
      .from('broadcasts')
      .select('sent_count')
      .eq('id', broadcastId)
      .maybeSingle();
    succeeded = (counts?.sent_count ?? sentThisRun) > 0;
  }

  let update = db
    .from('broadcasts')
    .update({
      status: succeeded ? 'sent' : 'failed',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
  if (runStartedAt !== undefined) {
    update = update.eq('status', 'sending');
    update = runStartedAt === null
      ? update.is('started_at', null)
      : update.eq('started_at', runStartedAt);
  }
  await update;
}
