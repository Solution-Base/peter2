import { beforeEach, describe, expect, it, vi } from 'vitest';

const signInWithPassword = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { signInWithPassword } }),
}));

import { POST } from './route';

function post(body: unknown) {
  return POST(
    new Request('https://crm.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

describe('POST /api/auth/login', () => {
  beforeEach(() => {
    signInWithPassword.mockReset();
    vi.stubEnv('USERNAME_EMAIL_DOMAIN', '@example.org');
  });

  it('signs in with the username turned into an email', async () => {
    signInWithPassword.mockResolvedValue({
      data: { session: { access_token: 'a', refresh_token: 'r' } },
      error: null,
    });
    const res = await post({ username: '  Budi ', password: 'pw' });
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: 'budi@example.org',
      password: 'pw',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      access_token: 'a',
      refresh_token: 'r',
    });
  });

  it('returns Supabase’s message on a wrong password', async () => {
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { message: 'Invalid login credentials' },
    });
    const res = await post({ username: 'budi', password: 'bad' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid login credentials' });
  });

  it.each([
    ['not json', '{'],
    ['no password', { username: 'budi' }],
    ['blank username', { username: '  ', password: 'pw' }],
    ['wrong types', { username: 1, password: 2 }],
  ])('rejects %s', async (_, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(signInWithPassword).not.toHaveBeenCalled();
  });
});
