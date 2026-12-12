'use client';

import { Archive } from 'lucide-react';
import { useEffect, useState, useMemo, useRef, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import type { Broadcast, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Radio, Plus, Loader2, ChevronRight } from 'lucide-react';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import {
  getBroadcastStatus,
  percentOfRecipients,
} from '@/lib/broadcast-status';
import { formatScheduledAt } from '@/lib/broadcasts/schedule';
import { useTranslations } from 'next-intl';
import { SearchInput } from '@/components/ui/search-input';
import { fetchAllRows } from '@/lib/supabase/batching';
import { TagChips } from '@/components/broadcasts/tag-chips';
import {
  BroadcastDuration,
  ScheduledCountdown,
} from '@/components/broadcasts/broadcast-timing';

/**
 * Poll cadence while any broadcast is sending. Kept modest so we don't
 * beat on Supabase — the aggregate trigger in migration 003 keeps
 * counts consistent; we just need to surface the freshest snapshot.
 */
const POLL_INTERVAL_MS = 5_000;

function RateCell({
  value,
  total,
  color,
}: {
  value: number;
  total: number;
  /** Tailwind bg class for the fill, e.g. "bg-primary" */
  color: string;
}) {
  const pct = percentOfRecipients(value, total);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-muted-foreground w-10 shrink-0 text-right text-xs tabular-nums">
        {pct}%
      </span>
      <div
        aria-hidden
        className="bg-muted h-1.5 w-20 overflow-hidden rounded-full"
      >
        <div
          className={`h-1.5 rounded-full ${color}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: Broadcast['status'] }) {
  const t = useTranslations('Broadcasts.status');
  const { classes, label, pulse } = getBroadcastStatus(status);
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${classes}`}
    >
      {pulse && (
        <span className="relative flex size-1.5" aria-hidden>
          <span className="absolute size-full animate-ping rounded-full bg-yellow-400 opacity-75" />
          <span className="relative size-1.5 rounded-full bg-yellow-400" />
        </span>
      )}
      {t(label)}
    </span>
  );
}

function BroadcastSchedule({ broadcast }: { broadcast: Broadcast }) {
  if (broadcast.status !== 'scheduled' || !broadcast.scheduled_at) return null;
  return (
    <>
      <span className="text-muted-foreground mt-1 block text-xs">
        {formatScheduledAt(broadcast.scheduled_at)}
      </span>
      <ScheduledCountdown broadcast={broadcast} />
    </>
  );
}

function AudienceTags({
  targetTags,
  excludedTags,
}: {
  targetTags: Tag[];
  excludedTags: Tag[];
}) {
  if (!targetTags.length && !excludedTags.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 whitespace-normal">
      <TagChips tags={targetTags} tone="include" />
      <TagChips tags={excludedTags} tone="exclude" />
    </div>
  );
}

export default function BroadcastsPage() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.page');
  const canCreate = useCan('send-messages');
  const u = useTranslations('Updates');
  const [archived, setArchived] = useState(false);
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [navigating, startNavigation] = useTransition();
  function openBroadcast(id: string) {
    setOpeningId(id);
    startNavigation(() => router.push(`/broadcasts/${id}`));
  }
  const [tags, setTags] = useState<Tag[]>([]);
  useEffect(() => {
    const db = createClient();
    void fetchAllRows<Tag>((from, to) =>
      db.from('tags').select('*').order('id').range(from, to)
    ).then(({ rows }) => setTags(rows));
  }, []);
  const visibleBroadcasts = useMemo(() => {
    const byId = new Map(tags.map((tag) => [tag.id, tag]));
    const resolveTags = (ids: string[] = []) =>
      ids.flatMap((id) => {
        const tag = byId.get(id);
        return tag ? [tag] : [];
      });
    const query = search.trim().toLowerCase();
    return broadcasts
      .filter((row) => Boolean(row.archived_at) === archived)
      .map((broadcast) => {
        const filter = broadcast.audience_filter as
          | {
              tagIds?: string[];
              excludeTagIds?: string[];
            }
          | undefined;
        return {
          broadcast,
          targetTags: resolveTags(filter?.tagIds),
          excludedTags: resolveTags(filter?.excludeTagIds),
        };
      })
      .filter(({ broadcast, targetTags, excludedTags }) =>
        [
          broadcast.name,
          broadcast.template_name,
          broadcast.template_language,
          ...[...targetTags, ...excludedTags].map((tag) => tag.name),
        ]
          .join(' ')
          .toLowerCase()
          .includes(query)
      );
  }, [broadcasts, search, tags, archived]);

  // Used to kick off polling only while something is actively sending.
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  async function fetchBroadcasts() {
    try {
      const supabase = createClient();
      const { rows: data, error: fetchError } = await fetchAllRows<Broadcast>(
        (from, to) =>
          supabase.from('broadcasts').select('*').order('id').range(from, to)
      );

      if (fetchError) throw fetchError;
      setBroadcasts(
        data.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t('errorLoad'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchBroadcasts();
  }, []);

  useEffect(() => {
    const db = createClient();
    const channel = db
      .channel('broadcast-list')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'broadcasts' },
        (event) => {
          if (event.eventType === 'DELETE')
            setBroadcasts((rows) =>
              rows.filter((row) => row.id !== event.old.id)
            );
          else {
            const next = event.new as Broadcast;
            setBroadcasts((rows) =>
              rows.some((row) => row.id === next.id)
                ? rows.map((row) => (row.id === next.id ? next : row))
                : [next, ...rows]
            );
          }
        }
      )
      .subscribe();
    return () => {
      void db.removeChannel(channel);
    };
  }, []);

  const anySending = useMemo(
    () => broadcasts.some((b) => b.status === 'sending'),
    [broadcasts]
  );

  useEffect(() => {
    function startPolling() {
      if (pollTimer.current) return;
      pollTimer.current = setInterval(
        fetchBroadcasts,
        anySending ? POLL_INTERVAL_MS : 15_000
      );
    }
    function stopPolling() {
      if (!pollTimer.current) return;
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }

    // Pause polling while the tab is hidden — keeps Supabase cold when
    // the user is away, and ensures a fresh fetch the moment they
    // refocus so they don't see stale data on return.
    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        fetchBroadcasts();
        startPolling();
      }
    }

    if (document.visibilityState === 'visible') {
      startPolling();
    } else {
      stopPolling();
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [anySending]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="text-primary h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error}</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          {t('retry')}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top indeterminate progress bar: only visible while a broadcast
          is mid-send. Pure CSS animation so no extra deps. */}
      {anySending && (
        <div
          role="progressbar"
          aria-label="Broadcast in progress"
          className="broadcast-indeterminate bg-muted fixed inset-x-0 top-0 z-40 h-0.5 overflow-hidden"
        >
          <div className="broadcast-indeterminate-bar bg-primary h-0.5" />
          <style jsx>{`
            .broadcast-indeterminate-bar {
              width: 33%;
              transform: translateX(-100%);
              animation: broadcast-slide 1.6s cubic-bezier(0.4, 0, 0.2, 1)
                infinite;
            }
            @keyframes broadcast-slide {
              0% {
                transform: translateX(-100%);
              }
              100% {
                transform: translateX(400%);
              }
            }
          `}</style>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="mr-auto">
          <h1 className="text-foreground text-2xl font-bold">{t('title')}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
        </div>
        <Button
          variant="outline"
          aria-pressed={archived}
          onClick={() => setArchived(!archived)}
        >
          <Archive className="size-4" />
          {u('archived')}
        </Button>
        <GatedButton
          canAct={canCreate}
          gateReason="create broadcasts"
          onClick={() => openBroadcast('new')}
          disabled={navigating}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {navigating && openingId === 'new' ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Plus className="h-4 w-4" />
          )}
          {t('newBroadcast')}
        </GatedButton>
      </div>

      <SearchInput
        value={search}
        onClear={() => setSearch('')}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={t('searchPlaceholder')}
        aria-label={t('searchPlaceholder')}
      />
      {visibleBroadcasts.length === 0 ? (
        <div className="border-border bg-card flex h-64 flex-col items-center justify-center rounded-xl border">
          <Radio className="text-muted-foreground mb-3 h-10 w-10" />
          <p className="text-foreground text-sm font-medium">
            {t('noBroadcastsYet')}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {t('createFirst')}
          </p>
          <GatedButton
            canAct={canCreate}
            gateReason="create broadcasts"
            onClick={() => openBroadcast('new')}
            disabled={navigating}
            className="bg-primary text-primary-foreground hover:bg-primary/90 mt-4"
          >
            <Plus className="h-4 w-4" />
            {t('newBroadcast')}
          </GatedButton>
        </div>
      ) : (
        <>
          <ul className="space-y-3 sm:hidden" role="list">
            {visibleBroadcasts.map(
              ({ broadcast, targetTags, excludedTags }) => {
                const opening = navigating && openingId === broadcast.id;
                return (
                  <li key={broadcast.id}>
                    <Link
                      href={`/broadcasts/${broadcast.id}`}
                      prefetch={false}
                      onNavigate={(event) => {
                        event.preventDefault();
                        openBroadcast(broadcast.id);
                      }}
                      aria-busy={opening}
                      className="border-border bg-card hover:bg-muted/50 focus-visible:ring-ring block space-y-3 rounded-xl border p-4 text-sm outline-none focus-visible:ring-2"
                    >
                      <div className="flex items-start gap-2">
                        <h2 className="min-w-0 flex-1 font-semibold wrap-anywhere">
                          {broadcast.name}
                        </h2>
                        <StatusBadge status={broadcast.status} />
                        {opening ? (
                          <Loader2
                            className="text-muted-foreground mt-0.5 size-4 shrink-0 animate-spin"
                            aria-hidden
                          />
                        ) : (
                          <ChevronRight
                            className="text-muted-foreground mt-0.5 size-4 shrink-0"
                            aria-hidden
                          />
                        )}
                      </div>
                      <dl className="text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
                        <dt>{t('table.template')}</dt>
                        <dd className="text-foreground text-right wrap-anywhere">
                          {broadcast.template_name}
                        </dd>
                        <dt>{t('table.recipients')}</dt>
                        <dd className="text-foreground text-right tabular-nums">
                          {broadcast.total_recipients.toLocaleString()}
                        </dd>
                        <dt>{t('table.delivery')}</dt>
                        <dd className="flex min-w-0 justify-end">
                          <RateCell
                            value={broadcast.delivered_count}
                            total={broadcast.total_recipients}
                            color="bg-primary"
                          />
                        </dd>
                        <dt>{t('table.read')}</dt>
                        <dd className="flex min-w-0 justify-end">
                          <RateCell
                            value={broadcast.read_count}
                            total={broadcast.total_recipients}
                            color="bg-blue-500"
                          />
                        </dd>
                        <dt>{t('table.date')}</dt>
                        <dd className="text-foreground text-right">
                          {new Date(broadcast.created_at).toLocaleDateString()}
                        </dd>
                      </dl>
                      {broadcast.started_at && (
                        <BroadcastDuration broadcast={broadcast} />
                      )}
                      <BroadcastSchedule broadcast={broadcast} />
                      <AudienceTags
                        targetTags={targetTags}
                        excludedTags={excludedTags}
                      />
                    </Link>
                  </li>
                );
              }
            )}
          </ul>
          <div className="border-border bg-card hidden overflow-x-auto rounded-xl border sm:block">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  {/* `w-full` hands this column all the space the others
                    don't claim. It matters most below sm, where Name and
                    Status are the only two columns left and the name
                    would otherwise sit in a narrow strip with the rest of
                    the row empty. `min-w-48` keeps it readable on a
                    narrow desktop, where Template is what gives way. */}
                  <TableHead className="text-muted-foreground w-full min-w-48 md:w-[40%]">
                    {t('table.name')}
                  </TableHead>
                  <TableHead className="text-muted-foreground hidden min-w-28 md:table-cell">
                    {t('table.template')}
                  </TableHead>
                  <TableHead className="text-muted-foreground hidden text-right sm:table-cell">
                    {t('table.recipients')}
                  </TableHead>
                  <TableHead className="text-muted-foreground hidden lg:table-cell">
                    {t('table.delivery')}
                  </TableHead>
                  <TableHead className="text-muted-foreground hidden lg:table-cell">
                    {t('table.read')}
                  </TableHead>
                  <TableHead className="text-muted-foreground hidden sm:table-cell">
                    {t('table.date')}
                  </TableHead>
                  <TableHead className="text-muted-foreground text-right sm:text-left">
                    {t('table.status')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleBroadcasts.map((row) => {
                  const { broadcast, targetTags, excludedTags } = row;
                  return (
                    <TableRow
                      key={broadcast.id}
                      className="border-border hover:bg-muted/50 relative"

                      aria-busy={navigating && openingId === broadcast.id}
                    >
                      {/* Names are free text and routinely long enough to
                      set the table's width by themselves, which pushed
                      the whole row off a phone screen. Cap and ellipse
                      them; the full name is the page you land on. */}
                      {/* `w-full max-w-0` is the table-layout idiom for a
                      cell that takes the leftover width *and* still
                      truncates: without `max-w-0` the auto layout sizes
                      the column to the longest name and `truncate`
                      never engages. */}
                      <TableCell className="text-foreground w-full max-w-0 min-w-48 truncate font-medium md:w-[40%]">
                        <Link
                          href={`/broadcasts/${broadcast.id}`}
                          prefetch={false}
                          className="after:absolute after:inset-0"
                        >
                          {broadcast.name}
                        </Link>
                        {navigating && openingId === broadcast.id && (
                          <Loader2 className="ml-2 inline size-3 animate-spin" />
                        )}
                        <BroadcastDuration broadcast={broadcast} />
                        {(targetTags.length > 0 || excludedTags.length > 0) && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5 whitespace-normal">
                            <AudienceTags
                              targetTags={targetTags}
                              excludedTags={excludedTags}
                            />
                          </div>
                        )}
                      </TableCell>
                      {/* `max-w-0` lets this column shrink and truncate
                      instead of claiming its full text width. */}
                      <TableCell className="text-muted-foreground hidden max-w-0 min-w-28 truncate md:table-cell">
                        {broadcast.template_name}
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden text-right tabular-nums sm:table-cell">
                        {broadcast.total_recipients}
                      </TableCell>
                      <TableCell className="hidden lg:table-cell">
                        <RateCell
                          value={broadcast.delivered_count}
                          total={broadcast.total_recipients}
                          color="bg-primary"
                        />
                      </TableCell>
                      <TableCell className="hidden lg:table-cell">
                        <RateCell
                          value={broadcast.read_count}
                          total={broadcast.total_recipients}
                          color="bg-blue-500"
                        />
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden sm:table-cell">
                        {new Date(broadcast.created_at).toLocaleDateString()}
                      </TableCell>
                      <TableCell className="text-right sm:text-left">
                        <StatusBadge status={broadcast.status} />
                        <BroadcastSchedule broadcast={broadcast} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </div>
  );
}
