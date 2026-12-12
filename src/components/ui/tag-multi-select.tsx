'use client';

import { useId, useMemo, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Checkbox } from '@/components/ui/checkbox';
import { SearchInput } from '@/components/ui/search-input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { Tag } from '@/types';

interface TagPickerListProps {
  tags: Tag[];
  value: string[];
  onToggle: (tagId: string) => void;
  selectionMode?: 'multiple' | 'single';
}

/** Search box + checkbox list. Reused wherever a tag has to be picked. */
export function TagPickerList({
  tags,
  value,
  onToggle,
  selectionMode = 'multiple',
}: TagPickerListProps) {
  const t = useTranslations('TagPicker');
  const groupName = useId();
  const [query, setQuery] = useState('');

  const highlight = useMemo(
    () =>
      query.trim()
        ? new RegExp(
            '(' +
              query
                .trim()
                .split(/\s+/)
                .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                .join('|') +
              ')',
            'iu'
          )
        : null,
    [query]
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? tags.filter((tag) =>
          q.split(/\s+/).every((word) => tag.name.toLowerCase().includes(word))
        )
      : tags;
  }, [tags, query]);

  return (
    <div>
      <div className="border-border relative border-b p-2">
        <SearchInput
          autoFocus
          value={query}
          onClear={() => setQuery('')}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('search')}
          aria-label={t('search')}
          className="border-border bg-muted text-foreground h-8 pl-7"
        />
      </div>
      {visible.length === 0 ? (
        <p className="text-muted-foreground px-3 py-4 text-center text-sm">
          {t('noMatch')}
        </p>
      ) : (
        <div className="max-h-64 overflow-y-auto py-1">
          {visible.map((tag) => (
            <label
              key={tag.id}
              className="hover:bg-muted/50 flex min-h-10 cursor-pointer items-center gap-2.5 px-3 py-2"
            >
              {selectionMode === 'single' ? (
                <input
                  type="radio"
                  name={groupName}
                  value={tag.id}
                  checked={value.includes(tag.id)}
                  onChange={() => onToggle(tag.id)}
                  aria-label={tag.name}
                  className="accent-primary size-4"
                />
              ) : (
                <Checkbox
                  checked={value.includes(tag.id)}
                  onCheckedChange={() => onToggle(tag.id)}
                  aria-label={tag.name}
                />
              )}
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: tag.color }}
              />
              <span className="text-popover-foreground truncate text-sm">
                {highlight
                  ? tag.name
                      .split(highlight)
                      .map((part, i) =>
                        i % 2 ? <mark key={i}>{part}</mark> : part
                      )
                  : tag.name}
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

interface TagMultiSelectProps extends TagPickerListProps {
  onClear?: () => void;
  placeholder?: string;
  variant?: 'default' | 'include' | 'danger';
  disabled?: boolean;
  className?: string;
}

/**
 * Searchable multi-select dropdown. Selected tags show as removable chips;
 * the trigger opens a popover with a search box and checkbox list.
 */
export function TagMultiSelect({
  tags,
  value,
  onToggle,
  onClear,
  placeholder,
  variant = 'default',
  disabled,
  className,
}: TagMultiSelectProps) {
  const t = useTranslations('TagPicker');
  const selected = tags.filter((tag) => value.includes(tag.id));

  return (
    <div
      className={cn(
        'border-border bg-muted flex min-h-10 min-w-0 flex-wrap items-center gap-1.5 rounded-lg border px-2 py-1.5',
        disabled && 'opacity-50',
        className
      )}
    >
      {selected.map((tag) => (
        <span
          key={tag.id}
          className={cn(
            'inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border py-0.5 pr-0.5 pl-2 text-xs font-medium',
            variant === 'danger'
              ? 'border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300'
              : variant === 'include'
                ? 'border-green-500/30 bg-green-500/10 text-green-300 in-data-[mode=light]:text-green-800'
                : 'border-primary/30 bg-primary/10 text-primary'
          )}
        >
          <span
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: tag.color }}
          />
          <span className="truncate" title={tag.name}>
            {tag.name}
          </span>
          <button
            type="button"
            onClick={() => onToggle(tag.id)}
            disabled={disabled}
            aria-label={t('remove', { name: tag.name })}
            className="hover:bg-foreground/5 focus-visible:ring-ring flex size-7 shrink-0 items-center justify-center rounded outline-none focus-visible:ring-2 pointer-coarse:size-10"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}

      <Popover>
        <PopoverTrigger
          disabled={disabled}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-sm outline-none focus-visible:ring-2 pointer-coarse:min-h-10"
        >
          {selected.length === 0 ? (placeholder ?? t('placeholder')) : t('add')}
          <ChevronDown className="size-3.5" />
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-72 max-w-[calc(100vw-2rem)] gap-0 p-0"
        >
          <TagPickerList tags={tags} value={value} onToggle={onToggle} />
          {onClear && value.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              className="border-border text-muted-foreground hover:text-foreground border-t px-3 py-2 text-left text-xs"
            >
              {t('clear')}
            </button>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
