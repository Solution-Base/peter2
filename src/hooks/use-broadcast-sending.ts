'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { MessageTemplate } from '@/types';
import type { VariableMapping } from '@/lib/broadcasts/variables';
import type { AudienceConfig } from '@/lib/broadcasts/audience';

/**
 * The save's reply was lost, so the broadcast may already be saved (and
 * started): the wizard must not create it a second time.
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

export interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /** Public link for an IMAGE/VIDEO/DOCUMENT header; the server uploads it. */
  headerMediaUrl?: string;
  /** Meta media id from an already-uploaded file for the same header. */
  headerMediaId?: string;
  /** ISO time to send at; nothing is sent now. */
  scheduledAt?: string;
}

export type SendingStage = 'saving' | 'starting';

/**
 * Best-effort: a failed fetch here should never block sending, just
 * mean the size warning below is skipped. `Infinity` makes the
 * comparison false without a separate "did the lookup succeed" branch.
 */
async function fetchRecipientLimit(): Promise<number> {
  try {
    const res = await fetch('/api/broadcasts/recipient-limit');
    if (!res.ok) return Infinity;
    const data = (await res.json()) as { limit?: number };
    return typeof data.limit === 'number' ? data.limit : Infinity;
  } catch {
    return Infinity;
  }
}

/**
 * Saves through POST /api/broadcasts, the same save the API uses. A
 * draft keeps no recipients and sends nothing.
 */
export async function saveBroadcast(
  payload: BroadcastPayload,
  draft: boolean
): Promise<{ id: string; total: number }> {
  // Chosen here so a lost reply still knows which broadcast it made.
  const id = crypto.randomUUID();
  let res: Response;
  try {
    res = await fetch('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        name: payload.name,
        template_name: payload.template.name,
        template_language: payload.template.language ?? 'en_US',
        variables: payload.variables,
        audience: payload.audience,
        header_media_url: payload.headerMediaUrl?.trim() || null,
        header_media_id: payload.headerMediaId?.trim() || null,
        scheduled_at: payload.scheduledAt ?? null,
        draft,
      }),
    });
  } catch {
    throw new BroadcastSavedError(
      'Lost the connection while saving the broadcast. It may have been saved.',
      id
    );
  }
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    total_recipients?: number;
    error?: string;
  };
  if (!res.ok || !data.id) {
    throw new Error(data.error || `Failed to save the broadcast (HTTP ${res.status})`);
  }
  return { id: data.id, total: data.total_recipients ?? 0 };
}

export function useBroadcastSending() {
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState<SendingStage | null>(null);

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    setStage(payload.scheduledAt ? 'saving' : 'starting');
    setProgress(10);
    try {
      const { id, total } = await saveBroadcast(payload, false);
      // Advisory only: what one pass can't send is marked failed and has
      // to be retried by hand, so say so up front.
      if (!payload.scheduledAt) {
        const limit = await fetchRecipientLimit();
        if (total > limit) {
          toast.warning(
            `This audience has ${total.toLocaleString()} contacts, above this account's limit of about ${limit.toLocaleString()}. Some may not be sent the first time — after it finishes, open the broadcast and press Retry to send the rest.`
          );
        }
      }
      setProgress(100);
      return id;
    } finally {
      setIsProcessing(false);
      setStage(null);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress, stage };
}
