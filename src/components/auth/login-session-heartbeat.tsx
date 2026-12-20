'use client';

import { useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { LOGIN_SESSION_TOUCH_MS } from '@/lib/auth/login-sessions';

/**
 * Headless. Records this browser's session in the login history and
 * keeps its "last active" time current while a tab is open: on load,
 * every few minutes, and when the tab comes back into view. The server
 * ignores touches less than a minute apart.
 */
export function LoginSessionHeartbeat() {
  const { accountId } = useAuth();

  useEffect(() => {
    // The server needs the account to record the session.
    if (!accountId) return;
    const supabase = createClient();
    let cancelled = false;

    const touch = async () => {
      if (cancelled || document.hidden) return;
      const { error } = await supabase.rpc('touch_login_session');
      if (error && !cancelled) {
        console.warn('[login-sessions] touch failed:', error.message);
      }
    };

    const onVisible = () => {
      if (!document.hidden) void touch();
    };

    void touch();
    const timer = setInterval(() => void touch(), LOGIN_SESSION_TOUCH_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [accountId]);

  return null;
}
