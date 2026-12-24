'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';

/** The connected number as customers see it (GET /api/whatsapp/profile). */
export interface WhatsAppProfile {
  /** Display name, or the number when there is none. */
  name: string | null;
  avatarUrl: string | null;
  displayName?: string | null;
  phone?: string | null;
  /** Meta's review status for the display name, e.g. APPROVED, PENDING_REVIEW. */
  nameStatus?: string | null;
  /** Whether customers see the display name; null when Meta didn't say. */
  nameShown?: boolean | null;
}

const FRESH_MS = 5 * 60_000;
let cached: {
  accountId: string;
  at: number;
  request: Promise<WhatsAppProfile | null>;
} | null = null;

/** One request for the whole page (sidebar and every preview), kept 5 minutes. */
function loadProfile(accountId: string): Promise<WhatsAppProfile | null> {
  if (cached?.accountId === accountId && Date.now() - cached.at < FRESH_MS) {
    return cached.request;
  }
  const request = fetch('/api/whatsapp/profile', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  cached = { accountId, at: Date.now(), request };
  // A failure isn't kept, so the next mount asks again.
  void request.then((profile) => {
    if (!profile && cached?.request === request) cached = null;
  });
  return request;
}

export function useWhatsAppProfile(): {
  profile: WhatsAppProfile | null;
  loading: boolean;
} {
  const { accountId } = useAuth();
  const [result, setResult] = useState<{
    accountId: string;
    profile: WhatsAppProfile | null;
  } | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void loadProfile(accountId).then((profile) => {
      if (!cancelled) setResult({ accountId, profile });
    });
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  const current = result?.accountId === accountId ? result : null;
  return {
    profile: current?.profile ?? null,
    loading: Boolean(accountId) && current === null,
  };
}
