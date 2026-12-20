'use client';

import {
  AlertTriangle,
  ArrowLeft,
  CheckCheck,
  Copy,
  ExternalLink,
  FileIcon,
  ImageIcon,
  Phone,
  Reply,
  User,
  type LucideIcon,
} from 'lucide-react';
import { format } from 'date-fns';
import { useTranslations } from 'next-intl';

import { FormattedText } from '@/components/inbox/formatted-text';
import { renderTemplateBody } from '@/lib/whatsapp/broadcast-message';
import type { MessageTemplate, TemplateButton } from '@/types';
import {
  useWhatsAppProfile,
  type WhatsAppProfile,
} from '@/hooks/use-whatsapp-profile';

const buttonIcons: Record<TemplateButton['type'], LucideIcon> = {
  QUICK_REPLY: Reply,
  URL: ExternalLink,
  PHONE_NUMBER: Phone,
  COPY_CODE: Copy,
};

interface Props {
  template: Pick<
    MessageTemplate,
    | 'header_type'
    | 'header_content'
    | 'header_media_url'
    | 'footer_text'
    | 'buttons'
  >;
  /** Body with variables already substituted. */
  bodyText: string;
  headerText?: string;
  /** Media header link, when one was set for this broadcast. */
  mediaUrl?: string;
  /** Render WhatsApp formatting (*bold*, _italic_…) in the body. Default on. */
  formatted?: boolean;
  /** Show who the message comes from, as customers see it. Default on. */
  showSender?: boolean;
}

/**
 * The chat's top bar as the customer sees it: the profile photo, and the
 * display name once Meta approved it, otherwise the number.
 */
export function SenderHeader({ profile }: { profile: WhatsAppProfile }) {
  const t = useTranslations('Broadcasts.sender');
  const nameShown = profile.nameShown !== false && Boolean(profile.displayName);
  const title = nameShown
    ? profile.displayName
    : profile.phone || profile.name || '';
  return (
    <div className="flex items-center gap-2.5 bg-[#008069] px-3 py-2 text-white dark:bg-[#202C33] dark:text-[#E9EDEF]">
      <ArrowLeft className="size-4 shrink-0" aria-hidden />
      {profile.avatarUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={profile.avatarUrl}
          alt=""
          className="size-8 shrink-0 rounded-full object-cover"
        />
      ) : (
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-white/25">
          <User className="size-4" aria-hidden />
        </span>
      )}
      <p className="min-w-0 truncate text-sm font-medium" title={title ?? ''}>
        <span className="sr-only">{t('from')} </span>
        {title}
      </p>
    </div>
  );
}

/** Why customers see the number instead of the name. Nothing when they see the name. */
export function SenderNameNote({ profile }: { profile: WhatsAppProfile }) {
  const t = useTranslations('Broadcasts.sender');
  if (profile.nameShown !== false) return null;
  const pending = profile.nameStatus === 'PENDING_REVIEW';
  return (
    <p className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">
      <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden />
      {profile.displayName
        ? t(pending ? 'pending' : 'notApproved', { name: profile.displayName })
        : t('noName')}
    </p>
  );
}

// WhatsApp's own surface colours (see step 3), not app tokens.
export function BroadcastMessagePreview({
  template,
  bodyText,
  headerText,
  mediaUrl,
  formatted = true,
  showSender = true,
}: Props) {
  const { profile } = useWhatsAppProfile();
  const sender = showSender ? profile : null;
  const headerType = template.header_type;
  const imageSrc =
    headerType === 'image' ? mediaUrl || template.header_media_url : undefined;

  return (
    <div className="min-w-0 space-y-2">
      <div className="min-w-0 overflow-hidden rounded-lg bg-[#EFEAE2] dark:bg-[#0B141A]">
        {sender && <SenderHeader profile={sender} />}
        <div className="p-4">
          <div className="ml-auto w-full max-w-sm">
            <div className="rounded-lg rounded-tr-sm bg-[#D9FDD3] px-3 py-2 shadow-sm dark:bg-[#005C4B]">
              {headerType === 'text' && template.header_content && (
                <p className="mb-1 text-sm font-semibold break-words text-[#111B21] dark:text-[#E9EDEF]">
                  {headerText === undefined
                    ? template.header_content
                    : renderTemplateBody(template.header_content, [headerText])}
                </p>
              )}
              {headerType &&
                headerType !== 'text' &&
                (imageSrc ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={imageSrc}
                    alt=""
                    className="mb-1.5 h-auto max-h-80 w-auto max-w-full rounded-md object-contain"
                  />
                ) : (
                  <div className="mb-1.5 flex h-20 items-center justify-center rounded-md bg-black/10 text-[#667781] dark:bg-white/10 dark:text-[#E9EDEF]/60">
                    {headerType === 'image' ? (
                      <ImageIcon className="h-6 w-6" />
                    ) : (
                      <FileIcon className="h-6 w-6" />
                    )}
                  </div>
                ))}
              <p className="text-sm break-words whitespace-pre-wrap text-[#111B21] dark:text-[#E9EDEF]">
                {formatted ? <FormattedText text={bodyText} /> : bodyText}
              </p>
              {template.footer_text && (
                <p className="mt-1 text-xs break-words text-[#667781] dark:text-[#E9EDEF]/60">
                  {template.footer_text}
                </p>
              )}
              <div className="mt-1 flex items-center justify-end gap-1">
                <span className="text-[10px] text-[#667781] dark:text-[#E9EDEF]/60">
                  {format(new Date(), 'HH:mm')}
                </span>
                <CheckCheck className="h-3 w-3 text-[#53BDEB]" />
              </div>
            </div>
            {template.buttons && template.buttons.length > 0 && (
              <div className="mt-1 flex flex-col gap-1">
                {template.buttons.map((button, i) => {
                  const Icon = buttonIcons[button.type];
                  return (
                    <div
                      key={i}
                      className="flex items-center justify-center gap-1.5 rounded-lg bg-[#D9FDD3] px-3 py-1.5 text-center text-sm font-medium text-[#00608A] shadow-sm dark:bg-[#005C4B] dark:text-[#53BDEB]"
                    >
                      {Icon && (
                        <Icon className="size-3.5 shrink-0" aria-hidden />
                      )}
                      <span className="min-w-0 wrap-anywhere">
                        {button.text}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
      {sender && <SenderNameNote profile={sender} />}
    </div>
  );
}
