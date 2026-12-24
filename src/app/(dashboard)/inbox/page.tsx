'use client';

import {
  appendCachedMessage,
  getCachedMessages,
  setCachedMessages,
  updateCachedMessage,
  removeCachedMessage,
  removeCachedConversation,
} from '@/lib/inbox/message-cache';
import { mergeInsertedMessage } from '@/lib/inbox/optimistic';
import { contactDisplayName } from '@/lib/contacts/display-name';
import { Suspense, useState, useCallback, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { createClient } from '@/lib/supabase/client';
import {
  CONVERSATION_SELECT,
  normalizeConversation,
} from '@/lib/inbox/conversations';
import type {
  Conversation,
  Message,
  Contact,
  ConversationStatus,
} from '@/types';
import { useRealtime } from '@/hooks/use-realtime';
import { ConversationList } from '@/components/inbox/conversation-list';
import { MessageThread } from '@/components/inbox/message-thread';
import { ContactSidebar } from '@/components/inbox/contact-sidebar';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { toast } from 'sonner';
import { WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useBackLayer } from '@/hooks/use-back-layer';
import { useSessionInfo } from '@/hooks/use-session-info';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useCan } from '@/hooks/use-can';

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = 'wacrm:inbox:contact-panel-open';

// `useSearchParams` (the `?c=<id>` deep link below) requires a Suspense
// boundary or the production build bails to CSR and errors out. Thin
// wrapper supplies it; the inner component holds all the inbox state.
export default function InboxPage() {
  return (
    <Suspense fallback={null}>
      <InboxPageInner />
    </Suspense>
  );
}

function InboxPageInner() {
  const t = useTranslations('Inbox.page');
  const canMarkRead = useCan('reply-messages');
  const router = useRouter();
  const searchParams = useSearchParams();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get('c');

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);

  /**
   * Most recent customer message seen over realtime. Handed to the
   * conversation list so its session-window badge reopens the moment a
   * customer writes, rather than staying "Expired" until the next resync.
   */
  const [latestInbound, setLatestInbound] = useState<{
    conversationId: string;
    at: string;
  } | null>(null);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `true` (the historical behaviour) and is restored from
   * localStorage after mount. We deliberately do NOT read localStorage in
   * the initializer: the server renders with `true`, so reading a stored
   * `false` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(true);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === 'true');
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  /**
   * Reveal the docked panel (xl+). Deliberately not a toggle: this is
   * reached by clicking the contact's name, which reads as "show me this
   * contact" — having it close the panel when it's already open would be
   * a surprise. The header's own button is still the way to collapse it.
   */
  const handleShowContactPanel = useCallback(() => {
    setContactPanelOpen(true);
    try {
      localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, 'true');
    } catch {
      // Persistence is best-effort; ignore storage failures.
    }
  }, []);

  /** Below xl the panel isn't rendered, so the detail opens as a sheet. */
  const [contactSheetOpen, setContactSheetOpen] = useState(false);
  const [deleteChatOpen, setDeleteChatOpen] = useState(false);
  const requestDeleteChat = activeConversation
    ? () => {
        setContactSheetOpen(false);
        setDeleteChatOpen(true);
      }
    : undefined;
  const handleOpenContactSheet = useCallback(() => {
    setContactSheetOpen(true);
  }, []);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT and the first-message-INSERT events both call into
  // hydrateConversation; the dedupe here keeps it at one refetch per
  // new conversation even when both events arrive within milliseconds.
  const hydratingConvIdsRef = useRef<Set<string>>(new Set());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  const conversationsRef = useRef<Conversation[]>([]);
  useEffect(() => {
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
    conversationsRef.current = conversations;
  }, [conversations]);

  /**
   * The list page on screen. A chat with new activity belongs on the
   * first page, so on any later page it is not dropped into the page
   * being read: the page reloads in its server order instead, and the
   * list offers a way back to the first page.
   */
  const listPageRef = useRef(0);
  const [firstPageActivity, setFirstPageActivity] = useState<string[]>([]);
  const [listRefreshToken, setListRefreshToken] = useState(0);
  const listRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteActivityOffFirstPage = useCallback((convId: string) => {
    setFirstPageActivity((ids) =>
      ids.includes(convId) ? ids : [...ids, convId]
    );
    if (listRefreshTimer.current) clearTimeout(listRefreshTimer.current);
    listRefreshTimer.current = setTimeout(() => {
      listRefreshTimer.current = null;
      setListRefreshToken((n) => n + 1);
    }, 500);
  }, []);
  useEffect(
    () => () => {
      if (listRefreshTimer.current) clearTimeout(listRefreshTimer.current);
    },
    []
  );
  const handleListPageChange = useCallback((page: number) => {
    listPageRef.current = page;
    if (page === 0) setFirstPageActivity([]);
  }, []);

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(
    async (convId: string) => {
      if (hydratingConvIdsRef.current.has(convId)) return;
      hydratingConvIdsRef.current.add(convId);
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('conversations')
          .select(CONVERSATION_SELECT)
          .eq('id', convId)
          .maybeSingle();
        if (error) {
          // Supabase errors have non-enumerable properties — log fields
          // explicitly so the console message isn't just `{}`.
          console.error('Failed to hydrate conversation:', {
            message: error.message,
            details: error.details,
            hint: error.hint,
            code: error.code,
          });
          return;
        }
        if (!data) return;
        const fetched = normalizeConversation(data);
        if (
          listPageRef.current > 0 &&
          !knownConvIdsRef.current.has(fetched.id)
        ) {
          noteActivityOffFirstPage(fetched.id);
          return;
        }
        setConversations((prev) => {
          const existing = prev.find((c) => c.id === fetched.id);
          if (existing) {
            // Already in state — keep its fields (a realtime UPDATE may
            // have landed while the fetch was in flight and patched
            // last_message_text / unread_count to fresher values than
            // the row we just read). Only backfill `contact`, which the
            // realtime payloads never carry.
            return prev.map((c) =>
              c.id === fetched.id
                ? { ...c, contact: c.contact ?? fetched.contact }
                : c
            );
          }
          return [fetched, ...prev];
        });
      } finally {
        hydratingConvIdsRef.current.delete(convId);
      }
    },
    [noteActivityOffFirstPage]
  );

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from('profiles')
        .select('account_id')
        .eq('user_id', user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      const { data } = await supabase
        .from('whatsapp_config')
        .select('status')
        .eq('account_id', accountId)
        .maybeSingle();

      setWhatsappConnected(data?.status === 'connected');
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      if (event.eventType === 'DELETE' && event.old.id) {
        removeCachedMessage(event.old.id);
        setMessages((rows) => rows.filter((row) => row.id !== event.old.id));
        return;
      }
      const newMsg = event.new;

      if (event.eventType === 'INSERT') {
        if (newMsg.sender_type === 'customer') {
          setLatestInbound({
            conversationId: newMsg.conversation_id,
            at: newMsg.created_at,
          });
        }

        // Keep any cached copy of the thread current.
        appendCachedMessage(newMsg.conversation_id, newMsg);

        // Add to messages if it belongs to active conversation
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          // Swap our own sending bubble for the saved row; other bubbles,
          // a failed one included, stay.
          setMessages((prev) => mergeInsertedMessage(prev, newMsg));
        }

        // Update conversation list preview. We need to know *synchronously*
        // whether the conv is already in state to decide between patching
        // the preview and triggering a hydrate — see the comment on
        // knownConvIdsRef for why a closure flag inside the updater would
        // always read false here.
        if (listPageRef.current > 0) {
          // The chat now belongs on the first page.
          noteActivityOffFirstPage(newMsg.conversation_id);
        } else if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === newMsg.conversation_id
                ? {
                    ...c,
                    last_message_text: newMsg.content_text ?? '',
                    last_message_at: newMsg.created_at,
                    unread_count:
                      canMarkRead &&
                      activeConversation?.id === newMsg.conversation_id
                        ? 0
                        : c.unread_count +
                          (newMsg.sender_type === 'customer' ? 1 : 0),
                  }
                : c
            )
          );
        } else {
          // First time we're seeing this conv: the conv-INSERT event
          // hasn't landed yet, or was missed. Hydrate from the DB so
          // the row surfaces with its `contact` joined; the conv-UPDATE
          // event the webhook emits right after the message INSERT will
          // converge state when it arrives.
          hydrateConversation(newMsg.conversation_id);
        }
      }

      if (event.eventType === 'UPDATE') {
        // Cached copy of the thread too, in case it isn't the open one.
        updateCachedMessage(newMsg.conversation_id, newMsg);
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [
      activeConversation,
      hydrateConversation,
      canMarkRead,
      noteActivityOffFirstPage,
    ]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      if (event.eventType === 'DELETE' && event.old.id) {
        removeCachedConversation(event.old.id);
        setConversations((rows) =>
          rows.filter((row) => row.id !== event.old.id)
        );
        if (activeConversation?.id === event.old.id) {
          setActiveConversation(null);
          setActiveContact(null);
          setMessages([]);
        }
        return;
      }
      const conv = event.new;

      if (event.eventType === 'INSERT') {
        // Prepend immediately for snappy UX so the new conv shows in the
        // list right away, then hydrate to fill in the `contact` join
        // (realtime payloads never include joins). Skip both if we
        // already have the row — that shouldn't happen normally, but
        // out-of-order delivery would have us prepending a duplicate.
        if (listPageRef.current > 0) {
          noteActivityOffFirstPage(conv.id);
        } else if (!knownConvIdsRef.current.has(conv.id)) {
          setConversations((prev) => {
            if (prev.some((c) => c.id === conv.id)) return prev;
            return [conv, ...prev];
          });
          hydrateConversation(conv.id);
        }
      }

      if (event.eventType === 'UPDATE') {
        const known = conversationsRef.current.find((c) => c.id === conv.id);
        const newActivity =
          !known ||
          (conv.last_message_at ?? '') !== (known.last_message_at ?? '');
        if (listPageRef.current > 0 && newActivity) {
          noteActivityOffFirstPage(conv.id);
        } else if (knownConvIdsRef.current.has(conv.id)) {
          // If this UPDATE is for the conv the user is currently viewing,
          // suppress the incoming unread_count — the user is reading it
          // RIGHT NOW, so any positive value would just flicker the badge
          // back on for the ~100ms it takes for the reset effect's server
          // UPDATE to round-trip. Non-active convs take the value as-is.
          const isActive = canMarkRead && activeConversation?.id === conv.id;
          setConversations((prev) =>
            prev.map((c) =>
              c.id === conv.id
                ? {
                    ...c,
                    ...conv,
                    contact: conv.contact_id === null ? undefined : c.contact,
                    unread_count: isActive ? 0 : conv.unread_count,
                  }
                : c
            )
          );
        } else {
          // UPDATE arrived before the INSERT (or after a missed INSERT)
          // — fetch the row so it surfaces with its contact joined. The
          // patch contained in `conv` will already be reflected in what
          // the hydrate fetch returns.
          hydrateConversation(conv.id);
        }

        // Update active conversation if it changed
        if (activeConversation && conv.id === activeConversation.id) {
          setActiveConversation((prev) =>
            prev
              ? {
                  ...prev,
                  ...conv,
                  contact: conv.contact_id === null ? undefined : prev.contact,
                }
              : prev
          );
          if (conv.contact_id === null) setActiveContact(null);
        }
      }
    },
    [
      activeConversation,
      hydrateConversation,
      canMarkRead,
      noteActivityOffFirstPage,
    ]
  );

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  const { isConnected } = useRealtime({
    channelName: 'inbox-realtime',
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: true,
  });

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onVisibility);
    const timer = setInterval(onVisibility, 10_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onVisibility);
      clearInterval(timer);
    };
  }, []);

  /**
   * Manual refresh trigger for the thread-header refresh button.
   * Bumps the same resyncToken the reconnect / visibility paths use,
   * so it goes through the existing dedupe & refetch plumbing — no
   * separate code path to keep in sync.
   */
  const handleManualRefresh = useCallback(() => {
    setResyncToken((n) => n + 1);
  }, []);

  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      setConversations(loaded);
      const current = loaded.find((row) => row.id === activeConversation?.id);
      if (current) {
        setActiveConversation(current);
        setActiveContact(current.contact ?? null);
      }
    },
    [activeConversation?.id]
  );

  // The selected chat may be outside the current list page or filters.
  useEffect(() => {
    if (!deepLinkConvId) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await createClient()
        .from('conversations')
        .select(CONVERSATION_SELECT)
        .eq('id', deepLinkConvId)
        .maybeSingle();
      if (cancelled || error) return;
      if (!data) {
        removeCachedConversation(deepLinkConvId);
        setActiveConversation(null);
        setActiveContact(null);
        setMessages([]);
        return;
      }
      const current = normalizeConversation(data);
      setActiveConversation(current);
      setActiveContact(current.contact ?? null);
      if (autoSelectedForDeepLinkRef.current !== deepLinkConvId) {
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
        setMessages(getCachedMessages(current.id) ?? []);
      }
      if (canMarkRead && current.unread_count > 0) {
        setConversations((rows) =>
          rows.map((row) =>
            row.id === current.id ? { ...row, unread_count: 0 } : row
          )
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [deepLinkConvId, resyncToken, canMarkRead]);

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      // Re-clicking the already-active conversation would clear the
      // messages array, but the fetch effect in MessageThread only re-runs
      // when conversationId changes — so messages would stay empty until
      // the user navigated away and back. Bail out early instead.
      if (activeConversation?.id === conv.id) return;
      setDeleteChatOpen(false);
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages(getCachedMessages(conv.id) ?? []);
      // Optimistically clear the unread badge for this conv. The
      // server-side reset is fired by the unread-reset effect inside
      // MessageThread (which reads activeConversation.unread_count, not
      // the list copy — so we deliberately leave that intact below to
      // keep the effect firing), and the realtime UPDATE that comes
      // back will sync to 0 again as a no-op. Zeroing the list copy
      // here means the user sees the badge disappear the instant they
      // click instead of waiting for the round-trip — and it persists
      // even if the realtime UPDATE is dropped.
      setConversations((prev) =>
        prev.map((c) =>
          canMarkRead && c.id === conv.id && c.unread_count > 0
            ? { ...c, unread_count: 0 }
            : c
        )
      );
      // Record the selection on the deep-link ref BEFORE we change the
      // URL. The router.replace below flips `deepLinkConvId`, which can
      // in turn cause ConversationList to refetch and eventually call
      // handleConversationsLoaded again. Without this line, the ref
      // still points at the previous value, the auto-select block
      // sees `ref !== deepLinkConvId`, fires a second time, and
      // clobbers the messages MessageThread just fetched.
      autoSelectedForDeepLinkRef.current = conv.id;
      // Reflect the selection in the URL so a refresh lands the user
      // back in the same thread, and so copy-paste links work. Use
      // replace() to avoid polluting browser history with every click.
      router.replace(`/inbox?c=${conv.id}`, { scroll: false });
    },
    [activeConversation?.id, router, canMarkRead]
  );

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    router.replace('/inbox', { scroll: false });
  }, [router]);

  // Below lg an open chat fills the screen, so the browser Back button
  // should return to the list (not leave the inbox). `closeChat` closes
  // the same way, for the in-app back arrow.
  const isNarrow = useMediaQuery('(max-width: 1023px)');
  const closeChat = useBackLayer(
    activeConversation !== null && isNarrow,
    handleCloseConversation
  );

  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages(loaded);
  }, []);

  // Keep the cache in step with optimistic sends, status updates and edits
  // to the open thread (an empty list is never worth caching).
  useEffect(() => {
    if (activeConversation && messages.length > 0) {
      setCachedMessages(activeConversation.id, messages);
    }
  }, [activeConversation, messages]);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, ...updates } : m))
      );
    },
    []
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) => (prev ? { ...prev, status } : prev));
      }
    },
    [activeConversation]
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) =>
          prev
            ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
            : prev
        );
      }
    },
    [activeConversation]
  );

  const sessionInfo = useSessionInfo(messages);

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;

  return (
    <div className="-m-4 flex h-[calc(100dvh-3.5rem)] flex-col overflow-hidden sm:-m-6">
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappConnected === false && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2">
          <WifiOff className="h-4 w-4 text-amber-400" />
          <p className="text-xs text-amber-400">{t('whatsappNotConnected')}</p>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+. */}
        <div
          className={cn(
            // `min-w-0` for the same reason the thread panel below needs
            // it (#165): without it this flex item keeps the default
            // `min-width: auto`, so a long contact name or message
            // preview sets the panel's width from its own content and
            // pushes the list wider than the screen instead of letting
            // the rows' `truncate` do its job.
            'flex h-full min-w-0 flex-1 lg:flex-none',
            hasActiveConv ? 'hidden lg:flex' : 'flex'
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
            refreshToken={listRefreshToken}
            latestInbound={latestInbound}
            onPageChange={handleListPageChange}
            newOnFirstPage={firstPageActivity.length}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          className={cn(
            'flex h-full min-w-0 flex-1 lg:flex',
            hasActiveConv ? 'flex' : 'hidden lg:flex'
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            deleteChatOpen={deleteChatOpen}
            onDeleteChatOpenChange={setDeleteChatOpen}
            onConversationDeleted={(id) => {
              setConversations((rows) => rows.filter((row) => row.id !== id));
              closeChat();
              handleManualRefresh();
            }}
            onBack={closeChat}
            resyncToken={resyncToken}
            onRefresh={handleManualRefresh}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            onOpenContactSheet={handleOpenContactSheet}
            onShowContactPanel={handleShowContactPanel}
          />
        </div>

        {/* Right panel: Contact sidebar — desktop only, and only when the
            agent hasn't collapsed it via the thread-header toggle (#258).
            Below xl it never renders; the sheet after this block is how
            the same detail is reached at those widths. */}
        {contactPanelOpen && (
          // Auto-collapses below xl. The list is 320px and this panel is
          // 280px, so at lg the thread is left with ~424px — narrower
          // than a large phone, for a panel that's reference material
          // rather than the thing you came to do. Above xl there's ~680px
          // to go around and it earns its place again. `contactPanelOpen`
          // is untouched by this, so the manual toggle's setting is still
          // there when the window is widened back out.
          <div className="hidden xl:block">
            <ContactSidebar
              contact={activeContact}
              session={sessionInfo}
              onDeleteChat={requestDeleteChat}
            />
          </div>
        )}
      </div>

      {/* Same contact detail, presented as a sheet — this is what the
          name in the thread header opens below xl, where there's no room
          to dock the panel. Rendered regardless of width but only ever
          opened by that button, which is itself `xl:hidden`. */}
      <Sheet open={contactSheetOpen} onOpenChange={setContactSheetOpen}>
        <SheetContent
          side="right"
          className="border-border bg-card w-full p-0 sm:max-w-sm"
        >
          {/* The panel renders its own name + avatar, so the accessible
              title is here for screen readers only. */}
          <SheetTitle className="sr-only">
            {activeContact
              ? contactDisplayName(activeContact)
              : t('contactDetails')}
          </SheetTitle>
          <ContactSidebar
            contact={activeContact}
            session={sessionInfo}
            onDeleteChat={requestDeleteChat}
            className="w-full border-l-0"
          />
        </SheetContent>
      </Sheet>
    </div>
  );
}
