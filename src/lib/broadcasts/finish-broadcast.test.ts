import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { finishBroadcast } from './finish-broadcast';

function database(data: unknown = [{ id: 'b' }]) {
  const query = {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue({ data, error: null }),
  };
  return {
    query,
    db: { from: vi.fn(() => query) } as unknown as SupabaseClient,
  };
}

describe('finishing the wizard', () => {
  it.each([undefined, '2026-12-02T14:00:00Z'])(
    'sends the completed intent to the server for %s',
    async (scheduledAt) => {
      const { db, query } = database();
      const send = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 202 }));
      await finishBroadcast(db, 'b', 12, { scheduledAt }, send);
      expect(send).toHaveBeenCalledWith(
        '/api/broadcasts/b/template',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ action: 'activate', total: 12, scheduledAt }),
        })
      );
      expect(query.update).not.toHaveBeenCalled();
    }
  );
  it('saves a local draft with its recipients without asking Meta for approval', async () => {
    const { db, query } = database();
    const send = vi.fn();
    await finishBroadcast(db, 'b', 12, { saveOnly: true }, send);
    expect(query.update).toHaveBeenCalledWith({ total_recipients: 12 });
    expect(query.eq).toHaveBeenCalledWith('status', 'draft');
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    vi.fn().mockRejectedValue(new Error('Connection lost')),
    vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })),
  ])('keeps the existing broadcast on an ambiguous response', async (send) => {
    await expect(
      finishBroadcast(database().db, 'b', 12, {}, send)
    ).rejects.toMatchObject({ name: 'BroadcastSavedError', broadcastId: 'b' });
  });
  it('opens the saved broadcast if the draft changed while it was being completed', async () => {
    await expect(
      finishBroadcast(database([]).db, 'b', 12, { saveOnly: true })
    ).rejects.toMatchObject({ name: 'BroadcastSavedError', broadcastId: 'b' });
  });
});
