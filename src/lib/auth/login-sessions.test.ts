import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describeUserAgent, endLoginSession } from './login-sessions';

describe('describeUserAgent', () => {
  it.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      { browser: 'Chrome', os: 'Windows', mobile: false },
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      { browser: 'Edge', os: 'Windows', mobile: false },
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      { browser: 'Safari', os: 'macOS', mobile: false },
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
      { browser: 'Chrome', os: 'iOS', mobile: true },
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0 Mobile Safari/537.36',
      { browser: 'Samsung Internet', os: 'Android', mobile: true },
    ],
    [
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      { browser: 'Firefox', os: 'Linux', mobile: false },
    ],
  ])('reads %s', (ua, expected) => {
    expect(describeUserAgent(ua)).toEqual(expected);
  });

  it('returns nulls for an unknown or missing agent', () => {
    expect(describeUserAgent(null)).toEqual({
      browser: null,
      os: null,
      mobile: false,
    });
    expect(describeUserAgent('curl/8.0')).toEqual({
      browser: null,
      os: null,
      mobile: false,
    });
  });
});

describe('endLoginSession', () => {
  it('asks the server to close this session, or all of them', async () => {
    const rpc = vi.fn(async () => ({ error: null }));
    const db = { rpc } as unknown as SupabaseClient;
    await endLoginSession(db);
    await endLoginSession(db, true);
    expect(rpc).toHaveBeenNthCalledWith(1, 'end_login_session', {
      p_everywhere: false,
    });
    expect(rpc).toHaveBeenNthCalledWith(2, 'end_login_session', {
      p_everywhere: true,
    });
  });

  it('never throws, so sign-out still goes ahead', async () => {
    const db = {
      rpc: vi.fn(async () => {
        throw new Error('offline');
      }),
    } as unknown as SupabaseClient;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(endLoginSession(db)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
