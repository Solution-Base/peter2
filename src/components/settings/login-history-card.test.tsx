import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { LoginSession } from '@/lib/auth/login-sessions';

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({}) }));

import { LoginSessionRow } from './login-history-card';

const base: LoginSession = {
  id: 's1',
  user_id: 'u1',
  user_agent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ip: '203.0.113.7',
  signed_in_at: '2026-12-19T08:00:00Z',
  last_seen_at: '2026-12-20T06:00:00Z',
  signed_out_at: null,
  is_current: true,
  is_active: true,
};

function text(session: LoginSession) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ul>
        <LoginSessionRow session={session} />
      </ul>
    </NextIntlClientProvider>
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('login history row', () => {
  it('shows the device, this-device and signed-in marks, times and IP', () => {
    const shown = text(base);
    expect(shown).toContain('Chrome on Windows');
    expect(shown).toContain('This device');
    expect(shown).toContain('Signed in Dec 19, 2026, 8:00 AM');
    expect(shown).toContain('last active Dec 20, 2026, 6:00 AM');
    expect(shown).toContain('IP address 203.0.113.7');
  });

  it('shows when a session was signed out', () => {
    const shown = text({
      ...base,
      is_current: false,
      is_active: false,
      signed_out_at: '2026-12-19T09:30:00Z',
    });
    expect(shown).not.toContain('This device');
    expect(shown).toContain('Signed out Signed in');
    expect(shown).toContain('Signed out Dec 19, 2026, 9:30 AM');
  });

  it('calls a session that ran out without a sign-out "Ended"', () => {
    const shown = text({
      ...base,
      is_current: false,
      is_active: false,
      user_agent: null,
      ip: null,
    });
    expect(shown).toContain('Unknown device Ended');
    expect(shown).not.toContain('IP address');
  });
});
