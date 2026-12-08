import { beforeEach, expect, it, vi } from 'vitest';

import { ForbiddenError, getCurrentAccount, requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { getPhoneNumberThroughput } from '@/lib/whatsapp/meta-api';
import { GET, PATCH } from './route';

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: vi.fn(),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'decrypted-token' }));
vi.mock('@/lib/whatsapp/meta-api', () => ({ getPhoneNumberThroughput: vi.fn() }));

const manualConfig = {
  phone_number_id: 'phone-1',
  access_token: 'encrypted-token',
  connection_type: 'manual',
};

let config: typeof manualConfig | null;
let saved: number | null;
const updates: (number | null)[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitForTests();
  config = manualConfig;
  saved = 35;
  updates.length = 0;
  vi.mocked(getPhoneNumberThroughput).mockResolvedValue({ level: 'STANDARD' });
  const context = {
    accountId: 'account-1',
    userId: 'user-1',
    supabase: {
      from(table: string) {
        const query = {
          select: () => query,
          eq(column: string, value: string) {
            expect(column).toBe(table === 'whatsapp_config' ? 'account_id' : 'id');
            expect(value).toBe('account-1');
            return query;
          },
          maybeSingle: async () => ({ data: config, error: null }),
          single: async () => ({ data: { broadcast_send_mps: saved }, error: null }),
          update({ broadcast_send_mps }: { broadcast_send_mps: number | null }) {
            updates.push(broadcast_send_mps);
            saved = broadcast_send_mps;
            return query;
          },
        };
        return query;
      },
    },
  } as unknown as Awaited<ReturnType<typeof getCurrentAccount>>;
  vi.mocked(getCurrentAccount).mockResolvedValue(context);
  vi.mocked(requireRole).mockResolvedValue(context);
});

function request(sendMps: unknown) {
  return new Request('http://localhost/api/broadcasts/speed', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sendMps, accountId: 'other-account' }),
  });
}

it.each([
  ['STANDARD', 80, 'meta'],
  ['HIGH', 1_000, 'meta'],
  [null, 20, 'default'],
  ['UNKNOWN', 20, 'default'],
] as const)('returns the saved speed and the limit for %s', async (level, maxMps, source) => {
  vi.mocked(getPhoneNumberThroughput).mockResolvedValue(level ? { level } : null);

  const response = await GET();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sendMps: 35, maxMps, source });
});

it('uses the fixed coexistence limit without requesting a tier', async () => {
  config = { ...manualConfig, connection_type: 'coexistence' };
  const response = await GET();

  expect(await response.json()).toEqual({ sendMps: 35, maxMps: 20, source: 'meta' });
  expect(getPhoneNumberThroughput).not.toHaveBeenCalled();
});

it('uses the fallback when WhatsApp is disconnected', async () => {
  config = null;
  const response = await GET();

  expect(await response.json()).toEqual({ sendMps: 35, maxMps: 20, source: 'default' });
});

it('rejects a setting above the current limit without writing it', async () => {
  const response = await PATCH(request(81));

  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ maxMps: 80, source: 'meta' });
  expect(updates).toEqual([]);
});

it('saves a valid speed for the authenticated account', async () => {
  const custom = await PATCH(request(80));
  expect(custom.status).toBe(200);
  expect(await custom.json()).toEqual({ sendMps: 80, maxMps: 80, source: 'meta' });

  expect(updates).toEqual([80]);
});

it('returns the default for a legacy account without a saved speed', async () => {
  saved = null;

  expect(await (await GET()).json()).toEqual({ sendMps: 2, maxMps: 80, source: 'meta' });
});

it.each([null, undefined, '', '20', 1.5, 0, 1_001])('rejects invalid input %s before calling Meta', async (input) => {
  expect((await PATCH(request(input))).status).toBe(400);
  expect(getPhoneNumberThroughput).not.toHaveBeenCalled();
  expect(updates).toEqual([]);
});

it('requires an admin to save', async () => {
  vi.mocked(requireRole).mockRejectedValueOnce(new ForbiddenError());

  expect((await PATCH(request(20))).status).toBe(403);
  expect(requireRole).toHaveBeenCalledWith('admin');
  expect(updates).toEqual([]);
});
