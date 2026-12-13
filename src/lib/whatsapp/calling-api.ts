/**
 * Meta WhatsApp Cloud API Calling helpers.
 *
 * Signaling only: the audio itself flows over WebRTC between Meta and
 * whoever holds the call (a browser tab or the mobile app). Every
 * function takes one named-options object, like ./meta-api.
 */

import { META_API_BASE, throwMetaError } from './meta-api';

const TIMEOUT_MS = 15_000;

interface PhoneArgs {
  phoneNumberId: string;
  accessToken: string;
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
  });
  if (!response.ok) await throwMetaError(response, fallback);
  return response.json();
}

// ============================================================
// Settings
// ============================================================

export type CallingToggle = 'ENABLED' | 'DISABLED';

export interface CallingRestriction {
  type: string;
  reason?: string;
  expiration?: number;
}

export interface CallingSettings {
  status: CallingToggle;
  callbackPermissionStatus: CallingToggle;
  /** SIP routes calls away from the calling endpoints and webhooks. */
  sipEnabled: boolean;
  restrictions: CallingRestriction[];
}

interface MetaCallingSettings {
  calling?: {
    status?: string;
    callback_permission_status?: string;
    sip?: { status?: string };
    restrictions?: { restrictions_list?: CallingRestriction[] };
  };
}

function toggle(value: string | undefined): CallingToggle {
  return value === 'ENABLED' ? 'ENABLED' : 'DISABLED';
}

export async function getCallingSettings(
  args: PhoneArgs
): Promise<CallingSettings> {
  const data = (await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/settings`,
    args.accessToken,
    'Could not load the WhatsApp call settings.'
  )) as MetaCallingSettings;
  const calling = data.calling ?? {};
  return {
    status: toggle(calling.status),
    callbackPermissionStatus: toggle(calling.callback_permission_status),
    sipEnabled: calling.sip?.status === 'ENABLED',
    restrictions: calling.restrictions?.restrictions_list ?? [],
  };
}

export async function updateCallingSettings(
  args: PhoneArgs & {
    status?: CallingToggle;
    callbackPermissionStatus?: CallingToggle;
  }
): Promise<void> {
  const calling: Record<string, string> = {};
  if (args.status) calling.status = args.status;
  if (args.callbackPermissionStatus) {
    calling.callback_permission_status = args.callbackPermissionStatus;
  }
  await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/settings`,
    args.accessToken,
    'Could not save the WhatsApp call settings.',
    { method: 'POST', body: { calling } }
  );
}

// ============================================================
// Call actions
// ============================================================

export type CallAction = 'pre_accept' | 'accept' | 'reject' | 'terminate';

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
  };
  if (args.action === 'pre_accept' || args.action === 'accept') {
    if (!args.sdp) throw new Error(`${args.action} needs an SDP answer`);
    body.session = { sdp_type: 'answer', sdp: args.sdp };
  }
  await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/calls`,
    args.accessToken,
    'WhatsApp did not accept the call action.',
    { method: 'POST', body }
  );
}

// ============================================================
// Calling customers
// ============================================================

/** Meta wants the customer's number as digits only. */
function digits(phone: string): string {
  return phone.replace(/\D/g, '');
}

/**
 * Rings a customer. Needs their permission (see getCallPermission);
 * Meta answers with the call's id at once and sends our SDP answer and
 * the ringing, accepted or rejected states as webhooks.
 */
export async function startCall(
  args: PhoneArgs & { to: string; sdp: string }
): Promise<{ callId: string }> {
  const data = (await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/calls`,
    args.accessToken,
    'WhatsApp did not start the call.',
    {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        to: digits(args.to),
        action: 'connect',
        session: { sdp_type: 'offer', sdp: args.sdp },
      },
    }
  )) as { calls?: Array<{ id?: string }> };
  const callId = data.calls?.[0]?.id;
  if (!callId) throw new Error('WhatsApp did not return a call id.');
  return { callId };
}

export type CallPermissionStatus = 'none' | 'temporary' | 'permanent';

export interface CallPermission {
  status: CallPermissionStatus;
  /** Unix seconds; set for temporary permission. */
  expiresAt: number | null;
  canCall: boolean;
  canRequest: boolean;
}

interface MetaCallPermissions {
  permission?: { status?: string; expiration_time?: number };
  actions?: Array<{ action_name?: string; can_perform_action?: boolean }>;
}

/** Whether a customer lets this number call them, and what Meta allows now. */
export async function getCallPermission(
  args: PhoneArgs & { userWaId: string }
): Promise<CallPermission> {
  const url = new URL(
    `${META_API_BASE}/${args.phoneNumberId}/call_permissions`
  );
  url.searchParams.set('user_wa_id', digits(args.userWaId));
  const data = (await metaRequest(
    url.toString(),
    args.accessToken,
    'Could not check whether this customer accepts calls.'
  )) as MetaCallPermissions;
  const raw = data.permission?.status;
  const status: CallPermissionStatus =
    raw === 'temporary' || raw === 'permanent' ? raw : 'none';
  const can = (name: string) =>
    data.actions?.find((a) => a.action_name === name)?.can_perform_action ===
    true;
  return {
    status,
    expiresAt: data.permission?.expiration_time ?? null,
    canCall: status !== 'none' && can('start_call'),
    canRequest: can('send_call_permission_request'),
  };
}

/**
 * Asks a customer in WhatsApp to let this number call them. This free
 * form only works while the 24-hour window is open; outside it the
 * request has to go in an approved template.
 */
export async function sendCallPermissionRequest(
  args: PhoneArgs & { to: string; bodyText: string }
): Promise<{ messageId: string }> {
  const data = (await metaRequest(
    `${META_API_BASE}/${args.phoneNumberId}/messages`,
    args.accessToken,
    'WhatsApp did not send the call request.',
    {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits(args.to),
        type: 'interactive',
        interactive: {
          type: 'call_permission_request',
          action: { name: 'call_permission_request' },
          body: { text: args.bodyText },
        },
      },
    }
  )) as { messages?: Array<{ id?: string }> };
  const messageId = data.messages?.[0]?.id;
  if (!messageId) throw new Error('WhatsApp did not return a message id.');
  return { messageId };
}
