import { beforeEach, expect, it, vi } from 'vitest';

import { ForbiddenError, requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { getPhoneNumberThroughput } from '@/lib/whatsapp/meta-api';
import { PATCH } from './route';

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'decrypted-token' }));
vi.mock('@/lib/whatsapp/meta-api', () => ({ getPhoneNumberThroughput: vi.fn() }));

let broadcast: { id: string; send_mps: number | null } | null;
const filters: [string, unknown][] = [];

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitForTests();
  broadcast = { id: 'b-1', send_mps: null };
  filters.length = 0;
  vi.mocked(getPhoneNumberThroughput).mockResolvedValue({ level: 'STANDARD' });
  vi.mocked(requireRole).mockResolvedValue({
    accountId: 'account-1',
    userId: 'user-1',
    supabase: {
      from(table: string) {
        let values: { send_mps?: number } = {};
        const query = {
          select: () => query,
          update(next: { send_mps: number }) {
            values = next;
            return query;
          },
          eq(column: string, value: unknown) {
            if (table === 'broadcasts') filters.push([column, value]);
            return query;
          },
          maybeSingle: async () => {
            if (table === 'whatsapp_config') {
              return {
                data: { phone_number_id: 'p', access_token: 't', connection_type: 'manual' },
                error: null,
              };
            }
            if (!broadcast) return { data: null, error: null };
            broadcast = { ...broadcast, ...values };
            return { data: broadcast, error: null };
          },
        };
        return query;
      },
    },
  } as unknown as Awaited<ReturnType<typeof requireRole>>);
});

const request = (body: unknown) =>
  new Request('http://localhost/api/broadcasts/b-1/speed', {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
const params = { params: Promise.resolve({ id: 'b-1' }) };

it('lets anyone who can send broadcasts change one broadcast, within its account', async () => {
  const response = await PATCH(request({ sendMps: 10 }), params);

  expect(requireRole).toHaveBeenCalledWith('agent');
  expect(await response.json()).toEqual({ maxMps: 80, source: 'meta', sendMps: 10 });
  expect(filters).toEqual([['id', 'b-1'], ['account_id', 'account-1']]);
});

it('refuses a speed above the WhatsApp limit and changes nothing', async () => {
  const response = await PATCH(request({ sendMps: 81 }), params);

  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ maxMps: 80, source: 'meta' });
  expect(broadcast?.send_mps).toBeNull();
});

it.each([0, 1.5, '10', null])('rejects %s as a speed', async (sendMps) => {
  expect((await PATCH(request({ sendMps }), params)).status).toBe(400);
});

it('404s for a broadcast outside the account', async () => {
  broadcast = null;
  expect((await PATCH(request({ sendMps: 5 }), params)).status).toBe(404);
});

it('refuses viewers', async () => {
  vi.mocked(requireRole).mockRejectedValue(new ForbiddenError('agent'));
  expect((await PATCH(request({ sendMps: 5 }), params)).status).toBe(403);
});
