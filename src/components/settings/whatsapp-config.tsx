'use client';

import { useEffect, useRef, useState, useCallback, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  Eye,
  EyeOff,
  Copy,
  Check,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  Zap,
  AlertTriangle,
  ShieldAlert,
  RotateCcw,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { SettingsPanelHead } from './settings-panel-head';
import {
  EmbeddedSignupButton,
  isEmbeddedSignupConfigured,
} from './embedded-signup-button';
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';
import { API_BASE_URL, IS_MOBILE_APP } from '@/lib/mobile/config';
import { ConnectOnWebsiteCard } from './connect-on-website';

const MASKED_TOKEN = '••••••••••••••••';

/**
 * Rich-text tag handlers for the setup guide.
 *
 * next-intl parses every message as ICU, where a tag may only be a bare
 * identifier. `<strong class="text-foreground">` is therefore not markup
 * but a parse error — INVALID_TAG — which is what the step 3 and step 4
 * list items threw the moment their accordion was expanded.
 *
 * The messages carry a plain `<strong>` and the styling is applied here,
 * matching how flow-builder renders its own `nodesEmpty` string. This
 * also keeps translated content out of dangerouslySetInnerHTML, so a
 * translator can't inject markup into the page.
 */
const SETUP_TAGS = {
  strong: (chunks: ReactNode) => (
    <strong className="text-foreground">{chunks}</strong>
  ),
};

type ConnectionStatus = 'connected' | 'disconnected' | 'unknown';
type ResetReason = 'token_corrupted' | 'meta_api_error' | null;

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const supabase = createClient();
  // After multi-user, whatsapp_config is one-row-per-account, not
  // one-row-per-user. We pull `accountId` straight off the auth
  // context and key every read off it — so a teammate who just
  // joined an account sees the inviter's saved config without
  // having to re-enter anything.
  const { user, accountId, loading: authLoading, profileLoading } = useAuth();
  // `whatsapp_config` insert/update/delete are all admin+ at the RLS
  // layer, and the /api/whatsapp/config route enforces the same. Agents
  // and viewers get the panel read-only rather than a form whose every
  // button 403s.
  const canEdit = useCan('edit-settings');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [config, setConfig] = useState<WhatsAppConfigType | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('unknown');
  const [resetReason, setResetReason] = useState<ResetReason>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  // Guards against re-hydrating the form when the load effect below
  // re-runs for reasons unrelated to actually switching accounts —
  // e.g. Supabase's onAuthStateChange fires a token refresh (new
  // `user` object, profileLoading flips true/false) when the browser
  // tab regains focus. Without this, that churn calls fetchConfig()
  // again and overwrites whatever the user typed but hadn't saved yet.
  const loadedAccountIdRef = useRef<string | null>(null);

  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [pin, setPin] = useState('');
  const [tokenEdited, setTokenEdited] = useState(false);
  // Meta App ID / App Secret (migration 041). The id is not a secret so
  // it round-trips normally; the secret is write-only — the API never
  // returns it, and an empty box on save means "keep what's stored".
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [showAppSecret, setShowAppSecret] = useState(false);
  const hasStoredAppSecret = Boolean(config?.app_secret);

  // True once /register has succeeded on Meta's side (timestamp set
  // in the row). When false, the saved config is metadata-only and
  // Meta will silently drop every inbound event — that's the
  // multi-number bug that prompted this work.
  const isRegistered = Boolean(config?.registered_at);
  const lastRegistrationError = config?.last_registration_error ?? null;
  const lastRegistrationErrorCode = config?.last_registration_error_code ?? null;

  // Rows that came through Embedded Signup (migration 042) were
  // registered by Meta inside the flow, and a coexistence number has no
  // two-step PIN at all — so the PIN field and its hint are not just
  // unnecessary there, they'd be asking for something that doesn't
  // exist. `manual` covers every row that predates this.
  const connectionType = config?.connection_type ?? 'manual';
  const isManualConnection = connectionType === 'manual';
  // When Embedded Signup is available, the manual credentials collapse
  // out of the way — still reachable, just no longer the front door.
  const embeddedSignupAvailable = isEmbeddedSignupConfigured();

  const [verifyingRegistration, setVerifyingRegistration] = useState(false);
  // Retry form for RegisterPinMismatchError — the number already has
  // 2FA enabled with a PIN this app never set, so it has to come
  // from the customer, not from another self-generated guess.
  const [retryPin, setRetryPin] = useState('');
  const [retryingPin, setRetryingPin] = useState(false);
  // One-time confirmation dialog after ANY successful /register call
  // — manual save, retry-with-pin, or (separately) Embedded Signup's
  // own dialog in that component. Shown even when the PIN is one the
  // customer just typed themselves: the point isn't "here's a secret
  // you didn't know," it's "write this down, because nothing in this
  // app will show it to you again after this."
  const [revealedPin, setRevealedPin] = useState<string | null>(null);
  const [pinSavedAck, setPinSavedAck] = useState(false);
  const [pinCopied, setPinCopied] = useState(false);
  type RegistrationProbe = {
    live: boolean;
    checks: Record<string, boolean | null>;
    errors?: string[];
    last_registration_error?: string | null;
    registered_at?: string | null;
    subscribed_apps_at?: string | null;
  };
  const [registrationProbe, setRegistrationProbe] =
    useState<RegistrationProbe | null>(null);

  // The app runs from its own local origin; Meta must call the website.
  const webhookUrl = IS_MOBILE_APP
    ? `${API_BASE_URL}/api/whatsapp/webhook`
    : typeof window !== 'undefined'
      ? `${window.location.origin}/api/whatsapp/webhook`
      : '';

  const fetchConfig = useCallback(async (acctId: string) => {
    setLoading(true);
    try {
      // Load form values from Supabase (shows what's in DB).
      // Switched from `user_id` (which would only match the row's
      // original author) to `account_id` so every member of the
      // account sees the same saved configuration. UNIQUE(account_id)
      // on the table guarantees the .maybeSingle() return type
      // remains accurate.
      const { data, error } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', acctId)
        .maybeSingle();

      if (error) {
        console.error('Failed to load config row:', error);
      }

      if (data) {
        setConfig(data);
        setPhoneNumberId(data.phone_number_id || '');
        setWabaId(data.waba_id || '');
        setAccessToken(MASKED_TOKEN);
        setVerifyToken('');
        setPin('');
        setTokenEdited(false);
        setAppId(data.app_id || '');
        setAppSecret('');
      } else {
        setConfig(null);
        setPhoneNumberId('');
        setWabaId('');
        setAccessToken('');
        setVerifyToken('');
        setPin('');
        setTokenEdited(false);
        setAppId('');
        setAppSecret('');
      }
      // Clear any stale probe result when reloading the row.
      setRegistrationProbe(null);

      // Then verify health via the API (decrypts token + pings Meta)
      if (data) {
        try {
          const res = await fetch('/api/whatsapp/config', { method: 'GET' });
          const payload = await res.json();

          if (payload.connected) {
            setConnectionStatus('connected');
            setResetReason(null);
            setStatusMessage('');
          } else {
            setConnectionStatus('disconnected');
            setResetReason(payload.needs_reset ? 'token_corrupted' : payload.reason === 'meta_api_error' ? 'meta_api_error' : null);
            setStatusMessage(payload.message || '');
          }
        } catch (err) {
          console.error('Health check failed:', err);
          setConnectionStatus('disconnected');
        }
      } else {
        setConnectionStatus('disconnected');
        setResetReason(null);
        setStatusMessage('');
      }
    } catch (err) {
      console.error('fetchConfig error:', err);
      toast.error('Failed to load WhatsApp configuration');
    } finally {
      setLoading(false);
    }
  }, [supabase]);

  useEffect(() => {
    // Need both the auth session (`!authLoading`) AND the profile
    // (`!profileLoading`, which carries `accountId`). Without the
    // second guard, the effect would fire with `accountId === null`
    // for the first render window and bail without ever retrying
    // once the profile arrives.
    if (authLoading || profileLoading) return;
    if (!user || !accountId) {
      loadedAccountIdRef.current = null;
      setLoading(false);
      return;
    }
    if (loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    fetchConfig(accountId);
  }, [authLoading, profileLoading, user?.id, accountId, fetchConfig]);

  /** Opens the one-time PIN confirmation dialog, resetting its state. */
  function openPinReveal(pinValue: string) {
    setPinSavedAck(false);
    setPinCopied(false);
    setRevealedPin(pinValue);
  }

  function copyRevealedPin() {
    if (!revealedPin) return;
    void navigator.clipboard.writeText(revealedPin).then(() => setPinCopied(true));
  }

  async function handleSave() {
    if (!phoneNumberId.trim()) {
      toast.error('Phone Number ID is required');
      return;
    }
    if (!config && (!accessToken.trim() || !tokenEdited)) {
      toast.error('Access Token is required for initial setup');
      return;
    }

    try {
      setSaving(true);

      // Always POST through the API — it verifies with Meta and encrypts
      // the access_token server-side with ENCRYPTION_KEY. Skipping this
      // and writing direct to Supabase stores the token in plaintext,
      // which then fails decryption on every subsequent health check.
      const payload: Record<string, unknown> = {
        phone_number_id: phoneNumberId.trim(),
        waba_id: wabaId.trim() || null,
        verify_token: verifyToken.trim() || null,
        // Optional — only sent when the user filled it in. The server
        // requires it on first save or when changing numbers; for a
        // simple token rotation, leaving it blank skips re-register.
        pin: pin.trim() || null,
        app_id: appId.trim() || null,
        // Blank leaves the stored secret untouched (same contract as the
        // access token) rather than wiping it.
        app_secret: appSecret.trim() || null,
      };

      if (tokenEdited && accessToken !== MASKED_TOKEN && accessToken.trim()) {
        payload.access_token = accessToken.trim();
      } else if (config) {
        // Existing config — reuse stored encrypted token by decrypting on the
        // server. But our POST handler requires an access_token to verify
        // with Meta. If the user didn't change the token, we need to signal
        // that. Simplest: require token re-entry if they're updating.
        toast.error('Please re-enter the Access Token to save changes');
        setSaving(false);
        return;
      }

      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || 'Failed to save configuration');
        setSaving(false);
        return;
      }

      // The route now returns a structured outcome:
      //   * registered=true   → number is live, events will flow
      //   * registered=false  → credentials saved but /register
      //                         failed; UI shows the specific error
      //                         and a retry path. registration_error
      //                         is human-readable from Meta.
      if (data.registered === false && data.registration_error) {
        toast.error(
          `Saved, but Meta couldn't register the number: ${data.registration_error}`,
          { duration: 12000 },
        );
      } else if (data.registration_skipped) {
        // Credentials saved + verified, but /register was skipped
        // because no PIN was supplied (e.g. a Meta test number).
        // Don't claim the number is "Live" — point at the
        // Registration status banner instead.
        toast.success(
          'Credentials saved and verified. Inbound registration was skipped (no PIN) — see Registration status below.',
          { duration: 10000 },
        );
        setPin('');
      } else {
        toast.success(
          data.phone_info?.verified_name
            ? `Live — ${data.phone_info.verified_name} can now receive events.`
            : 'WhatsApp connected. Events will start flowing within a minute.',
        );
        // Clear the PIN so subsequent saves don't accidentally
        // re-register (which would void the active subscription if
        // the PIN became stale).
        setPin('');
        if (data.registered_pin) openPinReveal(data.registered_pin);
      }

      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('Save error:', err);
      toast.error('Failed to save configuration');
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    try {
      setTesting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'GET' });
      const payload = await res.json();

      if (payload.connected) {
        setConnectionStatus('connected');
        setResetReason(null);
        setStatusMessage('');
        toast.success(
          payload.phone_info?.verified_name
            ? `Connected to ${payload.phone_info.verified_name}`
            : 'API connection successful'
        );
      } else {
        setConnectionStatus('disconnected');
        setResetReason(payload.needs_reset ? 'token_corrupted' : payload.reason === 'meta_api_error' ? 'meta_api_error' : null);
        setStatusMessage(payload.message || '');
        toast.error(payload.message || 'API connection failed');
      }
    } catch (err) {
      console.error('Test connection error:', err);
      setConnectionStatus('disconnected');
      toast.error('Connection test failed. Check network and try again.');
    } finally {
      setTesting(false);
    }
  }

  async function handleVerifyRegistration() {
    setVerifyingRegistration(true);
    setRegistrationProbe(null);
    try {
      const res = await fetch('/api/whatsapp/config/verify-registration', {
        method: 'GET',
      });
      const data = (await res.json()) as RegistrationProbe;
      setRegistrationProbe(data);
      if (data.live) {
        toast.success('Number is fully wired — Meta is delivering events.');
      } else {
        toast.error(
          'Number is not fully registered. See the checks below for which step failed.',
          { duration: 8000 },
        );
      }
      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('verify-registration failed:', err);
      toast.error('Could not reach the verification endpoint.');
    } finally {
      setVerifyingRegistration(false);
    }
  }

  async function handleRetryWithPin() {
    if (!/^\d{6}$/.test(retryPin)) {
      toast.error('PIN must be exactly 6 digits.');
      return;
    }
    setRetryingPin(true);
    try {
      const res = await fetch('/api/whatsapp/config/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: retryPin }),
      });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data?.error ?? 'Could not retry registration.');
        return;
      }

      if (data.registered) {
        toast.success('Number registered — inbound messages will now arrive.');
        if (data.registered_pin) openPinReveal(data.registered_pin);
        setRetryPin('');
      } else if (data.registration_error_code === 'pin_mismatch') {
        toast.error("That PIN didn't match either. Double-check it in WhatsApp Manager → Two-step verification.");
      } else {
        toast.error(data.registration_error ?? 'Registration failed. See details below.');
      }

      if (accountId) await fetchConfig(accountId);
    } catch (err) {
      console.error('retry register error:', err);
      toast.error('Could not reach the registration endpoint.');
    } finally {
      setRetryingPin(false);
    }
  }

  async function handleReset() {
    if (!confirm('This will delete the current WhatsApp config so you can re-enter it. Continue?')) {
      return;
    }

    try {
      setResetting(true);
      const res = await fetch('/api/whatsapp/config', { method: 'DELETE' });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || 'Failed to reset configuration');
        return;
      }

      toast.success('Configuration cleared. You can now re-enter your credentials.');
      setConfig(null);
      setPhoneNumberId('');
      setWabaId('');
      setAccessToken('');
      setVerifyToken('');
      setTokenEdited(false);
      setConnectionStatus('disconnected');
      setResetReason(null);
      setStatusMessage('');
    } catch (err) {
      console.error('Reset error:', err);
      toast.error('Failed to reset configuration');
    } finally {
      setResetting(false);
    }
  }

  function handleCopyWebhookUrl() {
    navigator.clipboard.writeText(webhookUrl);
    toast.success('Webhook URL copied to clipboard');
  }

  if (loading) {
    return (
      <section className="animate-in fade-in-50 duration-200">
        <SettingsPanelHead
          title={t("title")}
          description={t("description")}
        />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="size-6 animate-spin text-primary" />
        </div>
      </section>
    );
  }

  const showResetBanner = resetReason === 'token_corrupted';

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t("title")}
        description={t("description")}
      />
      {/* Sized by the panel's own width, not the viewport: the app sidebar
          and the settings rail leave a small desktop with far less room
          than its screen width suggests, so the guide drops below the form
          until there is space for both side by side. */}
      <div className="@container">
      <div className="grid gap-6 @[54rem]:grid-cols-[minmax(0,1fr)_380px]">
      {/* Main config form */}
      <div className="space-y-6">
        {/* Embedded Signup — renders itself as null unless the instance
            has NEXT_PUBLIC_FACEBOOK_APP_ID + NEXT_PUBLIC_META_ES_CONFIG_ID,
            so a self-hoster without Tech Provider approval sees exactly
            the panel they saw before. */}
        <EmbeddedSignupButton
          canEdit={canEdit}
          onConnected={() => {
            if (accountId) void fetchConfig(accountId);
          }}
        />
        {/* The mobile app sends Embedded Signup to the website. */}
        <ConnectOnWebsiteCard
          canEdit={canEdit}
          onReturn={() => {
            if (accountId) void fetchConfig(accountId);
          }}
        />

        {/* How this number got connected. Only worth saying when it
            wasn't the form directly below it. */}
        {config && !isManualConnection && (
          <Alert className="bg-transparent border-emerald-600/50">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="size-4 text-emerald-700 dark:text-emerald-500" />
              <AlertTitle className="mb-0 text-emerald-700 dark:text-emerald-500">
                {connectionType === 'coexistence'
                  ? t('embeddedSignup.badgeCoexistence')
                  : t('embeddedSignup.badgeEmbeddedSignup')}
              </AlertTitle>
            </div>
            <AlertDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              {connectionType === 'coexistence'
                ? t('embeddedSignup.badgeHint')
                : t('embeddedSignup.badgeHintCloudApi')}
            </AlertDescription>
          </Alert>
        )}

        {/* Corrupted-token reset banner */}
        {showResetBanner && (
          <Alert className="bg-amber-950/40 border-amber-600/40">
            <div className="flex items-start gap-3">
              <AlertTriangle className="size-5 text-amber-400 mt-0.5 shrink-0" />
              <div className="flex-1">
                <AlertTitle className="text-amber-200 mb-1">
                  Stored token can&apos;t be decrypted
                </AlertTitle>
                <AlertDescription className="text-amber-100/80 text-sm">
                  {statusMessage}
                </AlertDescription>
                <Button
                  onClick={handleReset}
                  disabled={resetting}
                  size="sm"
                  className="mt-3 bg-amber-600 hover:bg-amber-700 text-white"
                >
                  {resetting ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      {t('resetting')}
                    </>
                  ) : (
                    <>
                      <RotateCcw className="size-4" />
                      {t('resetConfig')}
                    </>
                  )}
                </Button>
              </div>
            </div>
          </Alert>
        )}

        {/* Connection Status */}
        <Alert className="bg-card border-border">
          <div className="flex items-center gap-2">
            {connectionStatus === 'connected' ? (
              <CheckCircle2 className="size-4 text-primary" />
            ) : (
              <XCircle className="size-4 text-red-500" />
            )}
            <AlertTitle className="text-foreground mb-0">
              {connectionStatus === 'connected' ? t('credentialsValid') : t('notConnected')}
            </AlertTitle>
          </div>
          <AlertDescription className="text-muted-foreground">
            {connectionStatus === 'connected'
              ? t('connectedDesc')
              : statusMessage ||
                t('notConnectedDesc')}
          </AlertDescription>
        </Alert>

        {/* Registration Status — the "is it actually live?" check.
            Credentials being valid is necessary but not sufficient;
            without a successful /register call the number won't
            receive inbound events. Surface this dimension separately
            so users don't trust a misleading green banner. */}
        {config && (
          <Alert
            className={
              // No tinted fill on the registered state — the card sits on
              // the panel surface and the border alone carries the status.
              // The green is a darker one so it holds contrast in light
              // mode, where emerald-200/400 washed out against the card.
              isRegistered
                ? 'bg-transparent border-emerald-600/50'
                : 'bg-amber-950/30 border-amber-700/50'
            }
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                {isRegistered ? (
                  <CheckCircle2 className="size-4 text-emerald-700 dark:text-emerald-500" />
                ) : (
                  <AlertTriangle className="size-4 text-amber-400" />
                )}
                <AlertTitle
                  className={
                    'mb-0 ' +
                    (isRegistered
                      ? 'text-emerald-700 dark:text-emerald-500'
                      : 'text-amber-200')
                  }
                >
                  {isRegistered
                    ? t('registered')
                    : t('notRegistered')}
                </AlertTitle>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={handleVerifyRegistration}
                disabled={verifyingRegistration}
                className="border-border bg-transparent text-foreground hover:bg-muted h-7"
              >
                {verifyingRegistration ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Zap className="size-3.5" />
                )}
                {t('verifyWithMeta')}
              </Button>
            </div>
            <AlertDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              {isRegistered ? (
                <span>
                  {t('subscribedSince', {
                    date: config.registered_at
                      ? new Date(config.registered_at).toLocaleString()
                      : t('unknownDate'),
                  })}
                </span>
              ) : lastRegistrationError ? (
                <>
                  {t('lastAttemptFailed')}
                  <span className="text-red-300">
                    &quot;{lastRegistrationError}&quot;
                  </span>
                  . {t('retryHint')}
                </>
              ) : (
                <>{t('noRegistrationHint')}</>
              )}
            </AlertDescription>

            {/* PIN-mismatch retry — the number already has 2FA
                enabled with a PIN this app never set (a re-connect,
                or a number that was registered elsewhere before). No
                amount of retrying with another generated PIN will
                ever work; only the customer knows the real one. */}
            {!isRegistered && lastRegistrationErrorCode === 'pin_mismatch' && (
              <div className="mt-3 rounded border border-amber-700/40 bg-amber-950/20 px-3 py-2.5 space-y-2">
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  {t('pinMismatchHint')}
                </p>
                <div className="flex items-center gap-2">
                  <Input
                    value={retryPin}
                    onChange={(e) =>
                      setRetryPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                    }
                    placeholder={t('pinMismatchPlaceholder')}
                    inputMode="numeric"
                    maxLength={6}
                    className="h-8 max-w-[140px] font-mono tracking-widest"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={retryingPin || retryPin.length !== 6}
                    onClick={handleRetryWithPin}
                    className="h-8 border-border bg-transparent text-foreground hover:bg-muted"
                  >
                    {retryingPin ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : null}
                    {t('pinMismatchSubmit')}
                  </Button>
                </div>
              </div>
            )}

            {registrationProbe && (
              <div className="mt-3 rounded border border-border bg-card/60 px-3 py-2 space-y-1.5 text-[11px]">
                <p className="font-medium text-foreground">
                  {t('diagnosticLastRun')}
                  <span
                    className={
                      registrationProbe.live
                        ? 'text-emerald-700 dark:text-emerald-500'
                        : 'text-amber-400'
                    }
                  >
                    {registrationProbe.live ? t('live') : t('notLive')}
                  </span>
                </p>
                <ul className="space-y-0.5 text-muted-foreground">
                  {Object.entries(registrationProbe.checks).map(([k, v]) => (
                    <li key={k} className="flex items-center gap-1.5">
                      {v === true ? (
                        <CheckCircle2 className="size-3 shrink-0 text-emerald-700 dark:text-emerald-500" />
                      ) : v === false ? (
                        <XCircle className="size-3 text-red-400 shrink-0" />
                      ) : (
                        <span className="size-3 rounded-full border border-border shrink-0" />
                      )}
                      <code className="text-muted-foreground">{k}</code>
                    </li>
                  ))}
                </ul>
                {(registrationProbe.errors ?? []).length > 0 && (
                  <ul className="pt-1 space-y-0.5 text-red-300">
                    {registrationProbe.errors?.map((e, i) => (
                      <li key={i}>• {e}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Alert>
        )}

        {/* Manual credentials.

            When Embedded Signup is configured these collapse behind a
            disclosure: still the full escape hatch (a Meta test number,
            a number the popup won't offer, re-pasting a rotated token),
            just no longer the first thing a customer is asked to do.
            Without Embedded Signup they render exactly as before. */}
        {embeddedSignupAvailable ? (
          <Accordion>
            <AccordionItem className="border-border">
              <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                {t('embeddedSignup.manualFallback')}
              </AccordionTrigger>
              <AccordionContent>
                <div className="space-y-6 pt-2">
            {/* API Credentials */}
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">{t('apiCredentialsTitle')}</CardTitle>
                <CardDescription className="text-muted-foreground">
                  {t('apiCredentialsDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('phoneNumberId')}</Label>
                  <Input
                    placeholder="e.g. 100234567890123"
                    value={phoneNumberId}
                    onChange={(e) => setPhoneNumberId(e.target.value)}
                    disabled={!canEdit}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                </div>

                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('wabaId')}</Label>
                  <Input
                    placeholder="e.g. 100234567890456"
                    value={wabaId}
                    onChange={(e) => setWabaId(e.target.value)}
                    disabled={!canEdit}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                </div>

                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('accessToken')}</Label>
                  <div className="relative">
                    <Input
                      type={showToken ? 'text' : 'password'}
                      placeholder={t('accessTokenPlaceholder')}
                      value={accessToken}
                      onChange={(e) => {
                        setAccessToken(e.target.value);
                        setTokenEdited(true);
                      }}
                      onFocus={() => {
                        if (accessToken === MASKED_TOKEN) {
                          setAccessToken('');
                          setTokenEdited(true);
                        }
                      }}
                      disabled={!canEdit}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowToken(!showToken)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                  {config && !tokenEdited && (
                    <p className="text-xs text-muted-foreground">
                      {t('tokenHidden')}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('webhookVerifyToken')}</Label>
                  <Input
                    placeholder={t('webhookVerifyTokenPlaceholder')}
                    value={verifyToken}
                    onChange={(e) => setVerifyToken(e.target.value)}
                    disabled={!canEdit}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('webhookVerifyTokenHint')}
                  </p>
                </div>

                {isManualConnection && (
                  <div className="space-y-2">
                    <Label className="text-muted-foreground">
                      {t('twoStepPin')}
                      <span className="ml-1 text-muted-foreground">{t('optional')}</span>
                    </Label>
                    <Input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      placeholder={t('pinPlaceholder')}
                      value={pin}
                      onChange={(e) =>
                        setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                      }
                      disabled={!canEdit}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground tracking-widest"
                    />
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      <span>{t('pinHint')}</span>
                    </p>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Webhook URL */}
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">{t('webhookTitle')}</CardTitle>
                <CardDescription className="text-muted-foreground">
                  {t('webhookDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('webhookUrl')}</Label>
                  <div className="flex gap-2">
                    <Input
                      readOnly
                      value={webhookUrl}
                      className="bg-muted border-border text-muted-foreground font-mono text-sm"
                    />
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={handleCopyWebhookUrl}
                      className="shrink-0 border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                    >
                      <Copy className="size-4" />
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Meta app credentials — sits directly under the webhook card
                because that's what they're for: the App Secret is the key
                Meta signs every webhook delivery with, so an inbound event
                can't be trusted (or accepted) without it. Previously these
                were env vars only, which meant no self-hoster could finish
                setup from the UI. See migration 041. */}
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">{t('metaAppTitle')}</CardTitle>
                <CardDescription className="text-muted-foreground">
                  {t('metaAppDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('appId')}</Label>
                  <Input
                    placeholder="e.g. 123456789012345"
                    value={appId}
                    onChange={(e) => setAppId(e.target.value)}
                    disabled={!canEdit}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                  <p className="text-xs text-muted-foreground">{t('appIdHint')}</p>
                </div>

                <div className="space-y-2">
                  <Label className="text-muted-foreground">{t('appSecret')}</Label>
                  <div className="relative">
                    <Input
                      type={showAppSecret ? 'text' : 'password'}
                      placeholder={
                        hasStoredAppSecret
                          ? t('appSecretStoredPlaceholder')
                          : t('appSecretPlaceholder')
                      }
                      value={appSecret}
                      onChange={(e) => setAppSecret(e.target.value)}
                      disabled={!canEdit}
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowAppSecret(!showAppSecret)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {showAppSecret ? (
                        <EyeOff className="size-4" />
                      ) : (
                        <Eye className="size-4" />
                      )}
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {hasStoredAppSecret ? t('appSecretStoredHint') : t('appSecretHint')}
                  </p>
                </div>
              </CardContent>
            </Card>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : (
          <>
        {/* API Credentials */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('apiCredentialsTitle')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('apiCredentialsDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('phoneNumberId')}</Label>
              <Input
                placeholder="e.g. 100234567890123"
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
                disabled={!canEdit}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('wabaId')}</Label>
              <Input
                placeholder="e.g. 100234567890456"
                value={wabaId}
                onChange={(e) => setWabaId(e.target.value)}
                disabled={!canEdit}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('accessToken')}</Label>
              <div className="relative">
                <Input
                  type={showToken ? 'text' : 'password'}
                  placeholder={t('accessTokenPlaceholder')}
                  value={accessToken}
                  onChange={(e) => {
                    setAccessToken(e.target.value);
                    setTokenEdited(true);
                  }}
                  onFocus={() => {
                    if (accessToken === MASKED_TOKEN) {
                      setAccessToken('');
                      setTokenEdited(true);
                    }
                  }}
                  disabled={!canEdit}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowToken(!showToken)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {config && !tokenEdited && (
                <p className="text-xs text-muted-foreground">
                  {t('tokenHidden')}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('webhookVerifyToken')}</Label>
              <Input
                placeholder={t('webhookVerifyTokenPlaceholder')}
                value={verifyToken}
                onChange={(e) => setVerifyToken(e.target.value)}
                disabled={!canEdit}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
              <p className="text-xs text-muted-foreground">
                {t('webhookVerifyTokenHint')}
              </p>
            </div>

            {isManualConnection && (
              <div className="space-y-2">
                <Label className="text-muted-foreground">
                  {t('twoStepPin')}
                  <span className="ml-1 text-muted-foreground">{t('optional')}</span>
                </Label>
                <Input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder={t('pinPlaceholder')}
                  value={pin}
                  onChange={(e) =>
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  disabled={!canEdit}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground tracking-widest"
                />
                <p className="text-xs text-muted-foreground leading-relaxed">
                  <span>{t('pinHint')}</span>
                </p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Webhook URL */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('webhookTitle')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('webhookDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('webhookUrl')}</Label>
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={webhookUrl}
                  className="bg-muted border-border text-muted-foreground font-mono text-sm"
                />
                <Button
                  variant="outline"
                  size="icon"
                  onClick={handleCopyWebhookUrl}
                  className="shrink-0 border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  <Copy className="size-4" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Meta app credentials — sits directly under the webhook card
            because that's what they're for: the App Secret is the key
            Meta signs every webhook delivery with, so an inbound event
            can't be trusted (or accepted) without it. Previously these
            were env vars only, which meant no self-hoster could finish
            setup from the UI. See migration 041. */}
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground">{t('metaAppTitle')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('metaAppDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('appId')}</Label>
              <Input
                placeholder="e.g. 123456789012345"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                disabled={!canEdit}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
              <p className="text-xs text-muted-foreground">{t('appIdHint')}</p>
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('appSecret')}</Label>
              <div className="relative">
                <Input
                  type={showAppSecret ? 'text' : 'password'}
                  placeholder={
                    hasStoredAppSecret
                      ? t('appSecretStoredPlaceholder')
                      : t('appSecretPlaceholder')
                  }
                  value={appSecret}
                  onChange={(e) => setAppSecret(e.target.value)}
                  disabled={!canEdit}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowAppSecret(!showAppSecret)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showAppSecret ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  )}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">
                {hasStoredAppSecret ? t('appSecretStoredHint') : t('appSecretHint')}
              </p>
            </div>
          </CardContent>
        </Card>
          </>
        )}

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-3">
          {canEdit && (
          <Button
            onClick={handleSave}
            disabled={saving}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('saving')}
              </>
            ) : (
              t('saveConfig')
            )}
          </Button>
          )}
          <Button
            variant="outline"
            onClick={handleTestConnection}
            disabled={testing || !config}
            className="border-border text-muted-foreground hover:text-foreground hover:bg-muted"
          >
            {testing ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('testing')}
              </>
            ) : (
              <>
                <Zap className="size-4" />
                {t('testConnection')}
              </>
            )}
          </Button>
          {config && canEdit && (
            <Button
              variant="outline"
              onClick={handleReset}
              disabled={resetting}
              className="border-red-900 text-red-400 hover:text-red-300 hover:bg-red-950/40"
            >
              {resetting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('resetting')}
                </>
              ) : (
                <>
                  <RotateCcw className="size-4" />
                  {t('resetConfig')}
                </>
              )}
            </Button>
          )}
        </div>

        {!canEdit && (
          <p className="text-xs text-muted-foreground">
            {t('readOnly')}
          </p>
        )}
      </div>

      {/* Setup Instructions Sidebar */}
      <div>
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground text-base">{t('setupInstructions')}</CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('setupInstructionsDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Accordion>
              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">1</span>
                    {t('step1')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step1_1')}</li>
                    <li>{t('step1_2')}</li>
                    <li>{t('step1_3')}</li>
                    <li>{t('step1_4')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">2</span>
                    {t('step2')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step2_1')}</li>
                    <li>{t('step2_2')}</li>
                    <li>{t('step2_3')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">3</span>
                    {t('step3')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step3_1')}</li>
                    <li>{t.rich('step3_2', SETUP_TAGS)}</li>
                    <li>{t.rich('step3_3', SETUP_TAGS)}</li>
                    <li>{t.rich('step3_4', SETUP_TAGS)}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem className="border-border">
                <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                  <span className="flex items-center gap-2">
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">4</span>
                    {t('step4')}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <ol className="list-decimal list-inside space-y-1 text-sm">
                    <li>{t('step4_1')}</li>
                    <li>{t('step4_2')}</li>
                    <li>{t.rich('step4_3', SETUP_TAGS)}</li>
                    <li>{t.rich('step4_4', SETUP_TAGS)}</li>
                    <li>{t('step4_5')}</li>
                  </ol>
                </AccordionContent>
              </AccordionItem>
            </Accordion>

            <div className="mt-4 pt-4 border-t border-border">
              <a
                href="https://developers.facebook.com/docs/whatsapp/cloud-api/get-started"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm text-primary hover:text-primary/80 transition-colors"
              >
                <ExternalLink className="size-3.5" />
                {t('metaDocs')}
              </a>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
    </div>

    {/* One-time PIN confirmation — shown after ANY successful
        /register in this panel (manual save or retry-with-pin), even
        when the customer just typed the PIN themselves. The point
        isn't secrecy, it's that nothing in this app will show it
        again after this dialog closes — same rationale and same
        pattern as Embedded Signup's own reveal dialog. Backdrop/
        Escape can still dismiss it; the checkbox only gates the
        primary Close button. */}
    <Dialog
      open={revealedPin !== null}
      onOpenChange={(open) => {
        if (!open) setRevealedPin(null);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-amber-500">
            <ShieldAlert className="size-5 shrink-0" />
            Save this PIN before you close this window
          </DialogTitle>
          <DialogDescription>
            This is the two-step verification PIN now set for this number&apos;s inbound message registration.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2 rounded-md border border-amber-600/40 bg-amber-950/20 px-4 py-3">
          <span className="flex-1 text-center font-mono text-2xl tracking-[0.4em] text-foreground">
            {revealedPin}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={copyRevealedPin}
            className="shrink-0"
          >
            {pinCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {pinCopied ? 'Copied' : 'Copy'}
          </Button>
        </div>

        <p className="text-xs text-amber-500/90 leading-relaxed">
          This PIN is shown only once, right now. It is not saved anywhere in this app and there is no way to view it again later — write it down or copy it somewhere safe before closing this dialog.
        </p>

        <label className="flex items-start gap-2 text-sm text-muted-foreground">
          <Checkbox
            checked={pinSavedAck}
            onCheckedChange={(checked) => setPinSavedAck(checked === true)}
            className="mt-0.5"
          />
          I&apos;ve saved this PIN somewhere safe.
        </label>

        <DialogFooter>
          <Button
            type="button"
            disabled={!pinSavedAck}
            onClick={() => setRevealedPin(null)}
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </section>
  );
}
