import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('./config', () => ({ IS_MOBILE_APP: true }));

import {
  forgetThisPhone,
  phoneCanRing,
  registerThisPhone,
  storedPushToken,
} from './call-push';

const fetchMock = vi.fn();
const store = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};
const window: { Capacitor?: unknown } = {};

beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('window', window);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ registered: true, ringCalls: true }), {
      status: 200,
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  window.Capacitor = {
    getPlatform: () => 'android',
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.Capacitor;
});

function sentBody(call = 0) {
  return JSON.parse(fetchMock.mock.calls[call][1].body as string);
}

it('rings Android phones in the app only', () => {
  expect(phoneCanRing()).toBe(true);
  window.Capacitor = { getPlatform: () => 'ios' };
  expect(phoneCanRing()).toBe(false);
  window.Capacitor = { getPlatform: () => 'web' };
  expect(phoneCanRing()).toBe(false);
});

it('registers the phone and remembers its token', async () => {
  expect(await registerThisPhone('token-one')).toEqual({
    registered: true,
    ringCalls: true,
  });
  expect(sentBody()).toEqual({ token: 'token-one', platform: 'android' });
  expect(storedPushToken()).toBe('token-one');
});

it('replaces an old token and passes the switch on', async () => {
  localStorage.setItem('peter2.pushToken', 'token-one');
  await registerThisPhone('token-two', false);
  expect(sentBody()).toEqual({
    token: 'token-two',
    platform: 'android',
    ringCalls: false,
    previousToken: 'token-one',
  });
});

it('keeps the old token when the server refuses', async () => {
  localStorage.setItem('peter2.pushToken', 'token-one');
  fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
  expect(await registerThisPhone('token-two')).toBeNull();
  expect(storedPushToken()).toBe('token-one');
});

it('forgets the phone on sign-out', async () => {
  localStorage.setItem('peter2.pushToken', 'token-one');
  await forgetThisPhone();
  expect(fetchMock.mock.calls[0][0]).toBe('/api/devices?token=token-one');
  expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
  expect(storedPushToken()).toBeNull();
});
