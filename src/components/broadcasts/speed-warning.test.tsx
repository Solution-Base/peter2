import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';

import en from '../../../messages/en.json';
import id from '../../../messages/id.json';
import ko from '../../../messages/ko.json';
import { SendSpeedWarning, SpeedSettingWarning } from './speed-warning';

function render(node: ReactNode, locale = 'en') {
  const messages = { en, id, ko }[locale]!;
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  );
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

describe('SpeedSettingWarning', () => {
  it('says nothing at 10 per second or less', () => {
    expect(render(<SpeedSettingWarning id="w" speed={10} />)).toBe('');
  });

  it('explains a high speed with numbers for 1,000 contacts', () => {
    expect(render(<SpeedSettingWarning id="w" speed={30} />)).toBe(
      'High speed: check each broadcast before you send it ' +
        "Sent messages can't be taken back. At 30 per second, 1,000 " +
        'contacts get a broadcast in about 34 seconds, and about 120 more ' +
        'messages can still go out after you press Stop.'
    );
  });

  it.each(['id', 'ko'])('has the text in %s', (locale) => {
    const text = render(<SpeedSettingWarning id="w" speed={30} />, locale);
    expect(text).toContain('30');
    expect(text).toContain('120');
    expect(text).not.toMatch(/BroadcastSpeed\./);
  });
});

describe('SendSpeedWarning', () => {
  it('keeps the plain note at a normal or unknown speed', () => {
    expect(
      render(<SendSpeedWarning speed={2} count={500} fallback="Plain note" />)
    ).toBe('Plain note');
    expect(
      render(
        <SendSpeedWarning speed={null} count={500} fallback="Plain note" />
      )
    ).toBe('Plain note');
  });

  it('gives the time for these recipients and links to the setting', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SendSpeedWarning speed={80} count={5000} fallback="Plain note" />
      </NextIntlClientProvider>
    );
    expect(html).toContain('href="/settings?tab=broadcasts"');
    expect(html).toContain('target="_blank"');
    expect(
      render(<SendSpeedWarning speed={80} count={5000} fallback="x" />)
    ).toBe(
      'High speed: check each broadcast before you send it At 80 messages ' +
        'per second, these 5,000 messages go out in about 63 seconds. ' +
        "Sent messages can't be taken back, and about 320 more can still " +
        'go out after you press Stop. Change the speed in Settings ' +
        '(opens in a new tab)'
    );
  });

  it('never counts more after Stop than there are messages', () => {
    expect(
      render(<SendSpeedWarning speed={80} count={1} fallback="x" />)
    ).toContain('this message goes out in about 1 second');
    expect(
      render(<SendSpeedWarning speed={80} count={1} fallback="x" />)
    ).toContain('about 1 more can still');
  });
});
