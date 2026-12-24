'use client';

import { useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Check, Gauge, Loader2, Minus, Pencil, Plus, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DEFAULT_BROADCAST_SEND_MPS,
  type BroadcastSpeedSettings,
} from '@/lib/whatsapp/broadcast-limits';
import { cn } from '@/lib/utils';
import { SpeedSettingWarning, useDuration } from './speed-warning';

/**
 * Minus / number / plus for a messages-per-second value. `value` is the
 * typed text, so a half-typed number isn't rewritten under the cursor.
 */
export function SpeedStepper({
  id,
  value,
  onChange,
  max,
  readOnly = false,
  describedBy,
  invalid = false,
  name,
  required,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  readOnly?: boolean;
  describedBy?: string;
  invalid?: boolean;
  name?: string;
  required?: boolean;
}) {
  const t = useTranslations('Settings.broadcasts');
  const input = useRef<HTMLInputElement>(null);
  const speed = Number(value);

  function step(direction: 1 | -1) {
    const element = input.current;
    if (!element) return;
    if (value === '') {
      onChange(String(Math.min(DEFAULT_BROADCAST_SEND_MPS, max)));
      return;
    }
    if (direction === -1 && element.valueAsNumber > max) {
      onChange(String(max));
      return;
    }
    element.stepUp(direction);
    onChange(element.value);
  }

  return (
    <div className="flex w-38 max-w-full items-stretch pointer-coarse:w-46">
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="border-input relative size-9 rounded-e-none focus-visible:z-10 pointer-coarse:size-12"
        aria-label={t('decrease')}
        disabled={readOnly || speed <= 1}
        onClick={() => step(-1)}
      >
        <Minus aria-hidden="true" />
      </Button>
      <Input
        ref={input}
        id={id}
        name={name}
        type="number"
        inputMode="numeric"
        min={1}
        max={max}
        step={1}
        value={value}
        required={required}
        aria-describedby={describedBy || undefined}
        aria-invalid={invalid || undefined}
        className="relative h-9 [appearance:textfield] rounded-none border-x-0 px-1 text-center tabular-nums focus-visible:z-10 pointer-coarse:h-12 pointer-coarse:text-base [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
      />
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="border-input relative size-9 rounded-s-none focus-visible:z-10 pointer-coarse:size-12"
        aria-label={t('increase')}
        disabled={readOnly || speed >= max}
        onClick={() => step(1)}
      >
        <Plus aria-hidden="true" />
      </Button>
    </div>
  );
}

/** A typed speed the server will accept, or null. */
export function parseSpeed(value: string, max: number): number | null {
  const speed = Number(value);
  return value !== '' && Number.isInteger(speed) && speed >= 1 && speed <= max
    ? speed
    : null;
}

/**
 * The speed field and what it means for this many recipients: how long
 * the send takes, WhatsApp's limit, and the high-speed warning.
 */
export function SendSpeedField({
  value,
  onChange,
  settings,
  count,
  readOnly,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  settings: BroadcastSpeedSettings;
  count: number;
  readOnly?: boolean;
  label?: string;
}) {
  const t = useTranslations('BroadcastSpeed');
  const format = useFormatter();
  const duration = useDuration();
  const id = useId();
  const speed = parseSpeed(value, settings.maxMps);
  const tooHigh = value !== '' && Number(value) > settings.maxMps;
  const describedBy = [
    `${id}-help`,
    tooHigh && `${id}-error`,
    speed !== null && `${id}-warning`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-foreground text-sm font-medium">
        {label ?? t('fieldLabel')}
      </label>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <SpeedStepper
          id={id}
          value={value}
          onChange={onChange}
          max={settings.maxMps}
          readOnly={readOnly}
          describedBy={describedBy}
          invalid={tooHigh}
        />
        <span className="text-muted-foreground text-sm">{t('perSecond')}</span>
      </div>
      <p id={`${id}-help`} className="text-muted-foreground text-xs">
        {speed !== null && count > 0
          ? t('durationFor', {
              count,
              duration: duration(count, speed),
            })
          : null}{' '}
        {t(settings.source === 'meta' ? 'limit' : 'limitFallback', {
          max: settings.maxMps,
        })}
      </p>
      {tooHigh && (
        <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
          {t('tooHigh', { max: format.number(settings.maxMps) })}
        </p>
      )}
      {speed !== null && (
        <SpeedSettingWarning id={`${id}-warning`} speed={speed} />
      )}
    </div>
  );
}

/**
 * A broadcast's speed on its own page, with an inline Change. Saving
 * applies to a send that is running within a few seconds, and to a retry
 * or a scheduled start from its first message.
 */
export function BroadcastSpeedControl({
  broadcastId,
  ownMps,
  settings,
  canEdit,
  editable,
  pendingCount,
  onSaved,
}: {
  broadcastId: string;
  ownMps: number | null;
  settings: BroadcastSpeedSettings | null;
  /** The person may send broadcasts. */
  canEdit: boolean;
  /** The broadcast still has something to send (scheduled, sending, failed rows). */
  editable: boolean;
  /** Messages still to go, for the time estimate. */
  pendingCount: number;
  onSaved: (sendMps: number) => void;
}) {
  const t = useTranslations('BroadcastSpeed');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const speed = settings
    ? Math.min(ownMps ?? settings.sendMps, settings.maxMps)
    : null;

  if (!settings || speed === null) {
    return <span className="text-muted-foreground">…</span>;
  }

  async function save() {
    if (!settings) return;
    const next = parseSpeed(draft, settings.maxMps);
    if (next === null) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/broadcasts/${broadcastId}/speed`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sendMps: next }),
      });
      if (response.status === 422) {
        const limit: { maxMps: number } = await response.json();
        setError(t('tooHigh', { max: limit.maxMps }));
        return;
      }
      if (!response.ok) throw new Error();
      const data: { sendMps: number } = await response.json();
      onSaved(data.sendMps);
      setEditing(false);
    } catch {
      setError(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-1.5">
          <Gauge className="text-muted-foreground size-3.5" aria-hidden />
          {t('value', { speed })}
        </span>
        {canEdit && editable && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-primary h-7 px-2"
            onClick={() => {
              setDraft(String(speed));
              setError(null);
              setEditing(true);
            }}
          >
            <Pencil className="size-3.5" aria-hidden />
            {t('change')}
          </Button>
        )}
      </span>
    );
  }

  const valid = parseSpeed(draft, settings.maxMps) !== null;
  return (
    <form
      className={cn('grid gap-2')}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <SendSpeedField
        value={draft}
        onChange={setDraft}
        settings={settings}
        count={pendingCount}
        readOnly={saving}
        label={t('fieldLabel')}
      />
      <p className="text-muted-foreground text-xs">{t('appliesSoon')}</p>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={!valid || saving}>
          {saving ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <Check className="size-3.5" aria-hidden />
          )}
          {t('save')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving}
          onClick={() => setEditing(false)}
        >
          <X className="size-3.5" aria-hidden />
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}
