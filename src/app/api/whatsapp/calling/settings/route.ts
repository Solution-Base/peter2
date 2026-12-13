import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
  type AccountContext,
} from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getMessagingLimit } from '@/lib/whatsapp/meta-api';
import {
  getCallingSettings,
  updateCallingSettings,
  type CallingToggle,
} from '@/lib/whatsapp/calling-api';
import {
  callingLimitState,
  type CallingSettingsResponse,
} from '@/lib/whatsapp/calling';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

async function loadConfig({ supabase, accountId }: AccountContext) {
  const { data, error } = await supabase
    .from('whatsapp_config')
    .select('phone_number_id, access_token, connection_type')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return {
    phoneNumberId: data.phone_number_id as string,
    accessToken: decrypt(data.access_token),
    coexistence: data.connection_type === 'coexistence',
  };
}

async function readState(
  ctx: AccountContext
): Promise<CallingSettingsResponse> {
  const config = await loadConfig(ctx);
  if (!config) {
    return {
      connected: false,
      coexistence: false,
      messagingLimit: 'unknown',
      settings: null,
      loadError: null,
    };
  }
  const [limit, settings] = await Promise.all([
    getMessagingLimit(config),
    getCallingSettings(config).then(
      (value) => ({ value, error: null }),
      (error: unknown) => ({
        value: null,
        error: error instanceof Error ? error.message : String(error),
      })
    ),
  ]);
  return {
    connected: true,
    coexistence: config.coexistence,
    messagingLimit: callingLimitState(limit?.tier),
    settings: settings.value,
    loadError: settings.error,
  };
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const rate = checkRateLimit(
      `calling-settings:read:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!rate.success) return rateLimitResponse(rate);
    return NextResponse.json(await readState(ctx), { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

function asToggle(value: unknown): CallingToggle | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? (value ? 'ENABLED' : 'DISABLED') : null;
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const rate = checkRateLimit(
      `calling-settings:write:${ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!rate.success) return rateLimitResponse(rate);

    const body: { enabled?: unknown; callbackRequests?: unknown } | null =
      await request.json().catch(() => null);
    const status = asToggle(body?.enabled);
    const callbackPermissionStatus = asToggle(body?.callbackRequests);
    if (
      status === null ||
      callbackPermissionStatus === null ||
      (!status && !callbackPermissionStatus)
    ) {
      return NextResponse.json(
        { error: 'Invalid call settings' },
        { status: 400 }
      );
    }

    const config = await loadConfig(ctx);
    if (!config) {
      return NextResponse.json(
        { error: 'Connect WhatsApp first.' },
        { status: 409 }
      );
    }
    try {
      await updateCallingSettings({
        phoneNumberId: config.phoneNumberId,
        accessToken: config.accessToken,
        status,
        callbackPermissionStatus,
      });
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : 'Could not save the call settings.',
        },
        { status: 502 }
      );
    }
    return NextResponse.json(await readState(ctx), { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
