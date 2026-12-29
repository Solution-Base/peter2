import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  resolveAudienceRecipients: vi.fn(),
  createBroadcast: vi.fn(),
  deliverBroadcast: vi.fn(),
  after: vi.fn(),
  saveBroadcastTemplateDraft: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: vi.fn(() => ({ name: 'admin' })) }));
vi.mock('@/lib/broadcasts/audience-recipients', () => ({
  resolveAudienceRecipients: mocks.resolveAudienceRecipients,
}));
vi.mock('@/lib/broadcasts/template-draft', () => ({
  saveBroadcastTemplateDraft: mocks.saveBroadcastTemplateDraft,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(() => ({ success: true })),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { broadcast: {} },
}));
vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  createBroadcast: mocks.createBroadcast,
  deliverBroadcast: mocks.deliverBroadcast,
}));

import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { POST } from './route';

const context = { supabase: { name: 'scoped-client' }, accountId: 'account-1', userId: 'user-1' };
const AUDIENCE = { type: 'tags', tagIds: ['t-1'] };
const CONTACTS = [{ contactId: 'c-1', params: ['Jane'] }];
const BODY = {
  id: 'b-1',
  name: 'Christmas',
  template_name: 'promo',
  template_language: 'id',
  variables: { '1': { source: 'name' } },
  audience: AUDIENCE,
};

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireRole.mockResolvedValue(context);
  mocks.resolveAudienceRecipients.mockResolvedValue(CONTACTS);
  mocks.createBroadcast.mockResolvedValue({
    broadcastId: 'b-1',
    status: 'sending',
    scheduledAt: null,
    accepted: 1,
    rejected: 0,
    plan: { planned: [{}] },
  });
});

describe('POST /api/broadcasts', () => {
  it("saves the wizard's audience through createBroadcast and starts the send after the reply", async () => {
    const res = await post(BODY);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'b-1', status: 'sending', scheduled_at: null, total_recipients: 1 });
    expect(mocks.createBroadcast).toHaveBeenCalledWith(
      context.supabase,
      'account-1',
      'user-1',
      expect.objectContaining({ id: 'b-1', name: 'Christmas', templateName: 'promo', draft: false })
    );
    // The audience is looked up by createBroadcast, after the broadcast is saved.
    expect(mocks.resolveAudienceRecipients).not.toHaveBeenCalled();
    await expect(mocks.createBroadcast.mock.calls[0][3].contacts()).resolves.toEqual(CONTACTS);
    expect(mocks.resolveAudienceRecipients).toHaveBeenCalledWith(
      context.supabase, 'account-1', 'user-1', AUDIENCE, BODY.variables
    );
    expect(mocks.after).toHaveBeenCalledTimes(1);
  });

  it('saves a draft with its audience and sends nothing', async () => {
    mocks.createBroadcast.mockResolvedValue({
      broadcastId: 'b-1', status: 'draft', scheduledAt: null, accepted: 1, rejected: 0, plan: null,
    });
    const res = await post({ ...BODY, draft: true });

    expect(res.status).toBe(200);
    const params = mocks.createBroadcast.mock.calls[0][3];
    expect(params).toMatchObject({ draft: true, template: null });
    await expect(params.contacts()).resolves.toEqual(CONTACTS);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("saves the wizard's template and a template written for it", async () => {
    const draft = { name: 'natal', language: 'id', category: 'Utility', body_text: 'Halo' };
    await post({ ...BODY, draft: true, template_id: 't-1', template_category: 'Utility', template_draft: draft });

    expect(mocks.saveBroadcastTemplateDraft).toHaveBeenCalledWith(
      context.supabase, 'account-1', 'user-1', 't-1', draft
    );
    expect(mocks.createBroadcast.mock.calls[0][3]).toMatchObject({
      template: { id: 't-1', category: 'Utility' },
    });
  });

  it('keeps the hand-off it was opened from, when the id is one', async () => {
    const handoff = '5b6c1f1e-0d0e-4f7a-9c1b-2a3b4c5d6e7f';
    await post({ ...BODY, draft: true, handoff_id: handoff });
    await post({ ...BODY, draft: true, handoff_id: 'not-an-id' });
    expect(mocks.createBroadcast.mock.calls[0][3]).toMatchObject({ handoffId: handoff });
    expect(mocks.createBroadcast.mock.calls[1][3]).toMatchObject({ handoffId: null });
  });

  it('saves nothing when the written template is refused', async () => {
    mocks.saveBroadcastTemplateDraft.mockRejectedValue(new Error('A template with this name and language already exists.'));
    const res = await post({ ...BODY, draft: true, template_id: 't-1', template_draft: { name: 'natal' } });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A template with this name and language already exists.' });
    expect(mocks.createBroadcast).not.toHaveBeenCalled();
  });

  it("passes on a broadcast error's status and code", async () => {
    mocks.createBroadcast.mockRejectedValue(
      new BroadcastError('already_saved', 'This broadcast was already saved.', 409)
    );
    const res = await post(BODY);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('already_saved');
  });
});
