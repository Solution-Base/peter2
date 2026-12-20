'use client';

import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { TagChips } from '@/components/broadcasts/tag-chips';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { phonesMatch } from '@/lib/whatsapp/phone-utils';
import type { Tag } from '@/types';

/** A contact the broadcast's exclude tags left out (broadcast_exclusions). */
export interface BroadcastExclusion {
  id: string;
  contact_id: string | null;
  phone: string;
  name: string | null;
  tag_ids: string[];
  contact?: { phone: string | null } | null;
}

/**
 * The excluded contacts as they were when the broadcast was created, with
 * the number each one has now when it changed since.
 */
export function BroadcastExcludedList({
  exclusions,
  tagsById,
}: {
  exclusions: BroadcastExclusion[];
  tagsById: Map<string, Tag>;
}) {
  const t = useTranslations('Broadcasts.excluded');
  const entries = exclusions.map((row) => {
    const current = row.contact?.phone ?? null;
    const changed = current && !phonesMatch(current, row.phone) ? current : null;
    return {
      id: row.id,
      name: row.name || row.phone,
      phone: (
        <>
          {row.phone}
          {changed && (
            <span className="mt-0.5 flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="size-3 shrink-0" aria-hidden />
              {t('nowNumber', { phone: changed })}
            </span>
          )}
        </>
      ),
      tags: row.tag_ids.flatMap((id) => {
        const tag = tagsById.get(id);
        return tag ? [tag] : [];
      }),
    };
  });

  return (
    <>
      <ul className="space-y-3 p-3 @min-[50rem]:hidden" role="list">
        {entries.map(({ id, name, phone, tags }) => (
          <li
            key={id}
            className="border-border bg-background space-y-2 rounded-lg border p-3 text-sm"
          >
            <div className="min-w-0">
              <h3 className="font-semibold wrap-anywhere">{name}</h3>
              <div className="text-muted-foreground text-xs wrap-anywhere">
                {phone}
              </div>
            </div>
            {tags.length > 0 && <TagChips tags={tags} tone="exclude" />}
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto @min-[50rem]:block">
        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              <TableHead className="text-muted-foreground">
                {t('contact')}
              </TableHead>
              <TableHead className="text-muted-foreground">
                {t('numberThen')}
              </TableHead>
              <TableHead className="text-muted-foreground">
                {t('excludedBy')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map(({ id, name, phone, tags }) => (
              <TableRow key={id} className="border-border">
                <TableCell className="text-foreground max-w-xs truncate font-medium">
                  {name}
                </TableCell>
                <TableCell className="text-muted-foreground">{phone}</TableCell>
                <TableCell className="max-w-64 whitespace-normal">
                  {tags.length ? <TagChips tags={tags} tone="exclude" /> : '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
