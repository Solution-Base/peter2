import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';

import en from '../../../messages/en.json';
import { SenderHeader, SenderNameNote } from './message-preview';
import type { WhatsAppProfile } from '@/hooks/use-whatsapp-profile';

function render(node: ReactNode) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const base: WhatsAppProfile = {
  name: 'Toko Maju',
  displayName: 'Toko Maju',
  phone: '+62 812-3456-7890',
  avatarUrl: 'https://example.com/a.jpg',
};

describe('sender header on message previews', () => {
  it('shows the approved display name and the profile photo', () => {
    const profile = { ...base, nameStatus: 'APPROVED', nameShown: true };
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SenderHeader profile={profile} />
      </NextIntlClientProvider>
    );
    expect(html).toContain('src="https://example.com/a.jpg"');
    expect(render(<SenderHeader profile={profile} />)).toBe('From Toko Maju');
    expect(render(<SenderNameNote profile={profile} />)).toBe('');
  });

  it('shows the number while the name is in review, and says why', () => {
    const profile = { ...base, nameStatus: 'PENDING_REVIEW', nameShown: false };
    expect(render(<SenderHeader profile={profile} />)).toBe('From +62 812-3456-7890');
    expect(render(<SenderNameNote profile={profile} />)).toBe(
      'Your display name “Toko Maju” is still in review with Meta, so customers see your number instead.'
    );
  });

  it('says a declined name is not approved', () => {
    const profile = { ...base, nameStatus: 'DECLINED', nameShown: false };
    expect(render(<SenderNameNote profile={profile} />)).toContain("isn't approved by Meta");
  });

  it('keeps showing the name when Meta did not say', () => {
    const profile = { ...base, nameStatus: null, nameShown: null };
    expect(render(<SenderHeader profile={profile} />)).toBe('From Toko Maju');
    expect(render(<SenderNameNote profile={profile} />)).toBe('');
  });
});
