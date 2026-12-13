'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { API_BASE_URL, IS_MOBILE_APP } from '@/lib/mobile/config';
import { isEmbeddedSignupOnWebsite } from './embedded-signup-button';

export const WEBSITE_WHATSAPP_SETTINGS = `${API_BASE_URL}/settings?tab=whatsapp`;

/**
 * The mobile app's stand-in for "Connect with Facebook". Facebook's
 * sign-up can't run inside the app, so this opens the website's
 * WhatsApp settings in the phone's browser window, and reloads the
 * connection once the person closes it and is back in the app.
 */
export function ConnectOnWebsiteCard({
  canEdit,
  onReturn,
}: {
  canEdit: boolean;
  onReturn: () => void;
}) {
  const t = useTranslations('Settings.whatsapp.embeddedSignup');
  const [opening, setOpening] = useState(false);
  const onReturnRef = useRef(onReturn);
  const openedRef = useRef(false);

  useEffect(() => {
    onReturnRef.current = onReturn;
  }, [onReturn]);

  useEffect(() => {
    if (!IS_MOBILE_APP) return;
    const back = () => {
      if (!openedRef.current) return;
      openedRef.current = false;
      onReturnRef.current();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') back();
    };
    document.addEventListener('visibilitychange', onVisible);
    let removeListener: (() => void) | undefined;
    let unmounted = false;
    void import('@capacitor/browser')
      .then(({ Browser }) => Browser.addListener('browserFinished', back))
      .then((handle) => {
        if (unmounted) void handle.remove();
        else removeListener = () => void handle.remove();
      })
      .catch(() => {});
    return () => {
      unmounted = true;
      document.removeEventListener('visibilitychange', onVisible);
      removeListener?.();
    };
  }, []);

  if (!IS_MOBILE_APP || !isEmbeddedSignupOnWebsite()) return null;

  async function open() {
    setOpening(true);
    openedRef.current = true;
    try {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url: WEBSITE_WHATSAPP_SETTINGS });
    } catch {
      openedRef.current = false;
      toast.error(t('websiteOpenFailed'));
    } finally {
      setOpening(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-foreground">{t('title')}</CardTitle>
        <CardDescription className="text-muted-foreground">
          {t('websiteDescription')}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button
          type="button"
          className="h-auto min-h-12 px-4 py-2 whitespace-normal md:min-h-9"
          disabled={!canEdit || opening}
          onClick={open}
        >
          {opening ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <ExternalLink className="size-4" aria-hidden="true" />
          )}
          {t('websiteButton')}
        </Button>
      </CardContent>
    </Card>
  );
}
