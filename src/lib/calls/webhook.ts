import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '@/lib/log';
import { inBackground } from './ring';
import {
  applyTerminate,
  findCall,
  recordInboundCall,
  transitionCall,
  type CallRow,
} from './store';

const log = createLogger('calls-webhook');

/** `value` of a change on Meta's `calls` webhook field. */
export interface CallsWebhookValue {
  metadata?: { phone_number_id?: string };
  contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
  calls?: Array<{
    id: string;
    from?: string;
    to?: string;
    event: string;
    direction?: string;
    timestamp?: string;
    session?: { sdp_type?: string; sdp?: string };
    status?: string;
    start_time?: string;
    end_time?: string;
    duration?: number;
    errors?: unknown;
  }>;
  statuses?: Array<{
    id: string;
    type?: string;
    status: string;
    timestamp?: string;
    recipient_id?: string;
  }>;
}

export interface CallsWebhookDeps {
  db: SupabaseClient;
  resolveAccount: (
    phoneNumberId: string
  ) => Promise<{ accountId: string; ownerUserId: string } | null>;
  /** Finds or creates the contact and chat for a caller, as an inbound message would. */
  resolveChat: (args: {
    accountId: string;
    ownerUserId: string;
    phone: string;
    name: string;
  }) => Promise<{ contactId: string; conversationId: string } | null>;
  /** Rings the mobile app on members' phones; see ./ring. */
  ring?: (
    call: CallRow,
    caller: { name: string; phone: string }
  ) => Promise<void>;
  /** For tests; waits between lookups of a call we just placed. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Meta can send a call's first webhook before its reply to our
 * connect request reaches us and we store the call's id, so look a
 * few times before giving up on a call we placed.
 */
const LOOKUP_DELAYS_MS = [0, 300, 700, 1_500];

async function findPlacedCall(
  deps: CallsWebhookDeps,
  accountId: string,
  waCallId: string
): Promise<CallRow | null> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (const delay of LOOKUP_DELAYS_MS) {
    if (delay) await sleep(delay);
    const call = await findCall(deps.db, accountId, waCallId);
    if (call) return call;
  }
  return null;
}

function toNumber(value: string | number | undefined): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function errorText(errors: unknown): string | null {
  const first = Array.isArray(errors) ? errors[0] : errors;
  if (!first || typeof first !== 'object') return null;
  const e = first as {
    code?: number;
    message?: string;
    error_data?: { details?: string };
  };
  const text = e.error_data?.details || e.message;
  if (!text) return null;
  return typeof e.code === 'number' ? `(#${e.code}) ${text}` : text;
}

function timestampIso(seconds: string | undefined): string {
  const n = toNumber(seconds);
  return n ? new Date(n * 1000).toISOString() : new Date().toISOString();
}

export async function handleCallsWebhook(
  value: CallsWebhookValue,
  deps: CallsWebhookDeps
): Promise<void> {
  const phoneNumberId = value.metadata?.phone_number_id;
  if (!phoneNumberId) return;
  const account = await deps.resolveAccount(phoneNumberId);
  if (!account) return;

  for (const call of value.calls ?? []) {
    try {
      if (call.event === 'connect' && call.direction !== 'BUSINESS_INITIATED') {
        await handleIncoming(call, value, account, deps);
      } else if (call.event === 'connect') {
        await handleOutboundAnswer(call, account.accountId, deps);
      } else if (call.event === 'terminate') {
        await applyTerminate(deps.db, account.accountId, {
          waCallId: call.id,
          status: call.status ?? '',
          durationSeconds: toNumber(call.duration),
          startTime: toNumber(call.start_time),
          endTime: toNumber(call.end_time),
          error: errorText(call.errors),
        });
      }
    } catch (error) {
      log.error('call event failed', {
        event: call.event,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const status of value.statuses ?? []) {
    if (status.type !== 'call') continue;
    try {
      await handleOutboundStatus(status, account.accountId, deps);
    } catch (error) {
      log.error('call status failed', {
        status: status.status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Meta's SDP answer for a call we placed. The caller's browser or app
 * is watching the row and connects its audio once this lands.
 */
async function handleOutboundAnswer(
  call: NonNullable<CallsWebhookValue['calls']>[number],
  accountId: string,
  deps: CallsWebhookDeps
) {
  const sdp = call.session?.sdp;
  if (!sdp || call.session?.sdp_type !== 'answer') return;
  const row = await findPlacedCall(deps, accountId, call.id);
  if (!row) {
    log.warn('answer for an unknown call', { call: call.id });
    return;
  }
  await transitionCall(deps.db, row.id, ['ringing', 'connecting'], {
    answer_sdp: sdp,
  });
}

/** RINGING, ACCEPTED or REJECTED for a call we placed. */
async function handleOutboundStatus(
  status: NonNullable<CallsWebhookValue['statuses']>[number],
  accountId: string,
  deps: CallsWebhookDeps
) {
  const state = status.status.toUpperCase();
  if (state !== 'ACCEPTED' && state !== 'REJECTED') return;
  const row = await findPlacedCall(deps, accountId, status.id);
  if (!row || row.direction !== 'outbound') return;
  const at = timestampIso(status.timestamp);
  if (state === 'ACCEPTED') {
    await transitionCall(deps.db, row.id, ['ringing', 'connecting'], {
      status: 'active',
      answered_at: at,
    });
  } else {
    await transitionCall(deps.db, row.id, ['ringing', 'connecting'], {
      status: 'rejected',
      ended_at: at,
    });
  }
}

async function handleIncoming(
  call: NonNullable<CallsWebhookValue['calls']>[number],
  value: CallsWebhookValue,
  account: { accountId: string; ownerUserId: string },
  deps: CallsWebhookDeps
) {
  const sdp = call.session?.sdp;
  if (!sdp || call.session?.sdp_type !== 'offer') {
    log.warn('incoming call without an SDP offer', { call: call.id });
    return;
  }
  if (!call.from) {
    // Callers who use a WhatsApp username may come with only a
    // business-scoped id. Contacts are keyed by phone number, so there
    // is no chat to ring for yet; the caller sees it go unanswered.
    log.warn('incoming call without a phone number', { call: call.id });
    return;
  }
  const contact =
    value.contacts?.find((c) => c.wa_id === call.from) ?? value.contacts?.[0];
  const chat = await deps.resolveChat({
    accountId: account.accountId,
    ownerUserId: account.ownerUserId,
    phone: call.from,
    name: contact?.profile?.name ?? '',
  });
  if (!chat) return;
  const recorded = await recordInboundCall(deps.db, {
    accountId: account.accountId,
    conversationId: chat.conversationId,
    contactId: chat.contactId,
    waCallId: call.id,
    offerSdp: sdp,
    at: timestampIso(call.timestamp),
  });
  log.info(
    recorded ? 'incoming call ringing' : 'incoming call already recorded',
    {
      call: call.id,
    }
  );
  if (recorded && deps.ring) {
    const ring = deps.ring;
    const caller = {
      name: contact?.profile?.name || call.from,
      phone: call.from,
    };
    inBackground(() => ring(recorded, caller));
  }
}
