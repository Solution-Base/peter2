import { describe, expect, it } from 'vitest';
import { resolveLocale } from './mobile-locale';

describe('resolveLocale', () => {
  it('uses the saved choice first', () => {
    expect(resolveLocale('ko', 'id')).toBe('ko');
  });

  it('falls back to the deployment default, then English', () => {
    expect(resolveLocale(undefined, 'id')).toBe('id');
    expect(resolveLocale('xx', 'id')).toBe('id');
    expect(resolveLocale('xx', 'yy')).toBe('en');
    expect(resolveLocale(undefined, undefined)).toBe('en');
  });
});
