import { describe, expect, it, vi } from 'vitest';
import { apiPathOf, createApiFetch } from './api-fetch';

const ORIGIN = 'capacitor://localhost';
const BASE = 'https://crm.example.com';

function setup(token: string | null = 'jwt-token') {
  const baseFetch = vi.fn(async () => new Response('ok'));
  const fetchFn = createApiFetch({
    baseFetch: baseFetch as unknown as typeof fetch,
    baseUrl: BASE,
    pageOrigin: ORIGIN,
    getAccessToken: async () => token,
  });
  const sent = () => baseFetch.mock.calls[0] as unknown[];
  return { fetchFn, baseFetch, sent };
}

describe('apiPathOf', () => {
  it.each([
    ['/api/inbox/conversations?x=1', '/api/inbox/conversations?x=1'],
    [`${ORIGIN}/api/flows`, '/api/flows'],
  ])('finds the API path in %s', (url, path) => {
    expect(apiPathOf(url, ORIGIN)).toBe(path);
  });

  it.each([
    'https://abc.supabase.co/rest/v1/contacts',
    `${ORIGIN}/inbox/`,
    'blob:capacitor://localhost/123',
    '/inbox',
    'api/flows',
  ])('leaves %s alone', (url) => {
    expect(apiPathOf(url, ORIGIN)).toBeNull();
  });
});

describe('createApiFetch', () => {
  it('sends /api calls to the site with the access token', async () => {
    const { fetchFn, sent } = setup();
    await fetchFn('/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    const request = sent()[0] as Request;
    expect(request.url).toBe(`${BASE}/api/whatsapp/send`);
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer jwt-token');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.text()).toBe('{"a":1}');
  });

  it('keeps the query string', async () => {
    const { fetchFn, sent } = setup();
    await fetchFn('/api/contacts?page=2&q=a%20b');
    expect((sent()[0] as Request).url).toBe(
      `${BASE}/api/contacts?page=2&q=a%20b`
    );
  });

  it('handles a Request and a URL object', async () => {
    const { fetchFn, baseFetch } = setup();
    await fetchFn(
      new Request(`${ORIGIN}/api/flows`, { method: 'PUT', body: 'x' })
    );
    await fetchFn(new URL(`${ORIGIN}/api/flows/1`));
    const [first] = baseFetch.mock.calls[0] as unknown as [Request];
    const [second] = baseFetch.mock.calls[1] as unknown as [Request];
    expect(first.url).toBe(`${BASE}/api/flows`);
    expect(first.method).toBe('PUT');
    expect(await first.text()).toBe('x');
    expect(second.url).toBe(`${BASE}/api/flows/1`);
  });

  it('sends no token when signed out', async () => {
    const { fetchFn, sent } = setup(null);
    await fetchFn('/api/account');
    expect((sent()[0] as Request).headers.has('authorization')).toBe(false);
  });

  it("doesn't replace a header the caller set", async () => {
    const { fetchFn, sent } = setup();
    await fetchFn('/api/v1/contacts', {
      headers: { Authorization: 'Bearer wacrm_live_x' },
    });
    expect((sent()[0] as Request).headers.get('authorization')).toBe(
      'Bearer wacrm_live_x'
    );
  });

  it('passes other requests through unchanged', async () => {
    const { fetchFn, sent } = setup();
    const init = { method: 'GET' };
    await fetchFn('https://abc.supabase.co/auth/v1/user', init);
    expect(sent()).toEqual(['https://abc.supabase.co/auth/v1/user', init]);
  });
});
