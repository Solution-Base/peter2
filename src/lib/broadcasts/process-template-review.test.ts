import { beforeEach, describe, expect, it, vi } from 'vitest';

const planBroadcastStart = vi.hoisted(() => vi.fn());
const deliverBroadcast = vi.hoisted(() => vi.fn());
const settleBroadcastRun = vi.hoisted(() => vi.fn());
vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  planBroadcastStart,
  deliverBroadcast,
  settleBroadcastRun,
}));

import type { SupabaseClient } from '@supabase/supabase-js';
import { processReviewById, processTemplateReview, processWaitingTemplates } from './process-template-review';

const db = {} as SupabaseClient;

const row = (over: Record<string, unknown> = {}) => ({
  id: 'b-1',
  account_id: 'acc-1',
  status: 'awaiting_template',
  scheduled_at: null,
  template_id: 'tpl-1',
  template_category: 'Marketing',
  template_review: 'ready',
  reviewed_category: null,
  template_review_error: null,
  template_checked_at: null,
  ...over,
}) as unknown as Parameters<typeof processTemplateReview>[1];

const plan = (count: number) => ({
  broadcastId: 'b-1',
  planned: Array.from({ length: count }, (_, i) => ({ recipientRowId: `r-${i}` })),
});

beforeEach(() => {
  planBroadcastStart.mockReset();
  deliverBroadcast.mockReset();
  settleBroadcastRun.mockReset();
});

describe('processTemplateReview', () => {
  it('starts an approved broadcast inside the time limit of the request that runs it', async () => {
    planBroadcastStart.mockResolvedValue(plan(2));

    await processTemplateReview(db, row(), { requestStartedAt: 1234 });

    expect(deliverBroadcast).toHaveBeenCalledWith(db, plan(2), { requestStartedAt: 1234 });
  });

  it('settles a broadcast with nothing left to send, so a batched one is not left paused', async () => {
    planBroadcastStart.mockResolvedValue(plan(0));

    await processTemplateReview(db, row());

    expect(deliverBroadcast).not.toHaveBeenCalled();
    expect(settleBroadcastRun).toHaveBeenCalledWith(db, plan(0), 0);
  });
});

function listDb(rows: Record<string, unknown>[]) {
  const query = {
    select: () => query,
    eq: () => query,
    in: () => query,
    gt: () => query,
    order: () => query,
    limit: async () => ({ data: rows, error: null }),
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
  };
  return { from: () => query } as unknown as SupabaseClient;
}

describe('the callers pass the request start on', () => {
  it('processWaitingTemplates', async () => {
    planBroadcastStart.mockResolvedValue(plan(1));
    const listed = listDb([row(), row({ id: 'b-2' })]);

    await processWaitingTemplates(listed, { requestStartedAt: 99 });

    expect(deliverBroadcast).toHaveBeenCalledTimes(2);
    for (const call of deliverBroadcast.mock.calls) {
      expect(call[2]).toEqual({ requestStartedAt: 99 });
    }
  });

  it('processReviewById', async () => {
    planBroadcastStart.mockResolvedValue(plan(1));

    await processReviewById(listDb([row()]), 'acc-1', 'b-1', { requestStartedAt: 7 });

    expect(deliverBroadcast).toHaveBeenCalledWith(expect.anything(), plan(1), { requestStartedAt: 7 });
  });
});
