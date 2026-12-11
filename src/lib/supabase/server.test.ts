import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authorization: null as string | null,
  supabaseJs: vi.fn(),
  ssr: vi.fn(),
  getUser: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () =>
    new Headers(h.authorization ? { authorization: h.authorization } : {}),
  cookies: async () => ({ getAll: () => [], set: () => {} }),
}));
vi.mock('@supabase/ssr', () => ({
  createServerClient: (...args: unknown[]) => {
    h.ssr(...args);
    return { kind: 'cookie' };
  },
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => {
    h.supabaseJs(...args);
    return { kind: 'bearer', auth: { getUser: h.getUser } };
  },
}));

const { createClient } = await import('./server');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl';

beforeEach(() => {
  h.authorization = null;
  h.supabaseJs.mockClear();
  h.ssr.mockClear();
  h.getUser.mockReset();
  h.getUser.mockResolvedValue({
    data: { user: { id: 'user-1' } },
    error: null,
  });
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
});

describe('server createClient', () => {
  it('uses the cookie session when no token is sent', async () => {
    const client = await createClient();
    expect(client).toMatchObject({ kind: 'cookie' });
    expect(h.supabaseJs).not.toHaveBeenCalled();
  });

  it('acts as the token’s user when the app sends one', async () => {
    h.authorization = `Bearer ${JWT}`;
    const client = await createClient();
    expect(client).toMatchObject({ kind: 'bearer' });
    expect(h.ssr).not.toHaveBeenCalled();
    const [, , options] = h.supabaseJs.mock.calls[0];
    expect(options.global.headers.Authorization).toBe(`Bearer ${JWT}`);
    expect(options.auth.persistSession).toBe(false);
  });

  it('has getUser check the token with Supabase', async () => {
    h.authorization = `Bearer ${JWT}`;
    const client = await createClient();
    await client.auth.getUser();
    expect(h.getUser).toHaveBeenCalledWith(JWT);
  });

  it('keeps using cookies for a public-API key', async () => {
    h.authorization = 'Bearer wacrm_live_abc123';
    const client = await createClient();
    expect(client).toMatchObject({ kind: 'cookie' });
  });
});
