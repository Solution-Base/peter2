import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';

/** The account's WhatsApp number and token, for calling Meta. */
export async function loadPhoneConfig(
  supabase: SupabaseClient,
  accountId: string
): Promise<{ phoneNumberId: string; accessToken: string } | null> {
  const { data, error } = await supabase
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return {
    phoneNumberId: data.phone_number_id as string,
    accessToken: decrypt(data.access_token),
  };
}
