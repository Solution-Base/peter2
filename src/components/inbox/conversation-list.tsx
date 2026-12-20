'use client';

import { contactDisplayName } from '@/lib/contacts/display-name';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import {
  compareConversations,
  matchesContactFilters,
  normalizeConversations,
} from '@/lib/inbox/conversations';
import { sessionWindow } from '@/lib/inbox/session-window';
import { cn } from '@/lib/utils';
import type { Conversation, ConversationStatus, Tag } from '@/types';
import { ArrowUp, ChevronDown, X, Clock } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useTranslations } from 'next-intl';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ListPagination, useListPage } from '@/components/ui/list-pagination';
import { UNTAGGED } from '@/lib/contacts/tag-filter';

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  /**
   * A customer message that just arrived over realtime. Merged into the
   * last-inbound map so the badge reopens immediately instead of waiting
   * for the next full resync.
   */
  latestInbound?: { conversationId: string; at: string } | null;
  /** Increment to reload just the page on screen (new activity elsewhere). */
  refreshToken?: number;
  /** Told the page on screen whenever it changes. */
  onPageChange?: (page: number) => void;
  /** Chats with new activity since leaving the first page, which now sit there. */
  newOnFirstPage?: number;
}

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: 'bg-primary',
  pending: 'bg-amber-500',
  closed: 'bg-muted-foreground',
};

type InboxFilter = ConversationStatus | 'all' | 'unread';

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
  latestInbound = null,
  refreshToken = 0,
  onPageChange,
  newOnFirstPage = 0,
}: ConversationListProps) {
  const t = useTranslations('Inbox.conversationList');
  const tActivity = useTranslations('Activity');

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(
    () => [
      { label: t('filterAll'), value: 'all' },
      { label: t('filterUnread'), value: 'unread' },
      { label: t('filterOpen'), value: 'open' },
      { label: t('filterPending'), value: 'pending' },
      { label: t('filterClosed'), value: 'closed' },
    ],
    [t]
  );

  /**
   * conversation id → latest inbound message time inside the window.
   * `null` means "not loaded (or failed to load)" — distinct from an
   * empty map, which means "loaded, and nobody has an open window".
   * Conflating the two is what made every row read "Expired".
   */
  const [lastInboundAt, setLastInboundAt] = useState<Map<
    string,
    string
  > | null>(null);
  /** Re-render tick so countdown badges move without a refetch. */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);
  const [companies, setCompanies] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const filterKey = JSON.stringify([
    filter,
    search,
    selectedTagIds,
    selectedCompany,
  ]);
  const { page, setPage } = useListPage(total, 25, filterKey);
  useEffect(() => {
    onPageChange?.(page);
  }, [page, onPageChange]);
  const loadedPage = useRef('');

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    const pageKey = `${filterKey}:${page}`;
    (async () => {
      setLoading(loadedPage.current !== pageKey);
      const { data, error } = await supabase.rpc('inbox_conversation_page', {
        p_status: filter,
        p_search: search,
        p_tag_ids: selectedTagIds.filter((id) => id !== UNTAGGED),
        p_include_untagged: selectedTagIds.includes(UNTAGGED),
        p_company: selectedCompany,
        p_limit: 25,
        p_offset: page * 25,
      });
      if (cancelled) return;
      if (error || !data) {
        console.error('Failed to fetch conversations:', error?.message);
        setLoadError(true);
        setLoading(false);
        return;
      }
      const rows = data.rows as (Conversation & {
        last_inbound_at?: string | null;
      })[];
      onConversationsLoadedRef.current(normalizeConversations(rows));
      setTotal(Number(data.total));
      setCompanies(data.companies);
      setLastInboundAt(
        new Map(
          rows.flatMap((row) =>
            row.last_inbound_at ? [[row.id, row.last_inbound_at]] : []
          )
        )
      );
      loadedPage.current = pageKey;
      setLoadError(false);
      setLoading(false);
    })().catch((error) => {
      if (cancelled) return;
      console.error('Failed to fetch conversations:', error);
      setLoadError(true);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    resyncToken,
    refreshToken,
    filterKey,
    page,
    filter,
    search,
    selectedTagIds,
    selectedCompany,
    refreshAttempt,
  ]);

  // Realtime inbound: reopen / refresh the badge immediately.
  useEffect(() => {
    if (!latestInbound) return;
    // Retain each realtime event until the next database snapshot arrives.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLastInboundAt((prev) => {
      const next = new Map(prev ?? []);
      const seen = next.get(latestInbound.conversationId);
      if (!seen || Date.parse(latestInbound.at) > Date.parse(seen)) {
        next.set(latestInbound.conversationId, latestInbound.at);
      }
      return next;
    });
  }, [latestInbound]);

  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from('tags').select('*').order('name');
      if (!cancelled && data)
        setTags([
          {
            id: UNTAGGED,
            user_id: '',
            name: t('untagged'),
            color: '#94a3b8',
            created_at: '',
          },
          ...(data as Tag[]),
        ]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const filtered = useMemo(() => {
    let result = conversations;

    if (filter === 'unread') {
      result = result.filter((c) => c.unread_count > 0);
    } else if (filter !== 'all') {
      result = result.filter((c) => c.status === filter);
    }

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      result = result.filter((c) => {
        const name = (c.contact?.name || c.contact_name || '').toLowerCase();
        const phone = (c.contact?.phone || c.contact_phone || '').toLowerCase();
        const lastMsg = c.last_message_text?.toLowerCase() ?? '';
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    // WhatsApp's order: the chat with the newest message, sent or
    // received, comes first; unread chats are not pulled to the top. Sort
    // a copy — `result` can still be the `conversations` array itself when
    // no filter narrowed it, and sorting in place would mutate the
    // parent's state.
    return [...result].sort(compareConversations);
  }, [conversations, filter, search, selectedTagIds, selectedCompany]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters =
    selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div
      aria-busy={loading}
      className="border-border bg-card flex h-full w-full min-w-0 flex-col border-r lg:w-80"
    >
      {/* Search + Filter */}
      <div className="border-border space-y-2 border-b p-3">
        <div className="relative">
          <SearchInput
            value={search}
            onClear={() => setSearch('')}
            onChange={handleSearchChange}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="bg-background h-10 pl-9 text-sm"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring inline-flex h-9 items-center justify-center gap-1 rounded-md px-2 text-xs outline-none focus-visible:ring-2">
              {activeFilter?.label ?? t('filterAll')}
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover"
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    'text-sm',
                    filter === opt.value
                      ? 'text-primary'
                      : 'text-popover-foreground'
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  'hover:bg-muted focus-visible:ring-ring inline-flex h-9 items-center justify-center gap-1 rounded-md px-2 text-xs outline-none focus-visible:ring-2',
                  selectedTagIds.length > 0
                    ? 'text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('tags')}
                {selectedTagIds.length > 0 && (
                  <span className="bg-primary text-primary-foreground flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="border-border bg-popover max-h-64 w-max max-w-[min(28rem,calc(100vw-2rem))] min-w-56"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-popover-foreground text-sm"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate whitespace-nowrap">
                        {t.name}
                      </span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  'hover:bg-muted focus-visible:ring-ring inline-flex h-9 max-w-40 items-center justify-center gap-1 rounded-md px-2 text-xs outline-none focus-visible:ring-2',
                  selectedCompany
                    ? 'text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span className="truncate">
                  {selectedCompany ?? t('company')}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="border-border bg-popover max-h-64 w-56"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    'text-sm',
                    selectedCompany === null
                      ? 'text-primary'
                      : 'text-popover-foreground'
                  )}
                >
                  {t('allCompanies')}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      'text-sm',
                      selectedCompany === co
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="bg-muted text-foreground hover:bg-muted/70 focus-visible:ring-ring inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-1 text-xs outline-none focus-visible:ring-2"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{
                      backgroundColor: tag?.color ?? 'var(--muted-foreground)',
                    }}
                  />
                  <span className="max-w-24 truncate">
                    {tag?.name ?? t('tags')}
                  </span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="bg-muted text-foreground hover:bg-muted/70 focus-visible:ring-ring inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-1 text-xs outline-none focus-visible:ring-2"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring min-h-8 rounded-md px-2 text-xs outline-none focus-visible:ring-2"
            >
              {t('clearAll')}
            </button>
          </div>
        )}
      </div>

      {loadError && (
        <div
          role="alert"
          className="border-border bg-muted/40 space-y-2 border-b px-3 py-3"
        >
          <p className="text-foreground text-sm leading-relaxed">
            {conversations.length ? t('refreshError') : t('loadError')}
          </p>
          <Button
            variant="outline"
            className="h-9 px-3"
            disabled={loading}
            onClick={() => {
              loadedPage.current = '';
              setLoadError(false);
              setRefreshAttempt((value) => value + 1);
            }}
          >
            {t('retry')}
          </Button>
        </div>
      )}

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      {page > 0 && newOnFirstPage > 0 && (
        <div className="border-border border-b p-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-9 w-full"
            onClick={() => setPage(0)}
          >
            <ArrowUp className="size-4" aria-hidden />
            {t('newOnFirstPage', { count: newOnFirstPage })}
          </Button>
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div
            role="status"
            aria-label={tActivity('loading')}
            className="space-y-5 p-4"
          >
            {[0, 1, 2].map((row) => (
              <div
                key={row}
                aria-hidden
                className="flex animate-pulse items-center gap-3"
              >
                <div className="bg-muted size-10 shrink-0 rounded-full" />
                <div className="flex-1 space-y-2">
                  <div className="bg-muted h-3 w-2/3 rounded" />
                  <div className="bg-muted h-3 w-full rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          !loadError && (
            <div className="px-4 py-12 text-center">
              <p className="text-muted-foreground text-sm">
                {t('noConversations')}
              </p>
            </div>
          )
        ) : (
          <div className="flex flex-col">
            {filtered.slice(0, 25).map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                // undefined = still unknown (no badge); null = loaded,
                // no inbound inside the window (expired).
                lastInboundAt={
                  lastInboundAt === null
                    ? undefined
                    : (lastInboundAt.get(conv.id) ?? null)
                }
                now={now}
                t={t}
              />
            ))}
          </div>
        )}
      </ScrollArea>
      <ListPagination
        page={page}
        pageSize={25}
        total={total}
        onPageChange={setPage}
        busy={loading}
      />
    </div>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  /**
   * Customer's last inbound message; null if none inside the window;
   * undefined if that hasn't been loaded yet.
   */
  lastInboundAt: string | null | undefined;
  /** Current time in ms, ticked by the list so labels stay fresh. */
  now: number;
  t: ReturnType<typeof useTranslations>;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  lastInboundAt,
  now,
  t,
}: ConversationItemProps) {
  const contact = conversation.contact;
  const displayName = contact
    ? contactDisplayName(contact)
    : conversation.contact_name || conversation.contact_phone || t('unknown');
  const initials = displayName.charAt(0).toUpperCase();

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  // Compact by design: this sits in a 320px row beside the unread badge,
  // so it reads "23h", not "23h remaining" — the column is the context.
  // The full phrasing stays on the tooltip and in the thread header.
  const windowLabel = useMemo(() => {
    if (lastInboundAt === undefined) return null;
    const w = sessionWindow(lastInboundAt, new Date(now));
    if (w.expired) {
      return {
        expired: true,
        urgent: false,
        text: t('sessionExpired'),
        title: t('sessionExpiredTitle'),
      };
    }
    const text =
      w.hoursLeft >= 1
        ? t('sessionHoursShort', { hours: w.hoursLeft })
        : t('sessionMinutesShort', { minutes: w.minutesLeft });
    return {
      expired: false,
      // Under three hours the window is close enough to closing that it
      // should stop looking like every other row.
      urgent: w.hoursLeft < 3,
      text,
      title: t('sessionRemainingTitle', { time: text }),
    };
  }, [lastInboundAt, now, t]);

  const timeAgo = conversation.last_message_at
    ? formatDistanceToNow(new Date(conversation.last_message_at), {
        addSuffix: false,
      })
    : '';

  return (
    <button
      onClick={handleClick}
      aria-pressed={isActive}
      className={cn(
        'hover:bg-muted/50 focus-visible:ring-ring relative flex w-full items-start gap-3 px-3 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset',
        isActive &&
          'bg-primary-soft hover:bg-primary-soft-2 before:bg-primary before:absolute before:inset-y-2 before:left-0 before:w-1 before:rounded-r-full'
      )}
    >
      {/* Avatar */}
      <div className="bg-muted text-foreground flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-medium">
        {contact?.avatar_url ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            className="h-10 w-10 rounded-full object-cover"
          />
        ) : (
          initials
        )}
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-foreground truncate text-sm font-medium">
              {displayName}
            </span>
            {conversation.contact_removed_at && (
              <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-300">
                {t('contactRemoved')}
              </span>
            )}
          </div>
          <span className="text-muted-foreground shrink-0 text-[10px]">
            {timeAgo}
          </span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="text-muted-foreground truncate text-xs">
            {conversation.last_message_text || t('noMessagesYet')}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {conversation.unread_count > 0 && (
              <span className="bg-primary text-primary-foreground flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold">
                {conversation.unread_count}
              </span>
            )}
            {/* Only statuses that need attention get a dot. `open` is the
                resting state of almost every row, so painting a dot there
                made one appear against every conversation regardless of
                whether anything had happened — which reads as an unread
                marker that never clears. The unread badge beside it is
                what actually tracks new messages. */}
            {conversation.status === 'open' ? (
              windowLabel && (
                // An open thread's useful fact is not that it is open —
                // almost all of them are — but how long is left to reply
                // free-form before only a template will reach them.
                <span
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums',
                    windowLabel.expired
                      ? 'bg-muted text-muted-foreground'
                      : windowLabel.urgent
                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                        : 'bg-primary/15 text-primary'
                  )}
                  title={windowLabel.title}
                >
                  {/* Same clock as the thread header's session badge, so
                    the two read as the same fact in two places. */}
                  <Clock className="h-3 w-3 shrink-0" aria-hidden />
                  {windowLabel.text}
                </span>
              )
            ) : (
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  STATUS_COLORS[conversation.status]
                )}
                title={conversation.status}
              />
            )}
          </div>
        </div>
      </div>
    </button>
  );
}
