import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { decrypt } from '@/lib/whatsapp/encryption';
import { internationalPhone } from '@/lib/whatsapp/international-phone';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { META_API_BASE, verifyPhoneNumber } from '@/lib/whatsapp/meta-api';

/** Name statuses under which customers see the display name, not the number. */
const NAME_SHOWN = new Set(['APPROVED', 'AVAILABLE_WITHOUT_REVIEW']);

interface PhoneDetails {
  display_phone_number?: string;
  verified_name?: string;
  name_status?: string;
}

/**
 * The number's display name and its review status. `name_status` is
 * asked for on its own request, so a Graph version or token that refuses
 * it still gets the name and number from verifyPhoneNumber.
 */
async function phoneDetails(
  phoneNumberId: string,
  accessToken: string
): Promise<PhoneDetails> {
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}?fields=display_phone_number,verified_name,name_status`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    }
  ).catch(() => null);
  if (response?.ok) {
    const info: PhoneDetails = await response.json();
    return {
      ...info,
      display_phone_number: info.display_phone_number
        ? internationalPhone(`+${normalizePhone(info.display_phone_number)}`)
        : undefined,
    };
  }
  return verifyPhoneNumber({ phoneNumberId, accessToken });
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const { data: config } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .maybeSingle();
    if (!config) return NextResponse.json({ name: null, avatarUrl: null });
    const accessToken = decrypt(config.access_token);
    const [phone, response] = await Promise.all([
      phoneDetails(config.phone_number_id, accessToken),
      fetch(
        `${META_API_BASE}/${config.phone_number_id}/whatsapp_business_profile?fields=profile_picture_url`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
          signal: AbortSignal.timeout(10_000),
        }
      ).catch(() => null),
    ]);
    const profile = response?.ok ? await response.json() : null;
    const nameStatus = phone.name_status ?? null;
    return NextResponse.json({
      name: phone.verified_name || phone.display_phone_number || null,
      avatarUrl: profile?.data?.[0]?.profile_picture_url ?? null,
      displayName: phone.verified_name || null,
      phone: phone.display_phone_number || null,
      // Null when Meta didn't say; the preview then shows the name.
      nameStatus,
      nameShown: nameStatus === null ? null : NAME_SHOWN.has(nameStatus),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
