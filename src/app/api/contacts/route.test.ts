import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), insertContact: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}));
vi.mock('@/lib/api/v1/contacts', () => ({ insertContact: mocks.insertContact }));

import { POST } from './route';

const context = { supabase: { name: 'scoped-client' }, accountId: 'account-1', userId: 'user-1' };

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue(context);
  mocks.insertContact.mockReset().mockResolvedValue({ data: { id: 'c-1' }, error: null });
});

describe('POST /api/contacts', () => {
  it('saves through the shared insert as the signed-in agent', async () => {
    const res = await post({ phone: '+6281234567890', name: 'Jane', email: '', company: 'Acme' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'c-1' });
    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
    expect(mocks.insertContact).toHaveBeenCalledWith(context.supabase, 'account-1', 'user-1', {
      phone: '+6281234567890',
      name: 'Jane',
      email: '',
      company: 'Acme',
    });
  });

  it('answers 409 with the duplicate code when the phone is already saved', async () => {
    mocks.insertContact.mockResolvedValue({ data: null, error: { code: '23505' } });
    const res = await post({ phone: '+6281234567890' });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('23505');
  });

  it('refuses an invalid phone before saving anything', async () => {
    const res = await post({ phone: 'abc' });

    expect(res.status).toBe(400);
    expect(mocks.insertContact).not.toHaveBeenCalled();
  });
});
