import { describe, expect, it } from 'vitest';
import { needsMediaLoader } from './use-media-src';

describe('needsMediaLoader', () => {
  const proxy = '/api/whatsapp/media/123';

  it('loads proxy images through the cache on the web and in the app', () => {
    expect(needsMediaLoader(proxy, 'always', false)).toBe(true);
    expect(needsMediaLoader(proxy, 'always', true)).toBe(true);
  });

  it('loads proxy video and audio through the cache only in the app', () => {
    expect(needsMediaLoader(proxy, 'app-only', false)).toBe(false);
    expect(needsMediaLoader(proxy, 'app-only', true)).toBe(true);
  });

  it.each([
    'https://cdn.example.com/a.jpg',
    'blob:https://x/1',
    '/api/other',
    null,
    undefined,
    '',
  ])('uses %s as it is', (url) => {
    expect(needsMediaLoader(url, 'always', true)).toBe(false);
  });
});
