'use client';

import {
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, Bell, Settings2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import {
  callPush,
  phoneCanRing,
  registerThisPhone,
  type CallPushStatus,
} from '@/lib/mobile/call-push';

const subscribe = () => () => undefined;

type Loaded =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'failed' }
  | {
      kind: 'ready';
      token: string;
      ringCalls: boolean;
      status: CallPushStatus;
    };

/**
 * "Ring this phone for calls", in the mobile app only. Each phone has
 * its own switch, so someone can ring their work phone and not their
 * tablet.
 */
export function PhoneRingingCard() {
  const onPhone = useSyncExternalStore(subscribe, phoneCanRing, () => false);
  const canAnswer = useCan('reply-messages');
  if (!onPhone || !canAnswer) return null;
  return <PhoneRinging />;
}

function PhoneRinging() {
  const t = useTranslations('Settings.calls.phone');
  const id = useId();
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    const push = await callPush();
    const status = await push.getStatus();
    setState((current) =>
      current.kind === 'ready' ? { ...current, status } : current
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const push = await callPush();
        const { token } = await push.getToken();
        if (!token) {
          if (!cancelled) setState({ kind: 'unavailable' });
          return;
        }
        const [device, status] = await Promise.all([
          registerThisPhone(token),
          push.getStatus(),
        ]);
        if (cancelled) return;
        setState(
          device
            ? { kind: 'ready', token, ringCalls: device.ringCalls, status }
            : { kind: 'failed' }
        );
      } catch {
        if (!cancelled) setState({ kind: 'failed' });
      }
    })();
    // Coming back from the phone's settings.
    const onVisible = () => {
      if (document.visibilityState === 'visible')
        void refreshStatus().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshStatus]);

  async function toggle(ringCalls: boolean) {
    if (state.kind !== 'ready') return;
    setSaving(true);
    setError(null);
    const device = await registerThisPhone(state.token, ringCalls);
    if (device) setState({ ...state, ringCalls: device.ringCalls });
    else setError(t('saveFailed'));
    setSaving(false);
  }

  async function allowNotifications() {
    const push = await callPush();
    const status = await push.requestNotifications().catch(() => null);
    if (status)
      setState((current) =>
        current.kind === 'ready' ? { ...current, status } : current
      );
  }

  async function openFullScreenSettings() {
    const push = await callPush();
    await push.openFullScreenSettings().catch(() => undefined);
  }

  return (
    <Card>
      <CardContent className="space-y-4">
        {state.kind === 'loading' ? (
          <p role="status" className="text-muted-foreground text-sm">
            {t('loading')}
          </p>
        ) : state.kind === 'unavailable' ? (
          <p className="text-muted-foreground text-sm">{t('unavailable')}</p>
        ) : state.kind === 'failed' ? (
          <p role="alert" className="text-destructive text-sm">
            {t('loadFailed')}
          </p>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p
                  id={`${id}-title`}
                  className="text-foreground text-sm font-medium"
                >
                  {t('ring')}
                </p>
                <p id={`${id}-help`} className="text-muted-foreground text-sm">
                  {t('ringHelp')}
                </p>
              </div>
              <Switch
                aria-labelledby={`${id}-title`}
                aria-describedby={`${id}-help`}
                aria-busy={saving}
                checked={state.ringCalls}
                disabled={saving}
                onCheckedChange={(value) => void toggle(value)}
                className="mt-0.5"
              />
            </div>
            {state.ringCalls && state.status.notifications !== 'granted' && (
              <Warning
                text={t('notificationsOff')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void allowNotifications()}
                  >
                    <Bell aria-hidden="true" />
                    {t('allowNotifications')}
                  </Button>
                }
              />
            )}
            {state.ringCalls &&
              state.status.notifications === 'granted' &&
              !state.status.fullScreen && (
                <Warning
                  text={t('lockScreenOff')}
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void openFullScreenSettings()}
                    >
                      <Settings2 aria-hidden="true" />
                      {t('openSettings')}
                    </Button>
                  }
                />
              )}
            {error && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Warning({ text, action }: { text: string; action: React.ReactNode }) {
  return (
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="text-foreground flex gap-2 text-sm">
        <AlertTriangle
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
          aria-hidden="true"
        />
        <span>{text}</span>
      </p>
      {action}
    </div>
  );
}
