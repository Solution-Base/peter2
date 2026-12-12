'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from './button';

export function useListPage(
  total: number,
  pageSize: number,
  filterKey: string
) {
  const [selection, setSelection] = useState({ key: filterKey, page: 0 });
  const page =
    selection.key === filterKey
      ? Math.min(selection.page, Math.max(0, Math.ceil(total / pageSize) - 1))
      : 0;
  return {
    page,
    setPage: (page: number) => setSelection({ key: filterKey, page }),
  };
}

export function ListPagination({
  page,
  pageSize,
  total,
  onPageChange,
  busy = false,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  busy?: boolean;
}) {
  const t = useTranslations('Pagination');
  const [jump, setJump] = useState('');
  const container = useRef<HTMLElement>(null);
  const range = useRef<HTMLSpanElement>(null);
  const navigation = useRef<HTMLDivElement>(null);
  const goTo = useRef<HTMLFormElement>(null);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const [slots, setSlots] = useState(3);
  const [showGoTo, setShowGoTo] = useState(false);
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (
        !container.current ||
        !range.current ||
        !navigation.current ||
        !goTo.current
      )
        return;
      const width = container.current.clientWidth - 16;
      const buttonWidth =
        navigation.current.querySelector('button')?.getBoundingClientRect()
          .width ?? 36;
      const space = width - range.current.scrollWidth - 8;
      const fit = Math.floor((space + 4) / (buttonWidth + 4));
      setSlots(Math.max(3, fit));
      setShowGoTo(
        width >=
          (pages + 2) * (buttonWidth + 4) +
            2 * Math.max(range.current.scrollWidth, goTo.current.scrollWidth) +
            16
      );
    });
    for (const element of [
      container.current,
      range.current,
      navigation.current,
      goTo.current,
    ]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [page, pages]);
  const rangeText = t('range', {
    from: total ? page * pageSize + 1 : 0,
    to: Math.min(total, (page + 1) * pageSize),
    total,
  });
  const compact = slots >= 5 && pages > slots - 2;
  const count = Math.min(pages, slots - (compact ? 4 : 2));
  const start = Math.max(
    0,
    Math.min(pages - count, page - Math.floor(count / 2))
  );
  const visiblePages = Array.from({ length: count }, (_, i) => start + i);
  return (
    <nav
      ref={container}
      aria-label={t('label')}
      style={{
        display: showGoTo ? 'grid' : 'flex',
      }}
      className="border-border text-muted-foreground relative min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] flex-nowrap items-center justify-between gap-2 overflow-hidden border-t px-2 py-2 text-xs"
    >
      <span
        ref={range}
        aria-live="polite"
        aria-atomic="true"
        className="min-w-0 truncate whitespace-nowrap tabular-nums"
        title={rangeText}
      >
        {rangeText}
      </span>
      <div
        ref={navigation}
        className={`flex w-max gap-1 ${showGoTo ? 'justify-self-center' : 'ml-auto'}`}
      >
        {compact && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7 text-xs pointer-coarse:size-8"
            disabled={busy || page === 0}
            aria-label={t('first')}
            onClick={() => onPageChange(0)}
          >
            <ChevronFirst className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7 text-xs pointer-coarse:size-8"
          disabled={busy || page === 0}
          aria-label={t('previous')}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft className="size-4" />
        </Button>
        {visiblePages.map((value) => (
          <span key={value} className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant={page === value ? 'secondary' : 'ghost'}
              size="icon-sm"
              className="size-7 text-xs pointer-coarse:size-8"
              disabled={busy}
              aria-current={page === value ? 'page' : undefined}
              onClick={() => onPageChange(value)}
            >
              {value + 1}
            </Button>
          </span>
        ))}
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7 text-xs pointer-coarse:size-8"
          disabled={busy || (page + 1) * pageSize >= total}
          aria-label={t('next')}
          onClick={() => onPageChange(page + 1)}
        >
          <ChevronRight className="size-4" />
        </Button>
        {compact && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7 text-xs pointer-coarse:size-8"
            disabled={busy || page >= pages - 1}
            aria-label={t('last')}
            onClick={() => onPageChange(pages - 1)}
          >
            <ChevronLast className="size-4" />
          </Button>
        )}
      </div>
      <form
        ref={goTo}
        aria-hidden={!showGoTo}
        inert={!showGoTo}
        style={{
          visibility: showGoTo ? 'visible' : 'hidden',
          position: showGoTo ? 'static' : 'absolute',
          right: 8,
        }}
        className="flex w-max items-center gap-1 justify-self-end"
        onSubmit={(event) => {
          event.preventDefault();
          const target = Number(jump);
          if (
            Number.isInteger(target) &&
            target >= 1 &&
            target <= pages &&
            !busy
          ) {
            onPageChange(target - 1);
            setJump('');
          }
        }}
      >
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={pages}
          step={1}
          required
          value={jump}
          disabled={busy || !total}
          onChange={(event) => setJump(event.target.value)}
          aria-label={t('goToPage')}
          placeholder={String(page + 1)}
          className="bg-background h-8 w-12 rounded-md border px-1 text-center tabular-nums"
        />
        <span className="whitespace-nowrap tabular-nums">/ {pages}</span>
        <Button
          type="submit"
          variant="ghost"
          size="sm"
          disabled={busy || !total}
          className="h-8 px-2"
        >
          <ArrowRight className="size-3" />
          {t('go')}
        </Button>
      </form>
    </nav>
  );
}
