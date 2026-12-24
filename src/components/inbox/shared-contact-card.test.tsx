import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import { SharedContactCards } from './shared-contact-card';
import { parseSharedContacts } from '@/lib/whatsapp/shared-contacts';

const can = vi.hoisted(() => ({ value: true }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => can.value }));
vi.mock('@/components/contacts/contact-form', () => ({
  ContactForm: () => null,
}));

const cards = parseSharedContacts([
  {
    name: { formatted_name: 'Jane Doe' },
    org: { company: 'Acme', title: 'Manager' },
    phones: [
      { phone: '+1 (940) 555-1234', wa_id: '19405551234', type: 'CELL' },
      { phone: '+1 650 555 0000', type: 'WORK' },
    ],
    emails: [{ email: 'jane@example.com' }],
  },
]);

function render() {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SharedContactCards cards={cards} />
    </NextIntlClientProvider>
  );
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('shared contact card', () => {
  it('shows the name, company, numbers and email', () => {
    const shown = text(render());
    expect(shown).toContain('Jane Doe');
    expect(shown).toContain('Manager · Acme');
    expect(shown).toContain('+1 (940) 555-1234 CELL');
    expect(shown).toContain('+1 650 555 0000 WORK · Not on WhatsApp');
    expect(shown).toContain('jane@example.com');
    expect(shown).toContain('Save contact');
  });

  it('labels each copy button with its number', () => {
    const html = render();
    expect(html).toContain('aria-label="Copy +19405551234"');
    expect(html).toContain('aria-label="Copy +1 650 555 0000"');
  });

  it('offers Save contact only to people who can add contacts', () => {
    can.value = false;
    expect(text(render())).not.toContain('Save contact');
    can.value = true;
  });
});
