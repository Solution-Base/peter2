import type { SupabaseClient } from '@supabase/supabase-js';
import { inBackground, stopRinging } from './ring';
import type { CallDirection, CallStatus, CallSummary } from '@/types';

/**
 * Server-side state for WhatsApp calls. Every function takes the
 * service-role client: answering is a claim that has to win or lose
 * atomically across every agent's tab and phone, so RLS only lets
 * members read `calls`.
 */

export interface CallRow {
  id: string;
  account_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  message_id: string | null;
  wa_call_id: string;
  direction: CallDirection;
  status: CallStatus;
  offer_sdp: string | null;
  answer_sdp: string | null;
  handled_by: string | null;
  answered_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  error: string | null;
  created_at: string;
}

export const TERMINAL_CALL_STATUSES: ReadonlySet<CallStatus> = new Set([
  'ended',
  'missed',
  'declined',
  'rejected',
  'unanswered',
  'failed',
]);

export function isTerminal(status: CallStatus): boolean {
  return TERMINAL_CALL_STATUSES.has(status);
}

/** Plain-text stand-in for chat previews, search and the public API. */
export function callPreviewText(
  direction: CallDirection,
  status: CallStatus
): string {
  if (status === 'missed') return 'Missed voice call';
  if (status === 'declined') return 'Declined voice call';
  if (
    direction === 'outbound' &&
    (status === 'rejected' || status === 'unanswered')
  ) {
    return 'Outgoing voice call, not answered';
  }
  return direction === 'inbound'
    ? 'Incoming voice call'
    : 'Outgoing voice call';
}

async function handlerName(
  db: SupabaseClient,
  userId: string | null
): Promise<string | null> {
  if (!userId) return null;
  const { data } = await db
    .from('profiles')
    .select('full_name')
    .eq('user_id', userId)
    .maybeSingle();
  const name = (data?.full_name as string | undefined)?.trim();
  return name || null;
}

export async function buildSummary(
  db: SupabaseClient,
  call: CallRow
): Promise<CallSummary> {
  return {
    call_id: call.id,
    direction: call.direction,
    status: call.status,
    duration_seconds: call.duration_seconds,
    handled_by_name: await handlerName(db, call.handled_by),
  };
}

/** Rewrites the call's chat message and the chat preview from the call row. */
export async function syncCallMessage(
  db: SupabaseClient,
  call: CallRow
): Promise<void> {
  if (!call.message_id) return;
  const text = callPreviewText(call.direction, call.status);
  const { error } = await db
    .from('messages')
    .update({ content_text: text, call_summary: await buildSummary(db, call) })
    .eq('id', call.message_id);
  if (error)
    throw new Error(`Could not update the call message: ${error.message}`);
  if (call.conversation_id) {
    await db
      .from('conversations')
      .update({ last_message_text: text, updated_at: new Date().toISOString() })
      .eq('id', call.conversation_id);
  }
}

/** Starts a chat entry for a call and links it to the call row. */
async function addCallMessage(
  db: SupabaseClient,
  call: CallRow,
  at: string,
  senderId: string | null
): Promise<CallRow> {
  if (!call.conversation_id) return call;
  const text = callPreviewText(call.direction, call.status);
  const { data: message, error } = await db
    .from('messages')
    .insert({
      conversation_id: call.conversation_id,
      sender_type: call.direction === 'inbound' ? 'customer' : 'agent',
      sender_id: senderId,
      content_type: 'call',
      content_text: text,
      message_id: call.wa_call_id,
      status: call.direction === 'inbound' ? 'delivered' : 'sent',
      created_at: at,
      call_summary: await buildSummary(db, call),
    })
    .select('id')
    .single();
  if (error)
    throw new Error(`Could not add the call to the chat: ${error.message}`);

  await db
    .from('conversations')
    .update({
      last_message_text: text,
      last_message_at: at,
      updated_at: new Date().toISOString(),
    })
    .eq('id', call.conversation_id);

  const { data: linked, error: linkError } = await db
    .from('calls')
    .update({ message_id: message.id, updated_at: new Date().toISOString() })
    .eq('id', call.id)
    .select('*')
    .single();
  if (linkError)
    throw new Error(`Could not link the call message: ${linkError.message}`);
  return linked as CallRow;
}

function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

/**
 * Records a customer's call from Meta's connect webhook. Returns null
 * when the call was already recorded (Meta retried the webhook).
 */
export async function recordInboundCall(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    contactId: string;
    waCallId: string;
    offerSdp: string;
    at: string;
  }
): Promise<CallRow | null> {
  const { data, error } = await db
    .from('calls')
    .insert({
      account_id: args.accountId,
      conversation_id: args.conversationId,
      contact_id: args.contactId,
      wa_call_id: args.waCallId,
      direction: 'inbound',
      status: 'ringing',
      offer_sdp: args.offerSdp,
      created_at: args.at,
    })
    .select('*')
    .single();
  if (isUniqueViolation(error)) return null;
  if (error) throw new Error(`Could not record the call: ${error.message}`);
  return addCallMessage(db, data as CallRow, args.at, null);
}

export async function findCall(
  db: SupabaseClient,
  accountId: string,
  waCallId: string
): Promise<CallRow | null> {
  const { data, error } = await db
    .from('calls')
    .select('*')
    .eq('account_id', accountId)
    .eq('wa_call_id', waCallId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the call: ${error.message}`);
  return (data as CallRow | null) ?? null;
}

/**
 * Moves a call to a new state, but only from one of `from`. Returns
 * null when the call had already moved on, so two people (or a
 * person and a webhook) can never both win the same transition.
 */
export async function transitionCall(
  db: SupabaseClient,
  callId: string,
  from: readonly CallStatus[],
  patch: Partial<
    Omit<CallRow, 'id' | 'account_id' | 'wa_call_id' | 'direction'>
  >
): Promise<CallRow | null> {
  const { data, error } = await db
    .from('calls')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', callId)
    .in('status', from as CallStatus[])
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`Could not update the call: ${error.message}`);
  const call = (data as CallRow | null) ?? null;
  if (call) await syncCallMessage(db, call);
  // Phones still ringing for this call can stop now.
  if (
    call &&
    call.direction === 'inbound' &&
    from.includes('ringing') &&
    call.status !== 'ringing'
  ) {
    inBackground(() => stopRinging(db, call));
  }
  return call;
}

/** Bumps the chat's unread count once, for a call nobody took. */
export async function markMissed(
  db: SupabaseClient,
  call: CallRow
): Promise<void> {
  if (!call.conversation_id) return;
  const { data } = await db
    .from('conversations')
    .select('unread_count')
    .eq('id', call.conversation_id)
    .maybeSingle();
  await db
    .from('conversations')
    .update({
      unread_count: ((data?.unread_count as number | undefined) ?? 0) + 1,
    })
    .eq('id', call.conversation_id);
}

export interface TerminateEvent {
  waCallId: string;
  /** Meta's terminate status: COMPLETED or FAILED. */
  status: string;
  durationSeconds: number | null;
  startTime: number | null;
  endTime: number | null;
  error: string | null;
}

/**
 * Applies Meta's terminate webhook. The final state depends on what
 * happened before it: a call someone was on ended; an incoming call
 * nobody took was missed; one an agent declined stays declined.
 */
export async function applyTerminate(
  db: SupabaseClient,
  accountId: string,
  event: TerminateEvent
): Promise<CallRow | null> {
  const call = await findCall(db, accountId, event.waCallId);
  if (!call) return null;

  const answered = Boolean(call.answered_at) || event.durationSeconds !== null;
  const endedAt = event.endTime
    ? new Date(event.endTime * 1000).toISOString()
    : new Date().toISOString();
  const timing = {
    ended_at: call.ended_at ?? endedAt,
    duration_seconds: event.durationSeconds ?? call.duration_seconds,
    error: event.error ?? call.error,
  };

  if (isTerminal(call.status)) {
    // Already settled by an agent's hang-up or decline: only fill in
    // Meta's timing, never change how it ended.
    if (call.status === 'ended' || call.status === 'declined') {
      return transitionCall(db, call.id, [call.status], timing);
    }
    return call;
  }

  let status: CallStatus;
  if (answered) status = 'ended';
  else if (call.status === 'connecting') status = 'failed';
  else if (call.direction === 'inbound') status = 'missed';
  else status = event.status === 'FAILED' ? 'failed' : 'unanswered';

  const updated = await transitionCall(db, call.id, [call.status], {
    ...timing,
    status,
    answered_at:
      call.answered_at ??
      (event.startTime ? new Date(event.startTime * 1000).toISOString() : null),
  });
  if (updated?.status === 'missed') await markMissed(db, updated);
  return updated;
}

/**
 * Records a call an agent is placing, before Meta knows about it, so a
 * webhook that beats Meta's own reply still finds the row. The real
 * call id replaces the placeholder in confirmOutboundCall.
 */
export async function recordOutboundCall(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    contactId: string | null;
    userId: string;
    offerSdp: string;
  }
): Promise<CallRow> {
  const { data, error } = await db
    .from('calls')
    .insert({
      account_id: args.accountId,
      conversation_id: args.conversationId,
      contact_id: args.contactId,
      wa_call_id: `pending:${crypto.randomUUID()}`,
      direction: 'outbound',
      status: 'ringing',
      offer_sdp: args.offerSdp,
      handled_by: args.userId,
    })
    .select('*')
    .single();
  if (error) throw new Error(`Could not record the call: ${error.message}`);
  return data as CallRow;
}

/** Stores Meta's id for a call we placed and adds it to the chat. */
export async function confirmOutboundCall(
  db: SupabaseClient,
  call: CallRow,
  waCallId: string
): Promise<CallRow> {
  const { data, error } = await db
    .from('calls')
    .update({ wa_call_id: waCallId, updated_at: new Date().toISOString() })
    .eq('id', call.id)
    .select('*')
    .single();
  if (error) throw new Error(`Could not save the call id: ${error.message}`);
  const confirmed = data as CallRow;
  // Meta may already have ended it (a webhook that won the race).
  return addCallMessage(
    db,
    confirmed,
    new Date().toISOString(),
    confirmed.handled_by
  );
}

/** Settles a call Meta never started, so nobody sees it ringing. */
export async function failOutboundCall(
  db: SupabaseClient,
  call: CallRow,
  error: string
): Promise<void> {
  await db
    .from('calls')
    .update({
      status: 'failed',
      error,
      ended_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', call.id);
}
