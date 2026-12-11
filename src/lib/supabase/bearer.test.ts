import { describe, expect, it } from 'vitest';
import { bearerAccessToken } from './bearer';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl';

describe('bearerAccessToken', () => {
  it('reads a Supabase access token', () => {
    expect(bearerAccessToken(`Bearer ${JWT}`)).toBe(JWT);
    expect(bearerAccessToken(`bearer ${JWT}`)).toBe(JWT);
  });

  it.each([
    [null],
    [''],
    [JWT],
    ['Bearer'],
    ['Bearer wacrm_live_abc123'],
    ['Basic dXNlcjpwYXNz'],
    ['Bearer a.b'],
    [`Bearer ${JWT} extra`],
  ])('ignores %s', (header) => {
    expect(bearerAccessToken(header)).toBeNull();
  });
});
