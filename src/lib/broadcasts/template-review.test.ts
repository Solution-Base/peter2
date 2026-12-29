import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  decideTemplateReview,
  verifyBroadcastTemplate,
  type ReviewedBroadcast,
} from './template-review';
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'fixture-token',
}));
afterEach(() => vi.unstubAllGlobals());

const campaign: ReviewedBroadcast = {
  id: 'broadcast',
  status: 'awaiting_template',
  template_category: 'Utility',
  template_id: 'local',
  template_checked_at: null,
};
function database(matches = true) {
  const template = {
    id: 'local',
    name: 'order_update',
    language: 'en_US',
    status: 'APPROVED',
    category: 'Utility',
    meta_template_id: '100',
  };
  const queries: Record<string, unknown>[] = [];
  const db = {
    from(table: string) {
      const query = {
        select: vi.fn().mockReturnThis(),
        update: (v: Record<string, unknown>) => {
          queries.push(v);
          return query;
        },
        eq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        single: async () => ({
          data: { access_token: 'encrypted' },
          error: null,
        }),
        maybeSingle: async () => ({
          data:
            table === 'message_templates'
              ? template
              : matches
                ? { id: 'broadcast' }
                : null,
          error: null,
        }),
      };
      return query;
    },
  } as unknown as SupabaseClient;
  return { db, queries, template };
}
describe('broadcast template review', () => {
  it.each([
    'DRAFT',
    'REJECTED',
    'DISABLED',
    'PAUSED',
    'DELETED',
    'PENDING_DELETION',
  ])('holds %s and exposes its reason', (status) => {
    expect(
      decideTemplateReview(status, 'Utility', 'Utility', 'Provided reason')
    ).toMatchObject({ review: 'blocked', reason: 'Provided reason' });
  });
  it.each(['PENDING', 'IN_APPEAL'])('waits on %s', (status) => {
    expect(decideTemplateReview(status, 'Utility', 'Utility').review).toBe(
      'pending'
    );
  });
  it('requires a recognized category as well as approval', () => {
    expect(decideTemplateReview('APPROVED', null, 'Utility').review).toBe(
      'pending'
    );
    expect(decideTemplateReview('APPROVED', 'Utility', 'Utility').review).toBe(
      'ready'
    );
    expect(
      decideTemplateReview('PENDING', 'Marketing', 'Marketing').review
    ).toBe('pending');
  });
  it('holds an approved template when a later category webhook has yet to arrive', async () => {
    const { db, queries, template } = database();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ ...template, id: '100', category: 'MARKETING' })
        )
    );
    const result = await verifyBroadcastTemplate(db, 'account', campaign);
    expect(result).toMatchObject({
      review: 'category_changed',
      category: 'Marketing',
      saved: true,
    });
    expect(queries).toEqual([
      expect.objectContaining({
        template_review: 'category_changed',
        reviewed_category: 'Marketing',
      }),
    ]);
  });
  it('keeps verification failures and conflicting writes from authorizing delivery', async () => {
    const { db, template } = database(false);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ ...template, id: '100', category: 'UTILITY' })
        )
    );
    expect((await verifyBroadcastTemplate(db, 'account', campaign)).saved).toBe(
      false
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('Meta timeout'))
    );
    expect(
      await verifyBroadcastTemplate(db, 'account', campaign)
    ).toMatchObject({ review: 'pending', reason: 'Meta timeout' });
  });
  it('moves a scheduled rejection out of the due queue and preserves its scheduled time', async () => {
    const { db, queries, template } = database();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          ...template,
          id: '100',
          status: 'REJECTED',
          rejected_reason: 'Invalid format',
        })
      )
    );
    await verifyBroadcastTemplate(db, 'account', {
      ...campaign,
      status: 'scheduled',
      scheduled_at: new Date().toISOString(),
    });
    expect(queries[0]).toMatchObject({
      status: 'awaiting_template',
      template_review: 'blocked',
      template_review_error: 'Invalid format',
    });
    expect(queries[0]).not.toHaveProperty('scheduled_at');
  });
});
