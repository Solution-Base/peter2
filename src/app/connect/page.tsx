// /connect — lets an admin connect another app (e.g. Ekklesia) to this
// account in one click. See lib/api-keys/connect.ts for the flow.

import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { AlertTriangle } from 'lucide-react';

import { getCurrentAccount } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { ConnectError, parseConnectRequest, returnUrl } from '@/lib/api-keys/connect';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConnectActions } from './connect-actions';

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await getTranslations('ConnectPage');
  const query = Object.fromEntries(
    Object.entries(await searchParams).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])
  );

  let problem: string | null = null;
  let req = null;
  try {
    req = parseConnectRequest(query);
  } catch (err) {
    problem = err instanceof ConnectError && err.code === 'bad_redirect' ? t('notAllowed') : t('badLink');
  }

  const ctx = await getCurrentAccount();
  if (!problem && !hasMinRole(ctx.role, 'admin')) problem = t('adminOnly');

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md border-border bg-card">
        <CardHeader>
          <CardTitle className="text-xl text-foreground">
            {req && !problem
              ? t('title', { app: req.clientName, account: ctx.account.name })
              : t('titleProblem')}
          </CardTitle>
          {req && !problem && <CardDescription>{t('description')}</CardDescription>}
        </CardHeader>
        <CardContent>
          {problem || !req ? (
            <p className="flex items-start gap-2 text-sm text-muted-foreground">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              {problem}
            </p>
          ) : (
            <>
              <ul className="mb-6 list-disc space-y-1 pl-5 text-sm text-foreground">
                <li>{t('canSend')}</li>
                <li>{t('canRead')}</li>
              </ul>
              <ConnectActions
                request={query}
                cancelUrl={returnUrl(req, { error: 'access_denied' })}
              />
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
