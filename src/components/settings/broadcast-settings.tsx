'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Minus, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/dashboard/skeleton';
import { useAuth } from '@/hooks/use-auth';
import {
  DEFAULT_BROADCAST_SEND_MPS,
  type BroadcastSpeedLimit,
  isHighBroadcastSpeed,
  type BroadcastSpeedSettings,
} from '@/lib/whatsapp/broadcast-limits';
import { SettingsPanelHead } from './settings-panel-head';
import { SpeedSettingWarning } from '@/components/broadcasts/speed-warning';

export function BroadcastSettings() {
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations('Settings');

  return (
    <section className="max-w-2xl">
      <SettingsPanelHead title={t('sections.broadcasts')} titleId="broadcast-speed-title" />
      <Card>
        <CardContent>
          {accountId && !profileLoading ? (
            <SendSpeedForm key={accountId} canEdit={canEditSettings} />
          ) : profileLoading ? (
            <SendSpeedLoading label={t('broadcasts.loading')} />
          ) : (
            <p role="alert" className="text-sm text-destructive">{t('broadcasts.loadFailed')}</p>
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

function SendSpeedForm({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings.broadcasts');
  const [settings, setSettings] = useState<BroadcastSpeedSettings | null>(null);
  const [draft, setDraft] = useState('');
  const [load, setLoad] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<'saved' | 'saveFailed' | 'limitExceeded' | null>(null);
  const speedInput = useRef<HTMLInputElement>(null);
  const saved = settings?.sendMps.toString() ?? '';

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/broadcasts/speed', { signal: controller.signal });
        if (!response.ok) throw new Error('Could not load the broadcast speed');
        const data: BroadcastSpeedSettings = await response.json();
        if (controller.signal.aborted) return;
        setSettings(data);
        setDraft(data.sendMps.toString());
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    })();
    return () => controller.abort();
  }, [load]);

  function changeDraft(value: string) {
    setDraft(value);
    setFeedback(null);
  }

  function stepSpeed(direction: 1 | -1) {
    const input = speedInput.current;
    if (!input || !settings) return;
    if (draft === '') {
      changeDraft(String(Math.min(DEFAULT_BROADCAST_SEND_MPS, settings.maxMps)));
      return;
    }
    if (direction === -1 && input.valueAsNumber > settings.maxMps) {
      changeDraft(String(settings.maxMps));
      return;
    }
    input.stepUp(direction);
    changeDraft(input.value);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEdit || !settings || saving || draft === '' || draft === saved) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/broadcasts/speed', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sendMps: Number(draft) }),
      });
      if (response.status === 422) {
        const limit: BroadcastSpeedLimit = await response.json();
        setSettings({ ...settings, ...limit });
        setFeedback('limitExceeded');
        return;
      }
      if (!response.ok) throw new Error('Could not save the broadcast speed');
      const data: BroadcastSpeedSettings = await response.json();
      setSettings(data);
      setDraft(data.sendMps.toString());
      setFeedback('saved');
    } catch {
      setFeedback('saveFailed');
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

  if (!settings) return <SendSpeedLoading label={t('loading')} />;

  const { maxMps, source } = settings;
  const speed = Number(draft);
  const readOnly = !canEdit || saving;
  const aboveLimit = speed > maxMps && (draft === saved || feedback === 'limitExceeded');
  // A speed that can actually be saved, so the warning never sits next
  // to the "choose a lower number" error.
  const highSpeed =
    draft !== '' && Number.isInteger(speed) && speed <= maxMps && isHighBroadcastSpeed(speed);
  const describedBy = [
    'broadcast-send-mps-help',
    aboveLimit && 'broadcast-send-mps-error',
    highSpeed && 'broadcast-send-mps-warning',
  ]
    .filter(Boolean)
    .join(' ');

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
              disabled={readOnly || speed <= 1}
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
              max={maxMps}
              step={1}
              value={draft}
              required
              aria-describedby={describedBy}
              aria-invalid={aboveLimit || undefined}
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
              disabled={readOnly || speed >= maxMps}
              onClick={() => stepSpeed(1)}
            >
              <Plus aria-hidden="true" />
            </Button>
          </div>
        </div>
        <p id="broadcast-send-mps-help" className="text-sm text-muted-foreground">
          {t(source === 'meta' ? 'help' : 'helpFallback', { max: maxMps })}
        </p>
        {aboveLimit && (
          <p id="broadcast-send-mps-error" role={feedback === 'limitExceeded' ? 'alert' : undefined} className="text-sm text-destructive">
            {t('limitExceeded', { max: maxMps })}
          </p>
        )}
        {highSpeed && <SpeedSettingWarning id="broadcast-send-mps-warning" speed={speed} className="mt-1" />}
      </div>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" className="h-12 md:h-9" disabled={saving || draft === saved}>
            {saving ? t('saving') : t('save')}
          </Button>
          {feedback === 'saveFailed' ? (
            <p role="alert" className="text-sm text-destructive">{t('saveFailed')}</p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">{feedback === 'saved' && t('saved')}</p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('adminOnly')}</p>
      )}
    </form>
  );
}
