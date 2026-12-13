'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  RotateCw,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/dashboard/skeleton';
import { useAuth } from '@/hooks/use-auth';
import type { CallingSettingsResponse } from '@/lib/whatsapp/calling';
import { PhoneRingingCard } from './phone-ringing-card';
import { SettingsPanelHead } from './settings-panel-head';

type Field = 'enabled' | 'callbackRequests';

export function CallingSettings() {
  const { canEditSettings } = useAuth();
  const t = useTranslations('Settings.calls');
  const [state, setState] = useState<CallingSettingsResponse | null>(null);
  const [load, setLoad] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState<Field | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'saved' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/whatsapp/calling/settings', {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('load failed');
        const data: CallingSettingsResponse = await response.json();
        if (!controller.signal.aborted) setState(data);
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    })();
    return () => controller.abort();
  }, [load]);

  async function save(field: Field, value: boolean) {
    if (!state?.settings || saving) return;
    setSaving(field);
    setFeedback(null);
    try {
      const response = await fetch('/api/whatsapp/calling/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: value }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error || t('saveFailed'));
      setState(data as CallingSettingsResponse);
      setFeedback({ kind: 'saved', text: t('saved') });
    } catch (error) {
      setFeedback({
        kind: 'error',
        text: error instanceof Error ? error.message : t('saveFailed'),
      });
    } finally {
      setSaving(null);
    }
  }

  function retry() {
    setLoadFailed(false);
    setState(null);
    setLoad(load + 1);
  }

  return (
    <section className="max-w-2xl space-y-4" aria-labelledby="calling-title">
      <SettingsPanelHead
        title={t('title')}
        titleId="calling-title"
        description={t('description')}
      />
      <PhoneRingingCard />
      {loadFailed ? (
        <Card>
          <CardContent className="space-y-3">
            <p role="alert" className="text-destructive text-sm">
              {t('loadFailed')}
            </p>
            <Button type="button" variant="outline" onClick={retry}>
              <RotateCw aria-hidden="true" />
              {t('retry')}
            </Button>
          </CardContent>
        </Card>
      ) : !state ? (
        <Card>
          <CardContent role="status" className="space-y-3">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-5 w-2/3 motion-reduce:animate-none" />
            <Skeleton className="h-5 w-1/2 motion-reduce:animate-none" />
          </CardContent>
        </Card>
      ) : !state.connected ? (
        <Card>
          <CardContent>
            <p className="text-muted-foreground text-sm">{t('notConnected')}</p>
          </CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardContent className="space-y-4">
              <h3 className="text-foreground text-sm font-medium">
                {t('requirements')}
              </h3>
              <ul className="space-y-3">
                <Requirement
                  state={state.coexistence ? 'warn' : 'ok'}
                  title={t('cloudApi')}
                >
                  {state.coexistence
                    ? t('cloudApiCoexistence')
                    : t('cloudApiOk')}
                </Requirement>
                <Requirement
                  state={
                    state.messagingLimit === 'ok'
                      ? 'ok'
                      : state.messagingLimit === 'low'
                        ? 'warn'
                        : 'unknown'
                  }
                  title={t('messagingLimit')}
                >
                  {t(`messagingLimit_${state.messagingLimit}`)}
                </Requirement>
                <Requirement state="unknown" title={t('webhook')}>
                  {t('webhookHelp')}
                </Requirement>
              </ul>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-4">
              {state.loadError ? (
                <div className="space-y-3">
                  <p role="alert" className="text-destructive text-sm">
                    {t('metaLoadFailed', { error: state.loadError })}
                  </p>
                  <Button type="button" variant="outline" onClick={retry}>
                    <RotateCw aria-hidden="true" />
                    {t('retry')}
                  </Button>
                </div>
              ) : state.settings ? (
                <>
                  {state.settings.sipEnabled && (
                    <Notice>{t('sipEnabled')}</Notice>
                  )}
                  {state.settings.restrictions.map((r) => (
                    <Notice key={r.type}>
                      {r.type === 'RESTRICTED_USER_INITIATED_CALLING'
                        ? t('restrictedIncoming')
                        : t('restrictedOutgoing')}
                      {r.reason ? ` ${r.reason}` : ''}
                    </Notice>
                  ))}
                  <ToggleRow
                    title={t('enabled')}
                    help={t('enabledHelp')}
                    checked={state.settings.status === 'ENABLED'}
                    disabled={!canEditSettings || saving !== null}
                    busy={saving === 'enabled'}
                    onChange={(value) => save('enabled', value)}
                  />
                  <ToggleRow
                    title={t('callbackRequests')}
                    help={t('callbackRequestsHelp')}
                    checked={
                      state.settings.callbackPermissionStatus === 'ENABLED'
                    }
                    disabled={!canEditSettings || saving !== null}
                    busy={saving === 'callbackRequests'}
                    onChange={(value) => save('callbackRequests', value)}
                  />
                  {!canEditSettings && (
                    <p className="text-muted-foreground text-xs">
                      {t('adminOnly')}
                    </p>
                  )}
                  <p
                    aria-live="polite"
                    className={
                      feedback?.kind === 'error'
                        ? 'text-destructive text-sm'
                        : 'text-muted-foreground text-sm'
                    }
                  >
                    {saving ? t('saving') : feedback?.text}
                  </p>
                </>
              ) : null}
            </CardContent>
          </Card>
        </>
      )}
    </section>
  );
}

function Requirement({
  state,
  title,
  children,
}: {
  state: 'ok' | 'warn' | 'unknown';
  title: string;
  children: ReactNode;
}) {
  const Icon =
    state === 'ok'
      ? CheckCircle2
      : state === 'warn'
        ? AlertTriangle
        : CircleHelp;
  const color =
    state === 'ok'
      ? 'text-primary'
      : state === 'warn'
        ? 'text-amber-500'
        : 'text-muted-foreground';
  return (
    <li className="flex gap-3">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${color}`} aria-hidden="true" />
      <div className="min-w-0">
        <p className="text-foreground text-sm font-medium">{title}</p>
        <p className="text-muted-foreground text-sm">{children}</p>
      </div>
    </li>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="text-foreground flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <AlertTriangle
        className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
        aria-hidden="true"
      />
      <span>{children}</span>
    </p>
  );
}

function ToggleRow({
  title,
  help,
  checked,
  disabled,
  busy,
  onChange,
}: {
  title: string;
  help: string;
  checked: boolean;
  disabled: boolean;
  busy: boolean;
  onChange: (value: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={`${id}-title`} className="text-foreground text-sm font-medium">
          {title}
        </p>
        <p id={`${id}-help`} className="text-muted-foreground text-sm">
          {help}
        </p>
      </div>
      <Switch
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-help`}
        aria-busy={busy}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="mt-0.5"
      />
    </div>
  );
}
