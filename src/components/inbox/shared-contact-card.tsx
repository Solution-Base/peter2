'use client';

import { useMemo, useState } from 'react';
import { Copy, Mail, UserPlus, UserRound } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ContactForm } from '@/components/contacts/contact-form';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import {
  sharedContactNumber,
  type SharedContact,
} from '@/lib/whatsapp/shared-contacts';

/**
 * A contact card the customer shared, shown the way WhatsApp shows it:
 * the name, numbers and emails, with a button to save it to Contacts.
 */
export function SharedContactCards({
  cards,
  onPrimary = false,
}: {
  cards: SharedContact[];
  /** True inside our own (primary-coloured) bubble. */
  onPrimary?: boolean;
}) {
  return (
    <div className="flex min-w-56 flex-col gap-2">
      {cards.map((card, index) => (
        <SharedContactCard key={index} card={card} onPrimary={onPrimary} />
      ))}
    </div>
  );
}

function SharedContactCard({
  card,
  onPrimary,
}: {
  card: SharedContact;
  onPrimary: boolean;
}) {
  const t = useTranslations('Inbox.sharedContact');
  const canSave = useCan('send-messages');
  const [saving, setSaving] = useState(false);
  const muted = onPrimary
    ? 'text-primary-foreground/70'
    : 'text-muted-foreground';

  const initial = useMemo(
    () => ({
      name: card.name,
      phone: card.phones[0] ? sharedContactNumber(card.phones[0]) : '',
      email: card.emails[0]?.email,
      company: card.company,
    }),
    [card]
  );
  const subtitle = [card.title, card.company].filter(Boolean).join(' · ');

  async function copy(number: string) {
    try {
      await navigator.clipboard.writeText(number);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  return (
    <div
      className={cn(
        'rounded-md border p-2',
        onPrimary ? 'border-primary-foreground/30' : 'border-border'
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-full',
            onPrimary ? 'bg-primary-foreground/20' : 'bg-muted'
          )}
        >
          <UserRound className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{card.name}</p>
          {subtitle && (
            <p className={cn('truncate text-xs', muted)}>{subtitle}</p>
          )}
        </div>
      </div>

      {card.phones.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1">
          {card.phones.map((phone, index) => {
            const number = sharedContactNumber(phone);
            return (
              <li key={index} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate tabular-nums">
                    {phone.phone}
                  </span>
                  {(phone.type || !phone.wa_id) && (
                    <span className={cn('block text-xs', muted)}>
                      {[phone.type, phone.wa_id ? null : t('notOnWhatsApp')]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 shrink-0"
                  title={t('copyNumber')}
                  aria-label={t('copyNumberOf', { number })}
                  onClick={() => void copy(number)}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {card.emails.length > 0 && (
        <ul className="mt-1 flex flex-col gap-1">
          {card.emails.map((email, index) => (
            <li key={index} className="flex items-center gap-2 text-sm">
              <Mail className={cn('h-3.5 w-3.5 shrink-0', muted)} />
              <a
                href={`mailto:${email.email}`}
                className="truncate underline-offset-2 hover:underline"
              >
                {email.email}
              </a>
            </li>
          ))}
        </ul>
      )}

      {canSave && card.phones.length > 0 && (
        <>
          <Button
            type="button"
            variant={onPrimary ? 'secondary' : 'outline'}
            size="sm"
            className="mt-2 w-full"
            onClick={() => setSaving(true)}
          >
            <UserPlus className="h-4 w-4" />
            {t('save')}
          </Button>
          {saving && (
            <ContactForm
              open={saving}
              onOpenChange={setSaving}
              initial={initial}
              onSaved={() => setSaving(false)}
            />
          )}
        </>
      )}
    </div>
  );
}
