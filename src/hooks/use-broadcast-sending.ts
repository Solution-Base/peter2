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
  /** Keep it as a draft with its recipients; nothing is sent. */
  saveOnly?: boolean;
  /** The prepared broadcast (hand-off) the wizard opened with. */
  handoffId?: string;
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
 * Saves the broadcast and its recipients as a draft through POST
 * /api/broadcasts, the same save the API uses. Nothing is sent.
 */
export async function saveBroadcast(
  payload: BroadcastPayload
): Promise<{ id: string; total: number }> {
  // Chosen here so a lost reply still knows which broadcast it made.
  const id = crypto.randomUUID();
  const { template } = payload;
  let res: Response;
  try {
    res = await fetch('/api/broadcasts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        name: payload.name,
        handoff_id: payload.handoffId ?? null,
        template_id: template.id,
        template_category: template.category,
        // A template written in the wizard is saved with the broadcast.
        template_draft:
          template.status === 'DRAFT'
            ? { ...template, language: template.language ?? 'en_US' }
            : null,
        template_name: template.name,
        template_language: template.language ?? 'en_US',
        variables: payload.variables,
        audience: payload.audience,
        header_media_url: payload.headerMediaUrl?.trim() || null,
        header_media_id: payload.headerMediaId?.trim() || null,
        draft: true,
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

/**
 * Hands a saved draft to Meta's template review: it starts (or is
 * scheduled) once its template is approved.
 */
async function activateBroadcast(id: string, total: number, scheduledAt?: string) {
  try {
    const res = await fetch(`/api/broadcasts/${id}/template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'activate', total, scheduledAt }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? 'Failed to start the saved broadcast.');
    }
  } catch (error) {
    // Saved as a draft either way: open it to check or start it.
    throw new BroadcastSavedError(
      error instanceof Error ? error.message : 'Open the saved broadcast to check its status.',
      id
    );
  }
}

export function useBroadcastSending() {
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState<SendingStage | null>(null);

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    setStage('saving');
    setProgress(10);
    try {
      const { id, total } = await saveBroadcast(payload);
      if (payload.saveOnly) return id;
      setStage('starting');
      setProgress(60);
      // Advisory only: what one run can't send is continued or retried,
      // so say so up front.
      if (!payload.scheduledAt) {
        const limit = await fetchRecipientLimit();
        if (total > limit) {
          toast.warning(
            `This audience has ${total.toLocaleString()} contacts, above this account's limit of about ${limit.toLocaleString()}. Some may not be sent the first time — after it finishes, open the broadcast and press Retry to send the rest.`
          );
        }
      }
      await activateBroadcast(id, total, payload.scheduledAt);
      setProgress(100);
      return id;
    } finally {
      setIsProcessing(false);
      setStage(null);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress, stage };
}
