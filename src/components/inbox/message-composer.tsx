'use client';
import {
  toggleFormat,
  clipboardText,
  selectionPosition,
} from '@/lib/editor/formatting';

import { useState, useRef, useCallback, useEffect, KeyboardEvent } from 'react';
import {
  Send,
  LayoutTemplate,
  Paperclip,
  Image as ImageIcon,
  Video,
  FileText,
  Mic,
  Square,
  X,
  Loader2,
  Sparkles,
  Plus,
  MessageSquareDashed,
  Zap,
  Bold,
  List,
  ListOrdered,
  Quote,
  Italic,
  Strikethrough,
  Code,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import {
  uploadAccountMedia,
  deleteAccountMedia,
} from '@/lib/storage/upload-media';
import { MEDIA_SPECS } from '@/lib/media-specs';
import { ReplyQuote } from './reply-quote';
import { useTranslations } from 'next-intl';
import {
  InteractiveBuilder,
  blankButtonsPayload,
} from '@/components/interactive/interactive-builder';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import type { InteractiveMessagePayload, QuickReply } from '@/types';
import { QuickReplyPicker } from './quick-reply-picker';
import { EmojiMenu } from './emoji-menu';
import { FormattedText } from './formatted-text';

/** Media content types an agent can send from the composer. */
export type ComposerMediaKind = 'image' | 'video' | 'document' | 'audio';

/** Supabase Storage bucket holding agent-sent chat attachments (migration 023). */
export const CHAT_MEDIA_BUCKET = 'chat-media';

/** Meta caps media captions at 1024 chars. Enforced here and in the send route. */
export const MEDIA_CAPTION_MAX = 1024;

/** Hard cap on a single voice recording so it can't blow the upload/
 *  transcode limits — auto-stops the recorder when reached. */
const MAX_RECORDING_SECONDS = 5 * 60;

export interface SendMediaPayload {
  kind: ComposerMediaKind;
  /** Public chat-media URL Meta fetches at send time. */
  mediaUrl: string;
  /** Storage object path — lets the caller GC the object if the send fails. */
  path: string;
  /** Optional caption (image/video/document only). */
  caption?: string;
  /** Original file name — surfaced to the recipient for documents. */
  filename?: string;
  replyToId?: string;
}

interface ReplyDraft {
  /** Internal UUID of the message being replied to — sent back through onSend. */
  id: string;
  authorLabel: string;
  preview: string;
}

const PICKER_ACCEPT = {
  image: 'image/png,image/jpeg,image/webp',
  video: 'video/mp4,video/3gpp',
};

interface MediaDraft {
  kind: ComposerMediaKind;
  mediaUrl: string;
  /** Storage path — used to GC the object if the draft is discarded. */
  path: string;
  filename: string;
}

interface MessageComposerProps {
  draftKey?: string;
  conversationId: string;
  sessionExpired: boolean;
  onSend: (text: string, replyToId?: string) => Promise<boolean>;
  onSendMedia: (payload: SendMediaPayload) => Promise<boolean>;
  onSendInteractive: (
    payload: InteractiveMessagePayload,
    replyToId?: string
  ) => void;
  onOpenTemplates: () => void;
  replyTo?: ReplyDraft | null;
  onClearReply?: () => void;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Worker that encodes mic input to Ogg/Opus entirely in the browser
 *  (vendored from opus-recorder into /public). Recording client-side in a
 *  Meta-accepted format means no server ffmpeg / transcode step. */
const OPUS_ENCODER_PATH = '/opus/encoderWorker.min.js';

export function MessageComposer({
  draftKey,
  conversationId,
  sessionExpired,
  onSend,
  onSendMedia,
  onSendInteractive,
  onOpenTemplates,
  replyTo,
  onClearReply,
}: MessageComposerProps) {
  const t = useTranslations('Inbox.composer');

  const [text, setText] = useState('');
  const [draftLoaded, setDraftLoaded] = useState(false);
  useEffect(() => {
    try {
      if (draftKey) setText(localStorage.getItem(draftKey) ?? '');
    } catch {
      /* Storage unavailable. */
    } finally {
      setDraftLoaded(true);
    }
  }, [draftKey]);
  useEffect(() => {
    if (!draftLoaded || !draftKey) return;
    try {
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch {
      /* Storage can be unavailable in private browsing. */
    }
  }, [text, draftKey, draftLoaded]);
  const [drafting, setDrafting] = useState(false);
  const [formatPosition, setFormatPosition] = useState({ left: 8, top: 8 });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const formattingRef = useRef<HTMLDivElement>(null);
  const [hasSelection, setHasSelection] = useState(false);

  // Enter-to-send only on devices with a mouse/keyboard (fine pointer).
  // On touch devices (phones) Enter inserts a newline and the Send button
  // is the only way to send — there's no practical Shift+Enter on a phone,
  // so intercepting Enter there blocks multi-line messages.
  const [enterSends, setEnterSends] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: fine)');
    const apply = () => setEnterSends(mq.matches);
    apply();
    mq.addEventListener?.('change', apply);
    return () => mq.removeEventListener?.('change', apply);
  }, []);

  // Interactive-message builder dialog + quick-reply picker.
  const [interactiveOpen, setInteractiveOpen] = useState(false);
  const [interactivePayload, setInteractivePayload] =
    useState<InteractiveMessagePayload>(blankButtonsPayload);
  const [savingQuickReply, setSavingQuickReply] = useState(false);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);

  // Media attachment state. `draft` holds an uploaded-but-not-yet-sent
  // attachment; `busy` covers the upload/transcode window.
  const [draft, setDraft] = useState<MediaDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef<MediaDraft | null>(null);
  const mountedRef = useRef(false);

  // Best-effort GC of a staged object the user never sent. Fire-and-forget.
  const removeStaged = useCallback((path: string | undefined) => {
    if (!path) return;
    void deleteAccountMedia(CHAT_MEDIA_BUCKET, path).catch(() => {});
  }, []);

  // Voice recording state. The recorder encodes Ogg/Opus in-browser
  // (opus-recorder) so there's no server-side transcode.
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recorderRef = useRef<import('opus-recorder').default | null>(null);
  const cancelledRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Viewers (read-only role) can browse the inbox but never send.
  // For solo users this is always true — single-owner accounts pass
  // every capability — so the disabled branch is a no-op there.
  const canSend = useCan('reply-messages');
  const canManageReplies = useCan('send-messages');
  const readOnly = !canSend;
  // Media (like free-form text) is only allowed inside the 24h window.
  const inputsDisabled = readOnly || sessionExpired;
  const attachmentDisabled = inputsDisabled || busy;
  const voiceNote = draft?.kind === 'audio';
  const captioning = Boolean(draft) && !voiceNote;
  const trimmedText = text.trim();
  const captionTooLong = captioning && trimmedText.length > MEDIA_CAPTION_MAX;
  const sendDisabled =
    attachmentDisabled ||
    recording ||
    captionTooLong ||
    (!draft && !trimmedText);
  const editorPlaceholder = inputsDisabled
    ? t(readOnly ? 'readOnlyPlaceholder' : 'sessionExpiredPlaceholder')
    : t(captioning ? 'addCaption' : 'typeMessagePlaceholder');

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Tear down any live recording + timer on unmount so a mid-record
  // navigation doesn't leak the mic, and GC a staged-but-unsent
  // attachment so it doesn't orphan in the bucket.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
      cancelledRef.current = true;
      // stop() releases the mic stream + audio context inside opus-recorder.
      void recorderRef.current?.stop().catch(() => {});
      removeStaged(draftRef.current?.path);
    };
  }, [clearTimer, removeStaged]);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // Max 4 lines (~96px)
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, []);

  // Like WhatsApp: the box clears the moment Send is pressed and the
  // message shows in the chat straight away. The thread queues the
  // actual send, and a send that fails stays in the chat marked failed,
  // so nothing is put back in the box and the next message can be typed
  // at once.
  function handleSend() {
    if (sendDisabled) return;

    if (draft) {
      // The send handler owns the upload after this point.
      draftRef.current = null;
      setDraft(null);
      void onSendMedia({
        kind: draft.kind,
        mediaUrl: draft.mediaUrl,
        path: draft.path,
        caption: captioning ? trimmedText || undefined : undefined,
        filename: draft.kind === 'document' ? draft.filename : undefined,
        replyToId: replyTo?.id,
      });
    } else {
      void onSend(trimmedText, replyTo?.id);
    }
    if (!voiceNote) {
      setText('');
      requestAnimationFrame(adjustHeight);
    }
  }

  const applyFormat = useCallback(
    (marker: string) => {
      const element = textareaRef.current;
      if (!element || inputsDisabled) return;
      const start = element.selectionStart;
      const end = element.selectionEnd;
      const next = toggleFormat(text, start, end, marker);
      setText(next.text);
      requestAnimationFrame(() => {
        element.focus();
        element.setSelectionRange(next.start, next.end);
        adjustHeight();
      });
    },
    [text, inputsDisabled, adjustHeight]
  );

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && ['b', 'i'].includes(e.key.toLowerCase())) {
      e.preventDefault();
      applyFormat(e.key.toLowerCase() === 'b' ? '*' : '_');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && enterSends) {
      e.preventDefault();
      void handleSend();
    }
  }

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setText(e.target.value);
      setHasSelection(false);
      adjustHeight();
    },
    [adjustHeight]
  );

  // Ask the AI assistant for a suggested reply and drop it into the
  // composer for the agent to edit + send. Read-only server-side —
  // nothing is sent until the agent hits Send.
  const handleDraft = useCallback(async () => {
    if (drafting) return;
    setDrafting(true);
    try {
      const res = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: conversationId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === 'ai_not_configured') {
          toast.error(
            "AI isn't set up yet — enable it in Settings → AI Assistant."
          );
        } else {
          toast.error(data.error ?? "Couldn't draft a reply.");
        }
        return;
      }
      const draftText = typeof data.draft === 'string' ? data.draft.trim() : '';
      if (!draftText) {
        toast.error("The assistant didn't return a reply.");
        return;
      }
      setText(draftText);
      // Let the textarea grow to fit and drop the cursor at the end so
      // the agent can tweak immediately.
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    } catch {
      toast.error("Couldn't reach the AI assistant.");
    } finally {
      setDrafting(false);
    }
  }, [drafting, conversationId, adjustHeight]);

  // ---- Interactive message + quick replies --------------------------

  const openInteractiveBuilder = useCallback(
    (seed?: InteractiveMessagePayload) => {
      setInteractivePayload(seed ?? blankButtonsPayload());
      setInteractiveOpen(true);
    },
    []
  );

  const sendInteractive = useCallback(() => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onSendInteractive(interactivePayload, replyTo?.id);
    setInteractiveOpen(false);
    onClearReply?.();
  }, [interactivePayload, onSendInteractive, replyTo?.id, onClearReply]);

  // Persist the current builder payload as a reusable interactive snippet.
  const saveAsQuickReply = useCallback(async () => {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const title = window.prompt(t('quickReplyNamePrompt'))?.trim();
    if (!title) return;
    setSavingQuickReply(true);
    try {
      const res = await fetch('/api/quick-replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          kind: 'interactive',
          interactive_payload: interactivePayload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t('quickReplySaveError'));
        return;
      }
      toast.success(t('quickReplySaved'));
    } catch {
      toast.error(t('quickReplySaveError'));
    } finally {
      setSavingQuickReply(false);
    }
  }, [interactivePayload, t]);

  // A picked quick reply: text fills the composer; interactive opens the
  // builder pre-filled so the agent can tweak before sending.
  const handlePickQuickReply = useCallback(
    (qr: QuickReply) => {
      setQuickReplyOpen(false);
      if (qr.kind === 'interactive' && qr.interactive_payload) {
        openInteractiveBuilder(qr.interactive_payload);
        return;
      }
      const body = qr.content_text ?? '';
      // Separate the snippet from any existing draft with a newline so the
      // words don't run together ("Thanks" + "we'll…" → "Thankswe'll…").
      setText((prev) =>
        prev && !/\s$/.test(prev) ? `${prev}\n${body}` : `${prev}${body}`
      );
      requestAnimationFrame(() => {
        adjustHeight();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    },
    [openInteractiveBuilder, adjustHeight]
  );

  // Upload a captured file to chat-media and stage it as a draft.
  const stageUpload = useCallback(
    async (kind: ComposerMediaKind, file: File) => {
      // Per-kind ceiling mirrors Meta's caps (image 5 MB, etc.) so we
      // reject before upload rather than orphaning an object that Meta
      // would then refuse at send.
      const max = MEDIA_SPECS[kind].maxBytes;
      if (file.size > max) {
        toast.error(
          `File is ${(file.size / 1024 / 1024).toFixed(1)} MB — ${kind} limit is ${Math.round(
            max / 1024 / 1024
          )} MB.`
        );
        return;
      }
      setBusy(true);
      try {
        const { publicUrl, path } = await uploadAccountMedia(
          CHAT_MEDIA_BUCKET,
          file
        );
        if (!mountedRef.current) {
          removeStaged(path);
          return;
        }
        // Replacing an existing draft? GC the previous object first.
        removeStaged(draftRef.current?.path);
        const attachment = {
          kind,
          mediaUrl: publicUrl,
          path,
          filename: file.name,
        };
        draftRef.current = attachment;
        setDraft(attachment);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Upload failed.');
      } finally {
        setBusy(false);
      }
    },
    [removeStaged]
  );

  const handlePicked = useCallback(
    (kind: 'image' | 'video' | 'document', file: File | undefined) => {
      if (file) void stageUpload(kind, file);
    },
    [stageUpload]
  );

  // ---- Voice recording (client-side Ogg/Opus, no server transcode) ---

  // The encoded Ogg/Opus file from opus-recorder → upload as an audio
  // draft. WhatsApp renders Ogg/Opus as a playable voice note.
  const finalizeRecording = useCallback(
    async (bytes: Uint8Array) => {
      // Uint8Array is a valid BlobPart at runtime; the cast sidesteps the
      // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
      const file = new File(
        [bytes as unknown as BlobPart],
        `voice-${Date.now()}.ogg`,
        {
          type: 'audio/ogg',
        }
      );
      if (file.size === 0) return; // cancelled / empty take
      if (file.size > MEDIA_SPECS.audio.maxBytes) {
        toast.error('Recording is too long (over 16 MB).');
        return;
      }
      await stageUpload('audio', file);
    },
    [stageUpload]
  );

  const startRecording = useCallback(async () => {
    if (attachmentDisabled || recording) return;
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === 'undefined'
    ) {
      toast.error("Voice recording isn't supported in this browser.");
      return;
    }
    try {
      // Lazy-load the encoder (≈400 KB worker) only when the user records,
      // keeping it out of the main bundle.
      const { default: Recorder } = await import('opus-recorder');
      const recorder = new Recorder({
        encoderPath: OPUS_ENCODER_PATH,
        numberOfChannels: 1,
        encoderApplication: 2048, // VOIP — tuned for speech
        encoderSampleRate: 48000,
        streamPages: false, // one callback with the complete file on stop
      });
      cancelledRef.current = false;
      recorder.ondataavailable = (bytes) => {
        if (cancelledRef.current) return;
        void finalizeRecording(bytes);
      };
      recorderRef.current = recorder;
      await recorder.start();
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(
        () => setRecordSeconds((s) => s + 1),
        1000
      );
    } catch {
      void recorderRef.current?.stop().catch(() => {});
      recorderRef.current = null;
      toast.error('Microphone access denied or unavailable.');
    }
  }, [attachmentDisabled, recording, finalizeRecording]);

  const stopRecording = useCallback(() => {
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    clearTimer();
    setRecording(false);
    void recorderRef.current?.stop().catch(() => {});
  }, [clearTimer]);

  // Auto-stop at the cap so a forgotten recording can't blow the
  // upload size limit.
  useEffect(() => {
    if (recording && recordSeconds >= MAX_RECORDING_SECONDS) {
      stopRecording();
    }
  }, [recording, recordSeconds, stopRecording]);

  // Discard GCs the staged object — it was uploaded but never sent.
  function discardDraft() {
    removeStaged(draftRef.current?.path);
    draftRef.current = null;
    setDraft(null);
  }

  // ---- Render --------------------------------------------------------

  return (
    <div className="border-border bg-card relative border-t p-3 sm:p-4">
      {replyTo && (
        <div className="mb-2">
          <ReplyQuote
            authorLabel={replyTo.authorLabel}
            preview={replyTo.preview}
            onDismiss={onClearReply}
          />
        </div>
      )}
      {sessionExpired && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/10 px-3 py-2">
          <p className="text-xs leading-relaxed text-amber-900 dark:text-amber-200">
            {t('sessionExpiredHint')}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="h-auto min-h-9 px-2 py-1 text-xs text-amber-900 dark:text-amber-200"
            onClick={onOpenTemplates}
          >
            <LayoutTemplate className="mr-1 h-3 w-3" />
            {t('templates')}
          </Button>
        </div>
      )}

      {hasSelection && !inputsDisabled && !voiceNote && !recording && (
        <div
          ref={formattingRef}
          style={formatPosition}
          className="border-border bg-popover text-popover-foreground fixed z-50 flex w-fit max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg border p-1 shadow-lg"
          role="toolbar"
          aria-label={t('formatting')}
          onBlur={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node) &&
              event.relatedTarget !== textareaRef.current
            )
              setHasSelection(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            const editor = textareaRef.current;
            editor?.focus();
            editor?.setSelectionRange(editor.selectionEnd, editor.selectionEnd);
            setHasSelection(false);
          }}
        >
          {[
            { marker: '*', label: 'bold', Icon: Bold },
            { marker: '_', label: 'italic', Icon: Italic },
            { marker: '~', label: 'strike', Icon: Strikethrough },
            { marker: '```', label: 'code', Icon: Code },
            { marker: 'bullet', label: 'bulletList', Icon: List },
            { marker: 'numbered', label: 'numberedList', Icon: ListOrdered },
            { marker: 'quote', label: 'quote', Icon: Quote },
          ].map(({ marker, label, Icon }) => (
            <Button
              key={label}
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={inputsDisabled}
              aria-label={t(label)}
              title={t(label)}
              className="size-9 pointer-coarse:size-10"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyFormat(marker)}
            >
              <Icon className="size-4" />
            </Button>
          ))}
        </div>
      )}
      {!readOnly &&
        !voiceNote &&
        !recording &&
        /[*_~`]|^(?:> |[-*] |\d+\. )/m.test(text) && (
          <div
            role="region"
            aria-label={t('formatPreview')}
            tabIndex={0}
            className="border-border bg-muted/40 focus-visible:ring-ring mb-3 max-h-32 overflow-y-auto rounded-lg border px-3 py-2 text-sm break-words whitespace-pre-wrap outline-none focus-visible:ring-2"
          >
            <p className="text-muted-foreground mb-1 text-xs font-medium">
              {t('formatPreview')}
            </p>
            <FormattedText text={text} />
          </div>
        )}
      {/* Hidden file inputs driven by the attach menu. */}
      <input
        ref={imageInputRef}
        type="file"
        accept={PICKER_ACCEPT.image}
        className="hidden"
        onChange={(e) => {
          handlePicked('image', e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept={PICKER_ACCEPT.video}
        className="hidden"
        onChange={(e) => {
          handlePicked('video', e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <input
        ref={documentInputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          handlePicked('document', e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      {recording ? (
        // Recording bar — replaces the composer while the mic is live.
        <div className="border-border bg-muted flex items-center gap-3 rounded-xl border px-4 py-2.5">
          <span className="flex h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
          <span className="text-foreground flex-1 text-sm">
            {t('recording', {
              current: formatDuration(recordSeconds),
              max: formatDuration(MAX_RECORDING_SECONDS),
            })}
          </span>
          <button
            type="button"
            onClick={cancelRecording}
            className="text-muted-foreground hover:bg-card hover:text-foreground rounded-md px-2 py-1 text-xs"
          >
            {t('cancel')}
          </button>
          <Button
            size="sm"
            onClick={stopRecording}
            className="bg-primary hover:bg-primary/90 h-10 w-10 shrink-0 p-0"
            aria-label={t('stopAndAttach')}
            title={t('stopAndAttach')}
          >
            <Square className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex items-end gap-2">
          {/* Four separate controls ahead of the textarea cost ~180px of
              a phone's width, which left the box too narrow to read a
              sentence back in. Below sm they collapse into this single
              menu; from sm up the individual buttons are back.

              The trigger is gated on `readOnly` alone, not
              `inputsDisabled`, because Send template is how an agent
              re-opens an expired 24h window — disabling the only way to
              reach it once the session lapses would be a trap. The items
              carry their own gating instead. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={readOnly}
              aria-label={t('moreActions')}
              title={readOnly ? t('readOnlyTitle') : t('moreActions')}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md p-0 outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50 xl:hidden"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
            </DropdownMenuTrigger>
            {/* The shared DropdownMenuContent sizes itself to the trigger
                (`w-(--anchor-width)`), and this trigger is a 36px icon —
                so every label wrapped onto two lines. Pin a real width
                and stop the items wrapping. */}
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover w-60 [&_[data-slot=dropdown-menu-item]]:gap-2 [&_[data-slot=dropdown-menu-item]]:px-3 [&_[data-slot=dropdown-menu-item]]:py-2.5 [&_[data-slot=dropdown-menu-item]]:whitespace-nowrap"
            >
              <DropdownMenuItem onClick={onOpenTemplates}>
                <LayoutTemplate className="mr-2 h-4 w-4" />
                {t('sendTemplate')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={handleDraft}
                disabled={drafting || !canManageReplies}
              >
                {drafting ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="mr-2 h-4 w-4" />
                )}
                {t('draftWithAI')}
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                onClick={() => imageInputRef.current?.click()}
                disabled={attachmentDisabled}
              >
                <ImageIcon className="mr-2 h-4 w-4" />
                {t('photo')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => videoInputRef.current?.click()}
                disabled={attachmentDisabled}
              >
                <Video className="mr-2 h-4 w-4" />
                {t('video')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => documentInputRef.current?.click()}
                disabled={attachmentDisabled}
              >
                <FileText className="mr-2 h-4 w-4" />
                {t('document')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => void startRecording()}
                disabled={attachmentDisabled}
              >
                <Mic className="mr-2 h-4 w-4" />
                {t('voiceNote')}
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                onClick={() => openInteractiveBuilder()}
                disabled={inputsDisabled}
              >
                <MessageSquareDashed className="mr-2 h-4 w-4" />
                {t('interactiveMessage')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setQuickReplyOpen(true)}
                disabled={inputsDisabled}
              >
                <Zap className="mr-2 h-4 w-4" />
                {t('quickReplies')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* xl and up: the same actions as individual controls.
              The breakpoint is `xl`, not `sm`, because the composer only
              gets a slice of the viewport — the thread sits between the
              conversation list (320px) and the contact sidebar, so below
              about 1280px the full button row leaves the text box too
              narrow to read a sentence back in. */}
          <div className="hidden items-end gap-2 xl:flex">
            {/* Attach menu — photo / video / document / voice. */}
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={attachmentDisabled}
                aria-label={t('attachMedia')}
                title={
                  readOnly
                    ? t('readOnlyTitle')
                    : inputsDisabled
                      ? undefined
                      : t('attachMedia')
                }
                className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md p-0 outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Paperclip className="h-4 w-4" />
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => imageInputRef.current?.click()}
                >
                  <ImageIcon className="mr-2 h-4 w-4" />
                  {t('photo')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => videoInputRef.current?.click()}
                >
                  <Video className="mr-2 h-4 w-4" />
                  {t('video')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => documentInputRef.current?.click()}
                >
                  <FileText className="mr-2 h-4 w-4" />
                  {t('document')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void startRecording()}>
                  <Mic className="mr-2 h-4 w-4" />
                  {t('voiceNote')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* + menu — interactive messages + quick replies. Gated on the
                24h window like free-form text (interactive requires it). */}
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={inputsDisabled}
                aria-label={t('moreActions')}
                title={
                  readOnly
                    ? t('readOnlyTitle')
                    : inputsDisabled
                      ? undefined
                      : t('moreActions')
                }
                className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md p-0 outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="border-border bg-popover"
              >
                <DropdownMenuItem onClick={() => openInteractiveBuilder()}>
                  <MessageSquareDashed className="mr-2 h-4 w-4" />
                  {t('interactiveMessage')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setQuickReplyOpen(true)}>
                  <Zap className="mr-2 h-4 w-4" />
                  {t('quickReplies')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <GatedButton
              variant="ghost"
              size="sm"
              canAct={!readOnly}
              gateReason="send messages"
              aria-label={t('sendTemplate')}
              title={readOnly ? undefined : t('sendTemplate')}
              className="text-muted-foreground hover:text-foreground h-10 w-10 shrink-0 p-0"
              onClick={onOpenTemplates}
            >
              <LayoutTemplate className="h-4 w-4" />
            </GatedButton>

            <GatedButton
              variant="ghost"
              size="sm"
              canAct={!readOnly}
              gateReason="send messages"
              disabled={drafting || !canManageReplies}
              aria-label={t('draftWithAI')}
              title={readOnly ? undefined : t('draftWithAI')}
              className="text-muted-foreground hover:text-primary h-10 w-10 shrink-0 p-0"
              onClick={handleDraft}
            >
              {drafting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </GatedButton>
          </div>

          <div className="relative min-w-0 flex-1">
            {draft && (
              <MediaDraftPreview
                draft={draft}
                onDiscard={discardDraft}
                removeLabel={t('removeAttachment')}
              />
            )}
            <textarea
              ref={textareaRef}
              aria-label={t(captioning ? 'addCaption' : 'message')}
              aria-invalid={captionTooLong || undefined}
              maxLength={captioning ? MEDIA_CAPTION_MAX : undefined}
              value={text}
              onChange={handleChange}
              onSelect={(event) => {
                setHasSelection(
                  event.currentTarget.selectionStart !==
                    event.currentTarget.selectionEnd
                );
                setFormatPosition(selectionPosition(event.currentTarget));
              }}
              onScroll={() => setHasSelection(false)}
              onPaste={(event) => {
                const value = clipboardText(event.clipboardData);
                if (!value) return;
                event.preventDefault();
                const editor = event.currentTarget;
                const start = editor.selectionStart;
                setText(
                  text.slice(0, start) + value + text.slice(editor.selectionEnd)
                );
                requestAnimationFrame(() => {
                  editor.setSelectionRange(
                    start + value.length,
                    start + value.length
                  );
                  adjustHeight();
                });
              }}
              onBlur={(event) => {
                if (
                  !formattingRef.current?.contains(event.relatedTarget as Node)
                )
                  setHasSelection(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Tab' && event.shiftKey && hasSelection) {
                  const firstAction =
                    formattingRef.current?.querySelector<HTMLButtonElement>(
                      'button:not(:disabled)'
                    );
                  if (firstAction) {
                    event.preventDefault();
                    firstAction.focus();
                    return;
                  }
                }
                if (event.key === 'Escape') setHasSelection(false);
                handleKeyDown(event);
              }}
              placeholder={editorPlaceholder}
              disabled={inputsDisabled || voiceNote}
              hidden={voiceNote}
              rows={1}
              // Textarea keeps its own inline title — the GatedButton
              // wrapping pattern doesn't apply to non-button inputs.
              // The placeholder text also surfaces the read-only state.
              title={readOnly ? t('readOnlyTitle') : undefined}
              className={cn(
                // `min-w-0`: a textarea's intrinsic width comes from its
                // `cols` default (~20 chars), and a flex item won't shrink
                // below that on its own — so on a narrow phone the row
                // would overflow instead of the box getting smaller.
                'border-border bg-background text-foreground placeholder:text-muted-foreground focus:border-primary/50 focus-visible:ring-ring block min-h-11 w-full resize-none rounded-lg border py-2.5 pr-11 pl-3 text-sm transition-colors outline-none focus-visible:ring-2',
                captioning && 'mt-2',
                inputsDisabled && 'cursor-not-allowed opacity-50'
              )}
            />
            <div className="absolute right-1.5 bottom-1.5" hidden={voiceNote}>
              <EmojiMenu
                label={t('insertEmoji')}
                disabled={inputsDisabled}
                onPick={(emoji) => {
                  const editor = textareaRef.current;
                  if (!editor) return;
                  const start = editor.selectionStart;
                  setText(
                    text.slice(0, start) +
                      emoji +
                      text.slice(editor.selectionEnd)
                  );
                  requestAnimationFrame(() => {
                    editor.focus();
                    editor.setSelectionRange(
                      start + emoji.length,
                      start + emoji.length
                    );
                    adjustHeight();
                  });
                }}
              />
            </div>
          </div>

          <GatedButton
            size="sm"
            canAct={!readOnly}
            gateReason="send messages"
            disabled={sendDisabled}
            onClick={handleSend}
            aria-label={t('send')}
            title={t('send')}
            className="bg-primary hover:bg-primary/90 h-10 w-10 shrink-0 p-0 disabled:opacity-40"
          >
            <Send className="h-4 w-4" />
          </GatedButton>
        </div>
      )}

      {!recording && captionTooLong && (
        <p className="text-destructive mt-2 text-xs" role="status">
          {t('captionTooLong', { max: MEDIA_CAPTION_MAX })}
        </p>
      )}

      {!readOnly && (
        <div className="mt-3 space-y-2">
          {!draft && !recording && canManageReplies && (
            <p className="text-muted-foreground text-xs leading-relaxed">
              {t('draftHint')}
            </p>
          )}
        </div>
      )}

      {/* Interactive-message builder dialog. */}
      <Dialog open={interactiveOpen} onOpenChange={setInteractiveOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('interactiveMessage')}</DialogTitle>
          </DialogHeader>
          <div className="max-h-[70vh] overflow-y-auto">
            <InteractiveBuilder
              value={interactivePayload}
              onChange={setInteractivePayload}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingQuickReply || !canManageReplies}
              onClick={saveAsQuickReply}
            >
              {savingQuickReply ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Zap className="mr-1 h-4 w-4" />
              )}
              {t('saveAsQuickReply')}
            </Button>
            <Button onClick={sendInteractive}>
              <Send className="mr-1 h-4 w-4" />
              {t('send')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quick-reply picker. */}
      <QuickReplyPicker
        open={quickReplyOpen}
        onOpenChange={setQuickReplyOpen}
        onPick={handlePickQuickReply}
      />
    </div>
  );
}

function MediaDraftPreview({
  draft,
  onDiscard,
  removeLabel,
}: {
  draft: MediaDraft;
  onDiscard: () => void;
  removeLabel: string;
}) {
  return (
    <div className="border-border bg-muted/40 rounded-xl border p-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          {draft.kind === 'image' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={draft.mediaUrl}
              alt={draft.filename}
              className="h-auto max-h-64 w-auto max-w-full rounded-lg object-contain"
            />
          )}
          {draft.kind === 'video' && (
            <video
              src={draft.mediaUrl}
              controls
              className="max-h-40 max-w-full rounded-lg"
            />
          )}
          {draft.kind === 'audio' && (
            <audio src={draft.mediaUrl} controls className="w-full" />
          )}
          {draft.kind === 'document' && (
            <div className="text-foreground flex items-center gap-2 text-sm">
              <FileText className="text-muted-foreground h-5 w-5 shrink-0" />
              <span className="truncate">{draft.filename}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onDiscard}
          aria-label={removeLabel}
          className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
