/**
 * Rings the mobile app on everyone's phone who can answer a call, and
 * stops it again once the call is answered, declined or over.
 *
 * Android phones get a Firebase data message, skipped when Firebase
 * isn't configured, so the website alone still works. Phones whose
 * token is no longer valid are forgotten.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';

import { createLogger } from '@/lib/log';
import { sendFcmData, type PushResult } from '@/lib/push/fcm';

import type { CallRow } from './store';

const log = createLogger('calls-ring');

/** Roles that answer calls: everyone but viewers. */
const ANSWERING_ROLES = ['owner', 'admin', 'agent', 'replier'];

/** Meta stops ringing after about a minute; so does the phone. */
export const RING_SECONDS = 60;

interface Device {
  id: string;
  token: string;
}

async function ringingDevices(
  db: SupabaseClient,
  accountId: string
): Promise<Device[]> {
  const { data: members, error: membersError } = await db
    .from('profiles')
    .select('user_id')
    .eq('account_id', accountId)
    .in('account_role', ANSWERING_ROLES);
  if (membersError)
    throw new Error(
      `Could not load who answers calls: ${membersError.message}`
    );
  const userIds = (members ?? []).map((m) => m.user_id as string);
  if (userIds.length === 0) return [];
  const { data, error } = await db
    .from('push_devices')
    .select('id, token')
    .eq('kind', 'fcm')
    .eq('account_id', accountId)
    .eq('ring_calls', true)
    .in('user_id', userIds);
  if (error) throw new Error(`Could not load phones: ${error.message}`);
  return (data ?? []) as Device[];
}

async function fanOut(
  db: SupabaseClient,
  devices: Device[],
  payload: Record<string, string>,
  ttlSeconds: number
): Promise<PushResult[]> {
  const results = await Promise.all(
    devices.map((device) => sendFcmData(device.token, payload, ttlSeconds))
  );
  const gone = devices
    .filter((_, i) => results[i] === 'unregistered')
    .map((d) => d.id);
  if (gone.length > 0) await db.from('push_devices').delete().in('id', gone);
  return results;
}

/** Wakes every answering member's phone with the incoming call. */
export async function ringPhones(
  db: SupabaseClient,
  call: CallRow,
  caller: { name: string; phone: string }
): Promise<void> {
  const devices = await ringingDevices(db, call.account_id);
  if (devices.length === 0) return;
  const results = await fanOut(
    db,
    devices,
    {
      type: 'call.incoming',
      call_id: call.id,
      account_id: call.account_id,
      conversation_id: call.conversation_id ?? '',
      caller_name: caller.name,
      caller_phone: caller.phone,
      expires_at: String(
        new Date(call.created_at).getTime() + RING_SECONDS * 1000
      ),
    },
    RING_SECONDS
  );
  log.info('rang phones', {
    call: call.id,
    sent: results.filter((r) => r === 'sent').length,
    devices: devices.length,
  });
}

/**
 * Tells every phone that rang to stop: someone answered (`handled_by`
 * says who, so their own phone keeps the call), it was declined, or it
 * ended.
 */
export async function stopRinging(
  db: SupabaseClient,
  call: CallRow
): Promise<void> {
  const devices = await ringingDevices(db, call.account_id);
  if (devices.length === 0) return;
  await fanOut(
    db,
    devices,
    {
      type: 'call.ended',
      call_id: call.id,
      status: call.status,
      handled_by: call.handled_by ?? '',
    },
    RING_SECONDS
  );
}

/**
 * Runs push work after the response is sent where Next allows it (a
 * route or the webhook), so answering a call never waits on Firebase
 * or Apple; elsewhere, such as in tests, it runs right away.
 */
export function inBackground(task: () => Promise<void>): void {
  const run = () =>
    task().catch((error: unknown) =>
      log.error('push work failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    );
  try {
    after(run);
  } catch {
    void run();
  }
}
