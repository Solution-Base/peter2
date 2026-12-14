'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Loader2, X } from 'lucide-react';

import { Button } from '@/components/ui/button';

export function ConnectActions({
  request,
  cancelUrl,
}: {
  request: Record<string, string | undefined>;
  cancelUrl: string;
}) {
  const t = useTranslations('ConnectPage');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function allow() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/connect/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { redirect_to?: string; error?: string } | null;
    if (res?.ok && body?.redirect_to) {
      window.location.href = body.redirect_to;
      return;
    }
    setError(body?.error ?? t('failed'));
    setBusy(false);
  }

  return (
    <div className="space-y-3">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button onClick={allow} disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {t('allow')}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => (window.location.href = cancelUrl)}>
          <X className="h-4 w-4" />
          {t('cancel')}
        </Button>
      </div>
    </div>
  );
}
