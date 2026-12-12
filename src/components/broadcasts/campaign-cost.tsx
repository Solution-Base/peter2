'use client';
import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ChartColumn, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { createClient } from '@/lib/supabase/client';
import { estimateBroadcastCost } from '@/lib/broadcasts/pricing/estimate';
import { fetchAllRows } from '@/lib/supabase/batching';
import type { Broadcast } from '@/types';
export function CampaignCost({ broadcast: b }: { broadcast: Broadcast }) {
  const t = useTranslations('Insights');
  const u = useTranslations('Updates');
  const locale = useLocale();
  const { defaultCurrency } = useAuth();
  const [estimate, setEstimate] = useState<{
    currency: string;
    amount: number | null;
  }>();
  const result =
    estimate?.currency === defaultCurrency ? estimate.amount : undefined;
  function setResult(amount: number | null) {
    setEstimate({ currency: defaultCurrency, amount });
  }
  const [loading, setLoading] = useState(false);
  async function calculate() {
    setLoading(true);
    try {
      const db = createClient();
      const { data } = await db
        .from('message_templates')
        .select('category')
        .eq('name', b.template_name)
        .eq('language', b.template_language)
        .single();
      if (!data) throw Error();
      const { rows, error } = await fetchAllRows<{
        phone_attempted: string | null;
      }>((from, to) =>
        db
          .from('broadcast_recipients')
          .select('phone_attempted')
          .eq('broadcast_id', b.id)
          .in('status', ['delivered', 'read', 'replied'])
          .order('id')
          .range(from, to)
      );
      if (
        error ||
        rows.length !== b.delivered_count ||
        rows.some((r) => !r.phone_attempted)
      )
        throw Error();
      setResult(
        estimateBroadcastCost(
          rows.map((row) => row.phone_attempted!),
          data.category,
          defaultCurrency
        ).maximum
      );
    } catch {
      setResult(null);
    } finally {
      setLoading(false);
    }
  }
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: defaultCurrency,
    maximumFractionDigits: 3,
  });
  const metrics = {
    cost: 1,
    perDelivery: b.delivered_count,
    perRead: b.read_count,
    perReply: b.replied_count,
    perClick: b.link_click_count,
  };
  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        size="sm"
        disabled={loading}
        onClick={calculate}
      >
        {loading ? <Loader2 className="animate-spin" /> : <ChartColumn />}
        {t('title')}
      </Button>
      {result === null && <p role="alert">{u('failed')}</p>}
      {typeof result === 'number' && (
        <>
          <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3 xl:grid-cols-5">
            {Object.entries(metrics).map(([key, n]) =>
              n == null ? null : (
                <div key={key}>
                  <dt className="text-muted-foreground">{t(key)}</dt>
                  <dd className="font-semibold tabular-nums">
                    {n ? money.format(result / n) : '—'}
                  </dd>
                </div>
              )
            )}
          </dl>
          <p className="text-muted-foreground text-xs">{t('rates')}</p>
        </>
      )}
    </div>
  );
}
