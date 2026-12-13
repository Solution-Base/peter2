import { beforeEach, expect, it, vi } from 'vitest';

import { getCurrentAccount } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { createFakeDb, type FakeDb } from '@/lib/calls/fake-db';
import { DELETE, GET, POST } from './route';

let db: FakeDb;

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: vi.fn(),
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => db.client,
}));

const TOKEN = 'fcm-token-aaaaaaaaaaaaaaaaaaaa:bbbb';

function signIn(userId: string) {
  vi.mocked(getCurrentAccount).mockResolvedValue({
    accountId: 'acc-1',
    userId,
    role: 'agent',
    supabase: {},
  } as unknown as Awaited<ReturnType<typeof getCurrentAccount>>);
}

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  db = createFakeDb({ push_devices: [] });
  signIn('user-1');
});

it('registers a phone, which rings by default', async () => {
  const response = await post({ token: TOKEN, platform: 'android' });
  expect(await response.json()).toEqual({ registered: true, ringCalls: true });
  expect(db.tables.push_devices[0]).toMatchObject({
    token: TOKEN,
    kind: 'fcm',
    user_id: 'user-1',
    account_id: 'acc-1',
  });
});

it('turns ringing off for this phone only', async () => {
  db.tables.push_devices.push({
    id: 'd1',
    token: TOKEN,
    user_id: 'user-1',
    ring_calls: true,
  });
  const response = await post({
    token: TOKEN,
    platform: 'android',
    ringCalls: false,
  });
  expect(await response.json()).toEqual({ registered: true, ringCalls: false });
  const read = await GET(
    new Request(`http://localhost/api/devices?token=${TOKEN}`)
  );
  expect(await read.json()).toEqual({ registered: true, ringCalls: false });
});

it('keeps the switch when the token is refreshed', async () => {
  db.tables.push_devices.push({
    id: 'd1',
    token: TOKEN,
    user_id: 'user-1',
    ring_calls: false,
  });
  const fresh = `${TOKEN}-new`;
  const response = await post({
    token: fresh,
    platform: 'android',
    previousToken: TOKEN,
  });
  expect(await response.json()).toEqual({ registered: true, ringCalls: false });
  expect(db.tables.push_devices.map((d) => d.token)).toEqual([fresh]);
});

it('forgets a phone on sign-out, but only its own', async () => {
  db.tables.push_devices.push({
    id: 'd1',
    token: TOKEN,
    user_id: 'user-2',
    ring_calls: true,
  });
  await DELETE(
    new Request(`http://localhost/api/devices?token=${TOKEN}`, {
      method: 'DELETE',
    })
  );
  expect(db.tables.push_devices).toHaveLength(1);
  signIn('user-2');
  await DELETE(
    new Request(`http://localhost/api/devices?token=${TOKEN}`, {
      method: 'DELETE',
    })
  );
  expect(db.tables.push_devices).toHaveLength(0);
});

it('checks the request', async () => {
  expect((await post({ token: 'short', platform: 'android' })).status).toBe(
    400
  );
  expect((await post({ token: TOKEN, platform: 'windows' })).status).toBe(400);
  expect((await post({ token: TOKEN, platform: 'ios' })).status).toBe(400);
  expect(
    (await post({ token: TOKEN, platform: 'android', ringCalls: 'yes' })).status
  ).toBe(400);
});
