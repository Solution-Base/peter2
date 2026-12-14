import { describe, expect, it } from 'vitest';

import { safeNextPath } from './next-path';

describe('safeNextPath', () => {
  it.each(['/connect?client_name=Ekklesia&state=x', '/connect', '/templates?new=1&name=a'])('keeps %s', (path) => {
    expect(safeNextPath(path)).toBe(path);
  });

  it.each([
    null,
    '',
    'https://evil.test/connect',
    '//evil.test/connect',
    '/\\evil.test',
    '/inbox',
    '/connect/../inbox',
    '/connectx',
    '/connect#frag',
  ])('drops %s', (path) => {
    expect(safeNextPath(path)).toBeNull();
  });
});
