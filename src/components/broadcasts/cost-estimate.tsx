'use client';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { withRetry } from '@/lib/supabase/batching';
import { useAuth } from '@/hooks/use-auth';
import { createClient } from '@/lib/supabase/client';
import {
  fetchAudiencePage,
  type ResolvedAudience,
} from '@/lib/broadcasts/audience';
import {
  estimateBroadcastCost,
  deliveryCostRange,
  pricingSource,
  type PriceCategory,
} from '@/lib/broadcasts/pricing/estimate';

export function BroadcastCostEstimate({
  resolved,
  count,
  category,
}: {
  resolved: NonNullable<ResolvedAudience>;
  count: number;
  category: PriceCategory;
}) {
  const t = useTranslations('Broadcasts.wizard.cost');
  const root = useTranslations();
  const locale = useLocale();
  const { defaultCurrency } = useAuth();
  const [result, setResult] = useState<{
    resolved: typeof resolved;
    currency: string;
    category: PriceCategory;
    count: number;
    excluded?: number;
    maximum: number | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    async function calculate() {
      const db = createClient();
      let maximum = 0,
        excluded = 0;
      for (let offset = 0; offset < count;) {
        const rows = await withRetry(() =>
          fetchAudiencePage(db, resolved, offset, Math.min(500, count - offset))
        );
        if (cancelled) return { maximum: null, excluded: 0 };
        if (!rows.length)
          throw new Error('Audience changed during estimation.');
        for (const row of rows) {
          try {
            maximum += estimateBroadcastCost(
              [row.phone],
              category,
              defaultCurrency
            ).maximum;
          } catch {
            excluded++;
          }
        }
        offset += rows.length;
      }
      return { maximum: excluded === count ? null : maximum, excluded };
    }
    void calculate()
      .then(({ maximum, excluded }) => {
        if (!cancelled)
          setResult({
            resolved,
            currency: defaultCurrency,
            category,
            count,
            maximum,
            excluded,
          });
      })
      .catch(() => {
        if (!cancelled)
          setResult({
            resolved,
            currency: defaultCurrency,
            category,
            count,
            maximum: null,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [resolved, count, category, defaultCurrency]);
  const current =
    result?.resolved === resolved &&
    result.currency === defaultCurrency &&
    result.category === category &&
    result.count === count
      ? result
      : null;
  const priced = count - (current?.excluded ?? 0);
  const money = (amount: number) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: defaultCurrency,
      maximumFractionDigits: 2,
    }).format(amount);
  return (
    <section
      className="border-border bg-card space-y-2 rounded-xl border p-5"
      aria-live="polite"
    >
      <h3 className="text-sm font-semibold">{t('title')}</h3>
      <p className="text-lg font-semibold tabular-nums">
        {!current
          ? t('loading')
          : current.maximum == null
            ? t('unavailable', { currency: defaultCurrency })
            : `${money(deliveryCostRange(current.maximum, priced).minimum)} – ${money(current.maximum)}`}
      </p>
      {!!current?.excluded && (
        <p className="text-amber-700 dark:text-amber-300">
          {root('Unpriced')} · {current.excluded}
        </p>
      )}
      <p className="text-muted-foreground text-xs leading-relaxed">
        {t('deliveries', {
          minimum: Math.ceil((priced * 9) / 10),
          total: priced,
        })}{' '}
        {t('assumptions')}
      </p>
      <a
        href={pricingSource.url}
        target="_blank"
        rel="noreferrer"
        className="text-muted-foreground text-xs underline"
      >
        {t('source', { date: pricingSource.effective })}
      </a>
    </section>
  );
}
