// Server-only: reads the WhatsApp credentials to ask Meta for the number's
// throughput tier, which caps any broadcast speed.
import type { AccountContext } from '@/lib/auth/account';
import { getBroadcastSpeedLimit } from '@/lib/whatsapp/broadcast-limits';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPhoneNumberThroughput } from '@/lib/whatsapp/meta-api';

export async function loadSpeedLimit({ supabase, accountId }: Pick<AccountContext, 'supabase' | 'accountId'>) {
  const { data: config, error } = await supabase.from('whatsapp_config')
    .select('phone_number_id, access_token, connection_type')
    .eq('account_id', accountId).maybeSingle();
  if (error) throw error;
  if (!config?.connection_type) return getBroadcastSpeedLimit(null);
  if (config.connection_type === 'coexistence') return getBroadcastSpeedLimit(null, true);

  let accessToken: string;
  try {
    accessToken = decrypt(config.access_token);
  } catch {
    return getBroadcastSpeedLimit(null);
  }
  const throughput = await getPhoneNumberThroughput({
    phoneNumberId: config.phone_number_id,
    accessToken,
  });
  return getBroadcastSpeedLimit(throughput?.level);
}

/** A whole number of messages per second the API accepts, before the WhatsApp cap. */
export function isValidSendMps(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}
