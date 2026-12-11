'use client';

import { Fragment, Suspense, useEffect, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

/**
 * Reads the `?id=` of a detail page (see `@/lib/app-routes`) and
 * renders `children(id)`. Without an id there is nothing to show, so
 * it goes back to `fallback`, the list the page belongs to.
 *
 * Keyed by the id, so moving from one item to another starts the page
 * fresh, as the old `[id]` route segments did.
 */
export function IdParamPage({
  fallback,
  children,
}: {
  fallback: string;
  children: (id: string) => ReactNode;
}) {
  // useSearchParams needs a Suspense boundary, or the build bails out
  // of prerendering the page.
  return (
    <Suspense fallback={null}>
      <IdParam fallback={fallback}>{children}</IdParam>
    </Suspense>
  );
}

function IdParam({
  fallback,
  children,
}: {
  fallback: string;
  children: (id: string) => ReactNode;
}) {
  const router = useRouter();
  const id = useSearchParams().get('id')?.trim() ?? '';

  useEffect(() => {
    if (!id) router.replace(fallback);
  }, [id, fallback, router]);

  if (!id) return null;
  return <Fragment key={id}>{children(id)}</Fragment>;
}
