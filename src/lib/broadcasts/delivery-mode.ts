import { createLogger } from '@/lib/log';

const log = createLogger('broadcast');

/**
 * How a broadcast's send loop is run (`BROADCAST_DELIVERY_MODE`).
 *
 * - `batched`: each run sends for about four minutes and leaves the rest
 *   pending; the per-minute broadcast cron picks the broadcast back up.
 *   Needed where the platform stops a request after a few minutes
 *   (Vercel: 300 seconds on Hobby).
 * - `continuous`: one run sends the whole broadcast, as a long-lived
 *   server (Docker, `next start`) allows.
 *
 * `auto` (the default) is `batched` on Vercel and `continuous` elsewhere.
 */
export type BroadcastDeliveryMode = 'batched' | 'continuous';

let warnedAbout: string | null = null;

export function getBroadcastDeliveryMode(
  env: Record<string, string | undefined> = process.env
): BroadcastDeliveryMode {
  const raw = env.BROADCAST_DELIVERY_MODE?.trim().toLowerCase() ?? '';
  if (raw === 'batched' || raw === 'continuous') return raw;
  if (raw !== '' && raw !== 'auto' && warnedAbout !== raw) {
    warnedAbout = raw;
    log.warn('unknown BROADCAST_DELIVERY_MODE, using auto', {
      value: env.BROADCAST_DELIVERY_MODE,
    });
  }
  return env.VERCEL ? 'batched' : 'continuous';
}
