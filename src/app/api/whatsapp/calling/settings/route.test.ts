import { beforeEach, expect, it, vi } from 'vitest';

import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { getMessagingLimit } from '@/lib/whatsapp/meta-api';
import {
  getCallingSettings,
  updateCallingSettings,
} from '@/lib/whatsapp/calling-api';
import { GET, PATCH } from './route';

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: vi.fn(),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));
vi.mock('@/lib/whatsapp/meta-api', () => ({ getMessagingLimit: vi.fn() }));
vi.mock('@/lib/whatsapp/calling-api', () => ({
  getCallingSettings: vi.fn(),
  updateCallingSettings: vi.fn(),
}));

let config: Record<string, string> | null;

const settings = {
  status: 'ENABLED',
  callbackPermissionStatus: 'DISABLED',
  sipEnabled: false,
  restrictions: [],
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitForTests();
  config = {
    phone_number_id: 'phone-1',
    access_token: 'enc',
    connection_type: 'manual',
  };
  vi.mocked(getMessagingLimit).mockResolvedValue({ tier: 'TIER_10K' });
  vi.mocked(getCallingSettings).mockResolvedValue({
    ...settings,
    restrictions: [],
  });
  vi.mocked(updateCallingSettings).mockResolvedValue();
  const context = {
    accountId: 'account-1',
    userId: 'user-1',
    supabase: {
      from() {
        const query = {
          select: () => query,
          eq: (column: string, value: string) => {
            expect([column, value]).toEqual(['account_id', 'account-1']);
            return query;
          },
          maybeSingle: async () => ({ data: config, error: null }),
        };
        return query;
      },
    },
  } as unknown as Awaited<ReturnType<typeof getCurrentAccount>>;
  vi.mocked(getCurrentAccount).mockResolvedValue(context);
  vi.mocked(requireRole).mockResolvedValue(context);
});

function patch(body: unknown) {
  return PATCH(
    new Request('http://localhost/api/whatsapp/calling/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

it('reports the requirements and the saved settings', async () => {
  const response = await GET();
  expect(await response.json()).toEqual({
    connected: true,
    coexistence: false,
    messagingLimit: 'ok',
    settings,
    loadError: null,
  });
});

it('flags a coexistence number and a low messaging limit', async () => {
  config = { ...config!, connection_type: 'coexistence' };
  vi.mocked(getMessagingLimit).mockResolvedValue({ tier: 'TIER_1K' });
  const body = await (await GET()).json();
  expect(body.coexistence).toBe(true);
  expect(body.messagingLimit).toBe('low');
});

it("shows Meta's error when the settings cannot be read", async () => {
  vi.mocked(getCallingSettings).mockRejectedValue(
    new Error('(#100) Not allowed')
  );
  const body = await (await GET()).json();
  expect(body.settings).toBeNull();
  expect(body.loadError).toBe('(#100) Not allowed');
});

it('says when no number is connected', async () => {
  config = null;
  const body = await (await GET()).json();
  expect(body.connected).toBe(false);
  expect(getCallingSettings).not.toHaveBeenCalled();
});

it('saves only the switch that changed, as an admin', async () => {
  const response = await patch({ enabled: false });
  expect(response.status).toBe(200);
  expect(requireRole).toHaveBeenCalledWith('admin');
  expect(updateCallingSettings).toHaveBeenCalledWith({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
    status: 'DISABLED',
    callbackPermissionStatus: undefined,
  });
});

it.each([{}, { enabled: 'yes' }, { callbackRequests: 1 }])(
  'rejects %j',
  async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(updateCallingSettings).not.toHaveBeenCalled();
  }
);

it("passes Meta's refusal back", async () => {
  vi.mocked(updateCallingSettings).mockRejectedValue(
    new Error('Messaging limit too low')
  );
  const response = await patch({ enabled: true });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: 'Messaging limit too low' });
});
