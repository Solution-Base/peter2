'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Minus, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/dashboard/skeleton';
import { useAuth } from '@/hooks/use-auth';
import { createClient } from '@/lib/supabase/client';
import { DEFAULT_BROADCAST_SEND_MPS, MAX_BROADCAST_SEND_MPS } from '@/lib/whatsapp/broadcast-limits';
import { SettingsPanelHead } from './settings-panel-head';

export function BroadcastSettings() {
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations('Settings.broadcasts');

  return (
    <section className="max-w-2xl">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <Card>
        <CardHeader>
          <CardTitle id="broadcast-speed-title">{t('sendSpeed')}</CardTitle>
        </CardHeader>
        <CardContent>
          {accountId && !profileLoading ? (
            <SendSpeedForm key={accountId} accountId={accountId} canEdit={canEditSettings} />
          ) : profileLoading ? (
            <SendSpeedLoading label={t('loading')} />
          ) : (
            <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function SendSpeedLoading({ label }: { label: string }) {
  return (
    <div role="status">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-10 max-w-xs motion-reduce:animate-none" />
    </div>
  );
}

function SendSpeedForm({ accountId, canEdit }: { accountId: string; canEdit: boolean }) {
  const t = useTranslations('Settings.broadcasts');
  const [saved, setSaved] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [load, setLoad] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<'saved' | 'saveFailed' | null>(null);
  const speedInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const { data, error } = await createClient().from('accounts')
        .select('broadcast_send_mps').eq('id', accountId)
        .abortSignal(controller.signal).single();
      if (controller.signal.aborted) return;
      if (error) {
        setLoadFailed(true);
        return;
      }
      const value = data.broadcast_send_mps?.toString() ?? '';
      setSaved(value);
      setDraft(value);
    })();
    return () => controller.abort();
  }, [accountId, load]);

  function changeDraft(value: string) {
    setDraft(value);
    setFeedback(null);
  }

  function stepSpeed(direction: 1 | -1) {
    const input = speedInput.current;
    if (!input) return;
    if (draft === '') {
      changeDraft(String(DEFAULT_BROADCAST_SEND_MPS));
      return;
    }
    input.stepUp(direction);
    changeDraft(input.value);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEdit || saved === null || saving || draft === saved) return;
    setSaving(true);
    setFeedback(null);
    try {
      const { data, error } = await createClient().from('accounts')
        .update({ broadcast_send_mps: draft === '' ? null : Number(draft) })
        .eq('id', accountId).select('broadcast_send_mps').single();
      if (error) {
        setFeedback('saveFailed');
        return;
      }
      const value = data.broadcast_send_mps?.toString() ?? '';
      setSaved(value);
      setDraft(value);
      setFeedback('saved');
    } finally {
      setSaving(false);
    }
  }

  if (loadFailed) {
    return (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p>
        <Button type="button" variant="outline" onClick={() => {
          setLoadFailed(false);
          setLoad(load + 1);
        }}>{t('retry')}</Button>
      </div>
    );
  }

  if (saved === null) return <SendSpeedLoading label={t('loading')} />;

  const automatic = draft === '';
  const speed = Number(draft);
  const readOnly = !canEdit || saving;

  return (
    <form aria-labelledby="broadcast-speed-title" className="space-y-4" onSubmit={save}>
      <div className="grid gap-2">
        <Label htmlFor="broadcast-send-mps">{t('messagesPerSecond')}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex w-38 max-w-full items-stretch pointer-coarse:w-46">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="relative size-9 rounded-e-none border-input focus-visible:z-10 pointer-coarse:size-12"
              aria-label={t('decrease')}
              disabled={readOnly || automatic || speed <= 1}
              onClick={() => stepSpeed(-1)}
            >
              <Minus aria-hidden="true" />
            </Button>
            <Input
              ref={speedInput}
              id="broadcast-send-mps"
              name="broadcast_send_mps"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_BROADCAST_SEND_MPS}
              step={1}
              value={draft}
              placeholder={t('automatic')}
              aria-describedby="broadcast-send-mps-help"
              className="relative h-9 rounded-none border-x-0 px-1 text-center tabular-nums [appearance:textfield] focus-visible:z-10 pointer-coarse:h-12 pointer-coarse:text-base [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              readOnly={readOnly}
              onChange={(event) => changeDraft(event.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="relative size-9 rounded-s-none border-input focus-visible:z-10 pointer-coarse:size-12"
              aria-label={t('increase')}
              disabled={readOnly || speed >= MAX_BROADCAST_SEND_MPS}
              onClick={() => stepSpeed(1)}
            >
              <Plus aria-hidden="true" />
            </Button>
          </div>
          {canEdit && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-9 pointer-coarse:min-h-12"
              disabled={saving || automatic}
              onClick={() => changeDraft('')}
            >
              {t('useAutomatic')}
            </Button>
          )}
        </div>
        <p id="broadcast-send-mps-help" className="text-sm text-muted-foreground">
          {t('help', { max: MAX_BROADCAST_SEND_MPS })}
        </p>
      </div>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" className="h-12 md:h-9" disabled={saving || draft === saved}>
            {saving ? t('saving') : t('save')}
          </Button>
          {feedback === 'saveFailed' ? (
            <p role="alert" className="text-sm text-destructive">{t('saveFailed')}</p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">{feedback && t(feedback)}</p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('adminOnly')}</p>
      )}
    </form>
  );
}
