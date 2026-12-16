import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  importContacts: vi.fn(),
  after: vi.fn(),
  writes: [] as { table: string; op: string; value?: unknown }[],
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn(async () => (key: string, values: { error: string }) => `${key}:${values.error}`),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}));
vi.mock('@/lib/contacts/import-contacts', () => ({ importContacts: mocks.importContacts }));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: vi.fn(() => ({
    from: (table: string) => {
      const query = {
        delete: () => (mocks.writes.push({ table, op: 'delete' }), query),
        insert: (value: unknown) => (mocks.writes.push({ table, op: 'insert', value }), query),
        update: (value: unknown) => (mocks.writes.push({ table, op: 'update', value }), query),
        select: () => query,
        eq: () => query,
        lt: () => query,
        single: () => Promise.resolve({ data: { id: 'job-1' }, error: null }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      };
      return query;
    },
  })),
}));

import { POST } from './route';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue({ accountId: 'acc', userId: 'u', role: 'agent' });
  mocks.importContacts.mockReset();
  mocks.after.mockReset();
  mocks.writes.length = 0;
});

describe('POST /api/contacts/import', () => {
  it('starts the import in the background and saves its report', async () => {
    const result = { report: {}, tagsAssigned: 0, partial: false };
    mocks.importContacts.mockImplementation(async (_db, _params, onProgress) => {
      await onProgress({ stage: 'adding', done: 1, total: 1 });
      return result;
    });
    const res = await post({
      rows: [{ phone: '081234567801', name: 'Ana', tagNames: ['VIP', 3], extra: 'x' }],
      skipped: [{ phone: '0', reason: 'no_phone' }],
    });

    expect(await res.json()).toEqual({ id: 'job-1' });
    expect(mocks.writes[1]).toEqual(
      expect.objectContaining({ op: 'insert', value: expect.objectContaining({ account_id: 'acc', created_by: 'u' }) })
    );
    await mocks.after.mock.calls[0][0]();
    const [, params] = mocks.importContacts.mock.calls[0];
    expect(params).toEqual(
      expect.objectContaining({
        accountId: 'acc',
        userId: 'u',
        canCreateTags: false,
        rows: [expect.objectContaining({ phone: '081234567801', name: 'Ana', tagNames: ['VIP'] })],
        skipped: [{ phone: '0', reason: 'no_phone' }],
      })
    );
    expect(params.rows[0]).not.toHaveProperty('extra');
    expect(params.renameFailed('boom')).toBe('detailRenameFailed:boom');
    const updates = mocks.writes.filter((w) => w.op === 'update').map((w) => w.value);
    expect(updates[0]).toEqual(expect.objectContaining({ progress: { stage: 'adding', done: 1, total: 1 } }));
    expect(updates[1]).toEqual(expect.objectContaining({ status: 'done', progress: null, result }));
  });

  it('lets admins create missing tags', async () => {
    mocks.requireRole.mockResolvedValue({ accountId: 'acc', userId: 'u', role: 'admin' });
    mocks.importContacts.mockResolvedValue({ report: {}, tagsAssigned: 0, partial: false });
    await post({ rows: [{ phone: '081234567801', tagNames: [] }] });
    await mocks.after.mock.calls[0][0]();
    expect(mocks.importContacts.mock.calls[0][1].canCreateTags).toBe(true);
  });

  it('rejects an empty import or a row without a phone', async () => {
    expect((await post({ rows: [] })).status).toBe(400);
    expect((await post({ rows: [{ name: 'Ana' }] })).status).toBe(400);
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
