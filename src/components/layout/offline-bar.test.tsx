import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import id from '../../../messages/id.json';
import ko from '../../../messages/ko.json';
import { OfflineNotice } from './offline-bar';

const decode = (html: string) => html.replace(/&#x27;/g, "'");

describe('OfflineNotice', () => {
  it.each([
    ['en', en],
    ['id', id],
    ['ko', ko],
  ] as const)(
    'says it is offline and offers a retry in %s',
    (locale, messages) => {
      const html = decode(
        renderToStaticMarkup(
          <NextIntlClientProvider locale={locale} messages={messages}>
            <OfflineNotice onRetry={() => {}} />
          </NextIntlClientProvider>
        )
      );
      expect(html).toContain('role="status"');
      expect(html).toContain(messages.Offline.notice);
      expect(html).toContain(messages.Offline.retry);
    }
  );
});
