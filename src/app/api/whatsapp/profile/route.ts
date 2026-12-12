import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { decrypt } from '@/lib/whatsapp/encryption';
import { profileChanges } from '@/lib/whatsapp/business-profile';
import {
  uploadResumableMedia,
  META_API_BASE,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';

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
      verifyPhoneNumber({ phoneNumberId: config.phone_number_id, accessToken }),
      fetch(
        `${META_API_BASE}/${config.phone_number_id}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
          signal: AbortSignal.timeout(10_000),
        }
      ).catch(() => null),
    ]);
    const profile = response?.ok ? await response.json() : null;
    return NextResponse.json({
      name: phone.verified_name || phone.display_phone_number || null,
      business: profile?.data?.[0] ?? null,
      avatarUrl: profile?.data?.[0]?.profile_picture_url ?? null,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const invalid = () =>
      NextResponse.json({ error: 'Invalid profile' }, { status: 400 });
    if (Number(request.headers.get('content-length')) > 6 * 1024 * 1024)
      return invalid();
    const form = await request.formData();
    const changes = profileChanges(form);
    if (!changes || form.get('accountId') !== accountId) return invalid();
    const { data: config } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, access_token, app_id')
      .eq('account_id', accountId)
      .single();
    if (!config) return invalid();
    const accessToken = decrypt(config.access_token);
    const photo = form.get('photo');
    if (photo instanceof File && photo.size) {
      const appId = config.app_id || process.env.META_APP_ID;
      if (!appId || photo.size > 5 * 1024 * 1024 || photo.type !== 'image/jpeg')
        return invalid();
      const bytes = new Uint8Array(await photo.arrayBuffer());
      if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)
        return invalid();
      changes.profile_picture_handle = (
        await uploadResumableMedia({
          accessToken,
          appId,
          fileName: 'profile.jpg',
          mimeType: 'image/jpeg',
          bytes,
        })
      ).handle;
    }
    if (!Object.keys(changes).length) return invalid();
    const response = await fetch(
      `${META_API_BASE}/${config.phone_number_id}/whatsapp_business_profile`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...changes, messaging_product: 'whatsapp' }),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!response.ok || !(await response.json()).success)
      return NextResponse.json(
        { error: 'Profile update failed' },
        { status: 502 }
      );
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
