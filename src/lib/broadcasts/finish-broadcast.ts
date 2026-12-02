import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * The last wizard step failed after the broadcast was saved. A lost reply
 * looks like a failure, so it may already have started or been scheduled:
 * the wizard must not let it be created a second time.
 */
export class BroadcastSavedError extends Error {
  constructor(
    message: string,
    readonly broadcastId: string
  ) {
    super(message);
    this.name = 'BroadcastSavedError';
  }
}

/** The recipients are durable before the server receives the start or schedule intent. */
export async function finishBroadcast(
  db: SupabaseClient,
  broadcastId: string,
  total: number,
  options: { scheduledAt?: string; saveOnly?: boolean },
  fetchFn: typeof fetch = fetch
): Promise<void> {
  try {
    if (options.saveOnly) {
      const { data, error } = await db
        .from('broadcasts')
        .update({ total_recipients: total })
        .eq('id', broadcastId)
        .eq('status', 'draft')
        .select('id');
      if (error || !data?.length)
        throw new Error(error?.message ?? 'This draft was changed or removed.');
      return;
    }
    const res = await fetchFn(`/api/broadcasts/${broadcastId}/template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'activate',
        total,
        scheduledAt: options.scheduledAt,
      }),
    });
    if (!res.ok)
      throw new Error(
        (await res.json().catch(() => null))?.error ??
          'Failed to start the saved broadcast.'
      );
  } catch (error) {
    throw new BroadcastSavedError(
      error instanceof Error
        ? error.message
        : 'Open the saved broadcast to check its status.',
      broadcastId
    );
  }
}
