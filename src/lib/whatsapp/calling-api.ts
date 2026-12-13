/**
 * Meta WhatsApp Cloud API Calling helpers.
 *
 * Signaling only: the audio itself flows over WebRTC between Meta and
 * whoever holds the call (a browser tab or the mobile app). Every
 * function takes one named-options object, like ./meta-api.
 */

import { META_API_BASE, throwMetaError } from './meta-api'

const TIMEOUT_MS = 15_000

interface PhoneArgs {
  phoneNumberId: string
  accessToken: string
}

async function metaRequest(
  url: string,
  accessToken: string,
  fallback: string,
  init?: { method: 'POST'; body: unknown }
): Promise<unknown> {
  const response = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) await throwMetaError(response, fallback)
  return response.json()
}

// ============================================================
// Settings
// ============================================================

export type CallingToggle = 'ENABLED' | 'DISABLED'

export interface CallingRestriction {
  type: string
  reason?: string
  expiration?: number
}

export interface CallingSettings {
  status: CallingToggle
  callbackPermissionStatus: CallingToggle
  /** SIP routes calls away from the calling endpoints and webhooks. */
  sipEnabled: boolean
  restrictions: CallingRestriction[]
}

interface MetaCallingSettings {
  calling?: {
    status?: string
    callback_permission_status?: string
    sip?: { status?: string }
    restrictions?: { restrictions_list?: CallingRestriction[] }
  }
}

function toggle(value: string | undefined): CallingToggle {
  return value === 'ENABLED' ? 'ENABLED' : 'DISABLED'
}

export async function getCallingSettings(args: PhoneArgs): Promise<CallingSettings> {
  const data = (await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/settings`,
    args.accessToken,
    'Could not load the WhatsApp call settings.'
  )) as MetaCallingSettings
  const calling = data.calling ?? {}
  return {
    status: toggle(calling.status),
    callbackPermissionStatus: toggle(calling.callback_permission_status),
    sipEnabled: calling.sip?.status === 'ENABLED',
    restrictions: calling.restrictions?.restrictions_list ?? [],
  }
}

export async function updateCallingSettings(
  args: PhoneArgs & {
    status?: CallingToggle
    callbackPermissionStatus?: CallingToggle
  }
): Promise<void> {
  const calling: Record<string, string> = {}
  if (args.status) calling.status = args.status
  if (args.callbackPermissionStatus) {
    calling.callback_permission_status = args.callbackPermissionStatus
  }
  await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/settings`,
    args.accessToken,
    'Could not save the WhatsApp call settings.',
    { method: 'POST', body: { calling } }
  )
}

// ============================================================
// Call actions
// ============================================================

export type CallAction = 'pre_accept' | 'accept' | 'reject' | 'terminate'

/**
 * Answers, declines or hangs up a call. `pre_accept` and `accept`
 * carry our SDP answer, which must be the same for both.
 */
export async function sendCallAction(
  args: PhoneArgs & { callId: string; action: CallAction; sdp?: string }
): Promise<void> {
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    call_id: args.callId,
    action: args.action,
  }
  if (args.action === 'pre_accept' || args.action === 'accept') {
    if (!args.sdp) throw new Error(`${args.action} needs an SDP answer`)
    body.session = { sdp_type: 'answer', sdp: args.sdp }
  }
  await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/calls`,
    args.accessToken,
    'WhatsApp did not accept the call action.',
    { method: 'POST', body }
  )
}
