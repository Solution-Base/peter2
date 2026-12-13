import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/log'
import { applyTerminate, recordInboundCall } from './store'

const log = createLogger('calls-webhook')

/** `value` of a change on Meta's `calls` webhook field. */
export interface CallsWebhookValue {
  metadata?: { phone_number_id?: string }
  contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>
  calls?: Array<{
    id: string
    from?: string
    to?: string
    event: string
    direction?: string
    timestamp?: string
    session?: { sdp_type?: string; sdp?: string }
    status?: string
    start_time?: string
    end_time?: string
    duration?: number
    errors?: unknown
  }>
  statuses?: Array<{
    id: string
    type?: string
    status: string
    timestamp?: string
    recipient_id?: string
  }>
}

export interface CallsWebhookDeps {
  db: SupabaseClient
  resolveAccount: (phoneNumberId: string) => Promise<{ accountId: string; ownerUserId: string } | null>
  /** Finds or creates the contact and chat for a caller, as an inbound message would. */
  resolveChat: (args: {
    accountId: string
    ownerUserId: string
    phone: string
    name: string
  }) => Promise<{ contactId: string; conversationId: string } | null>
}

function toNumber(value: string | number | undefined): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function errorText(errors: unknown): string | null {
  const first = Array.isArray(errors) ? errors[0] : errors
  if (!first || typeof first !== 'object') return null
  const e = first as { code?: number; message?: string; error_data?: { details?: string } }
  const text = e.error_data?.details || e.message
  if (!text) return null
  return typeof e.code === 'number' ? `(#${e.code}) ${text}` : text
}

function timestampIso(seconds: string | undefined): string {
  const n = toNumber(seconds)
  return n ? new Date(n * 1000).toISOString() : new Date().toISOString()
}

export async function handleCallsWebhook(value: CallsWebhookValue, deps: CallsWebhookDeps): Promise<void> {
  const phoneNumberId = value.metadata?.phone_number_id
  if (!phoneNumberId) return
  const account = await deps.resolveAccount(phoneNumberId)
  if (!account) return

  for (const call of value.calls ?? []) {
    try {
      if (call.event === 'connect' && call.direction !== 'BUSINESS_INITIATED') {
        await handleIncoming(call, value, account, deps)
      } else if (call.event === 'terminate') {
        await applyTerminate(deps.db, account.accountId, {
          waCallId: call.id,
          status: call.status ?? '',
          durationSeconds: toNumber(call.duration),
          startTime: toNumber(call.start_time),
          endTime: toNumber(call.end_time),
          error: errorText(call.errors),
        })
      }
    } catch (error) {
      log.error('call event failed', {
        event: call.event,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

async function handleIncoming(
  call: NonNullable<CallsWebhookValue['calls']>[number],
  value: CallsWebhookValue,
  account: { accountId: string; ownerUserId: string },
  deps: CallsWebhookDeps
) {
  const sdp = call.session?.sdp
  if (!sdp || call.session?.sdp_type !== 'offer') {
    log.warn('incoming call without an SDP offer', { call: call.id })
    return
  }
  if (!call.from) {
    // Callers who use a WhatsApp username may come with only a
    // business-scoped id. Contacts are keyed by phone number, so there
    // is no chat to ring for yet; the caller sees it go unanswered.
    log.warn('incoming call without a phone number', { call: call.id })
    return
  }
  const contact = value.contacts?.find((c) => c.wa_id === call.from) ?? value.contacts?.[0]
  const chat = await deps.resolveChat({
    accountId: account.accountId,
    ownerUserId: account.ownerUserId,
    phone: call.from,
    name: contact?.profile?.name ?? '',
  })
  if (!chat) return
  const recorded = await recordInboundCall(deps.db, {
    accountId: account.accountId,
    conversationId: chat.conversationId,
    contactId: chat.contactId,
    waCallId: call.id,
    offerSdp: sdp,
    at: timestampIso(call.timestamp),
  })
  log.info(recorded ? 'incoming call ringing' : 'incoming call already recorded', { call: call.id })
}
