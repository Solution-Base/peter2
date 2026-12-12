import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import id from '../../../messages/id.json';
import ko from '../../../messages/ko.json';

const state = vi.hoisted(() => ({ app: true, site: true }));

vi.mock('@/lib/mobile/config', () => ({
  API_BASE_URL: 'https://crm.example.com',
  get IS_MOBILE_APP() {
    return state.app;
  },
}));
vi.mock('./embedded-signup-button', () => ({
  isEmbeddedSignupOnWebsite: () => state.site,
}));

const { ConnectOnWebsiteCard, WEBSITE_WHATSAPP_SETTINGS } =
  await import('./connect-on-website');

const decode = (html: string) => html.replace(/&#x27;/g, "'");

function render(canEdit = true, messages: typeof en = en, locale = 'en') {
  return decode(
    renderToStaticMarkup(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ConnectOnWebsiteCard canEdit={canEdit} onReturn={() => {}} />
      </NextIntlClientProvider>
    )
  );
}

describe('ConnectOnWebsiteCard', () => {
  it('opens the website settings page for WhatsApp', () => {
    expect(WEBSITE_WHATSAPP_SETTINGS).toBe(
      'https://crm.example.com/settings?tab=whatsapp'
    );
  });

  it.each([
    ['en', en],
    ['id', id],
    ['ko', ko],
  ] as const)('shows the card in %s', (locale, messages) => {
    const html = render(true, messages as typeof en, locale);
    const t = messages.Settings.whatsapp.embeddedSignup;
    expect(html).toContain(t.title);
    expect(html).toContain(t.websiteDescription);
    expect(html).toContain(t.websiteButton);
    expect(t.websiteOpenFailed).toBeTruthy();
  });

  it('turns the button off for people who cannot edit settings', () => {
    expect(render(false)).toMatch(/<button[^>]*\sdisabled=""/);
    expect(render(true)).not.toMatch(/<button[^>]*\sdisabled=""/);
  });

  it('shows nothing on the website, or when the site has no Facebook sign-up', () => {
    state.app = false;
    expect(render()).toBe('');
    state.app = true;
    state.site = false;
    expect(render()).toBe('');
    state.site = true;
  });
});
