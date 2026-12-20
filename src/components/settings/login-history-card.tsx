'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { History, Loader2, Monitor, RefreshCw, Smartphone } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  describeUserAgent,
  type LoginSession,
} from '@/lib/auth/login-sessions';
import { cn } from '@/lib/utils';
import type { AccountMember } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

/**
 * "Login history": every session the person signed in with, newest
 * first, with this device and the sessions still signed in marked.
 * Owners and admins can pick any member of the account.
 */
export function LoginHistoryCard() {
  const t = useTranslations('Settings.loginHistory');
  const { user, canManageMembers } = useAuth();
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [sessions, setSessions] = useState<LoginSession[] | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  const targetId = selected ?? user?.id ?? null;

  useEffect(() => {
    if (!canManageMembers) return;
    let cancelled = false;
    fetch('/api/account/members', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : { members: [] }))
      .then((json: { members?: AccountMember[] }) => {
        if (!cancelled) setMembers(json.members ?? []);
      })
      .catch(() => {
        // The picker just stays on "You".
      });
    return () => {
      cancelled = true;
    };
  }, [canManageMembers]);

  const load = useCallback(async () => {
    if (!targetId) return;
    setLoading(true);
    const { data, error: rpcError } = await createClient().rpc(
      'list_login_sessions',
      { p_user_id: targetId === user?.id ? null : targetId }
    );
    if (rpcError) {
      console.error('[login-history] load failed:', rpcError.message);
      setError(true);
      setSessions(null);
    } else {
      setError(false);
      setSessions((data as LoginSession[]) ?? []);
    }
    setLoading(false);
  }, [targetId, user?.id]);

  useEffect(() => {
    // Loading the list is the sync with the server this effect exists for.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const others = members.filter((m) => m.user_id !== user?.id);
  const selectedMember = others.find((m) => m.user_id === selected);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-foreground flex items-center gap-2">
          <History className="text-primary size-4" />
          {t('title')}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {canManageMembers ? t('descriptionAdmin') : t('description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-2">
          {canManageMembers && others.length > 0 && (
            <Select
              value={selected ?? 'me'}
              onValueChange={(value) =>
                setSelected(!value || value === 'me' ? null : value)
              }
            >
              <SelectTrigger
                className="min-w-0 flex-1 sm:max-w-64"
                aria-label={t('person')}
              >
                <SelectValue>
                  {selectedMember
                    ? selectedMember.full_name ||
                      selectedMember.username ||
                      t('unnamed')
                    : t('you')}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="me">{t('you')}</SelectItem>
                {others.map((m) => (
                  <SelectItem key={m.user_id} value={m.user_id}>
                    {m.full_name || m.username || t('unnamed')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
            {t('refresh')}
          </Button>
        </div>

        {loading && !sessions ? (
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />
            {t('loading')}
          </p>
        ) : error ? (
          <p className="text-destructive text-sm">{t('loadFailed')}</p>
        ) : !sessions?.length ? (
          <p className="text-muted-foreground text-sm">{t('empty')}</p>
        ) : (
          <ul className="divide-border divide-y rounded-md border">
            {sessions.map((session) => (
              <LoginSessionRow key={session.id} session={session} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function LoginSessionRow({ session }: { session: LoginSession }) {
  const t = useTranslations('Settings.loginHistory');
  const format = useFormatter();
  const device = describeUserAgent(session.user_agent);
  const DeviceIcon = device.mobile ? Smartphone : Monitor;
  const when = (value: string) =>
    format.dateTime(new Date(value), {
      dateStyle: 'medium',
      timeStyle: 'short',
    });

  const deviceName =
    device.browser && device.os
      ? t('browserOn', { browser: device.browser, os: device.os })
      : device.browser || device.os || t('unknownDevice');

  return (
    <li className="flex gap-3 p-3">
      <DeviceIcon className="text-muted-foreground mt-0.5 size-5 shrink-0" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium">{deviceName}</span>
          {session.is_current && <Badge>{t('thisDevice')}</Badge>}
          {session.is_active ? (
            <Badge
              variant="outline"
              className="border-green-600/40 text-green-700 dark:text-green-400"
            >
              {t('signedIn')}
            </Badge>
          ) : (
            <Badge variant="secondary">
              {session.signed_out_at ? t('signedOut') : t('ended')}
            </Badge>
          )}
        </div>
        <p className="text-muted-foreground text-xs">
          {t('signedInAt', { time: when(session.signed_in_at) })}
          {' · '}
          {t('lastActive', { time: when(session.last_seen_at) })}
        </p>
        {session.signed_out_at && (
          <p className="text-muted-foreground text-xs">
            {t('signedOutAt', { time: when(session.signed_out_at) })}
          </p>
        )}
        {session.ip && (
          <p className="text-muted-foreground text-xs tabular-nums">
            {t('ip', { ip: session.ip })}
          </p>
        )}
      </div>
    </li>
  );
}
