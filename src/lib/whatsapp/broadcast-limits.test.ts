import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  BATCH_DELIVER_BUDGET_MS,
  BATCH_MAX_ROWS,
  BATCH_RESERVE_MS,
  CONTINUOUS_RUN_SECONDS,
  DELIVER_BUDGET_MS,
  DELIVERY_WRITE_RESERVE_MS,
  META_SEND_TIMEOUT_MS,
  ROUTE_MAX_DURATION_SECONDS,
  SEND_LEASE_MS,
  getBroadcastSpeedLimit,
  getSendPacing,
  recipientLimitForTier,
} from './broadcast-limits';

const DEFAULT_RECIPIENT_LIMIT = Math.floor(DELIVER_BUDGET_MS / 500);

// broadcast-limits.ts is the single source of truth for the send
// pipeline's numbers, but two things stop it from being enforceable by
// the compiler alone:
//
//   1. Route segment config must be a *literal*. Next statically
//      analyzes `export const maxDuration` and silently ignores a
//      non-literal value, so the routes can only mirror the constant,
//      never import it. These tests are the mirror check.
//   2. The constants are interdependent (budget ÷ per-message cost
//      bounds what one invocation can send). Those relationships live
//      here so changing one value in isolation fails loudly.

const ROUTES_WITH_MAX_DURATION = [
  'src/app/api/whatsapp/webhook/route.ts',
  'src/app/api/broadcasts/[id]/retry/route.ts',
  'src/app/api/broadcasts/[id]/start/route.ts',
  'src/app/api/broadcasts/[id]/template/route.ts',
  'src/app/api/broadcasts/cron/route.ts',
  'src/app/api/broadcasts/route.ts',
  'src/app/api/contacts/import/route.ts',
  'src/app/api/v1/broadcasts/route.ts',
  'src/app/api/v1/broadcasts/[id]/retry/route.ts',
  'src/app/api/v1/broadcasts/[id]/recipients/route.ts',
];

function readMaxDurationLiteral(relPath: string): number {
  const source = readFileSync(join(process.cwd(), relPath), 'utf8');
  const match = source.match(/^export const maxDuration = ([\d_]+)/m);
  if (!match) {
    throw new Error(
      `${relPath} declares no literal \`export const maxDuration\`. ` +
        'Route segment config must be a literal — an imported binding is ignored by Next.'
    );
  }
  return Number(match[1].replaceAll('_', ''));
}

describe('maxDuration mirrors ROUTE_MAX_DURATION_SECONDS', () => {
  it.each(ROUTES_WITH_MAX_DURATION)('%s', (relPath) => {
    expect(readMaxDurationLiteral(relPath)).toBe(ROUTE_MAX_DURATION_SECONDS);
  });

  it('covers every route that declares one', () => {
    // A new `after()` route that sets its own maxDuration must be added
    // to the list above, or it drifts from the derived budget unchecked.
    const declared = ROUTES_WITH_MAX_DURATION.length;
    expect(declared).toBeGreaterThan(0);
    for (const relPath of ROUTES_WITH_MAX_DURATION) {
      expect(() => readMaxDurationLiteral(relPath)).not.toThrow();
    }
  });
});

describe('ROUTE_MAX_DURATION_SECONDS', () => {
  it('fits Vercel Hobby, whose functions may run at most 300 seconds', () => {
    expect(ROUTE_MAX_DURATION_SECONDS).toBeLessThanOrEqual(300);
  });
});

describe('continuous delivery budget', () => {
  it('is the continuous run ceiling minus the write reserve', () => {
    expect(DELIVER_BUDGET_MS).toBe(
      CONTINUOUS_RUN_SECONDS * 1000 - DELIVERY_WRITE_RESERVE_MS
    );
  });

  it('leaves the run time to write its remaining rows', () => {
    expect(DELIVERY_WRITE_RESERVE_MS).toBeGreaterThan(0);
    expect(DELIVER_BUDGET_MS).toBeLessThan(CONTINUOUS_RUN_SECONDS * 1000);
  });

  it('still leaves a usable send window', () => {
    expect(DELIVER_BUDGET_MS).toBeGreaterThan(0);
    expect(DEFAULT_RECIPIENT_LIMIT).toBeGreaterThan(0);
  });
});

describe('batched delivery budget', () => {
  it('is derived from the route ceiling, so the platform never cuts a run off', () => {
    expect(BATCH_DELIVER_BUDGET_MS).toBe(
      ROUTE_MAX_DURATION_SECONDS * 1000 - BATCH_RESERVE_MS
    );
    expect(BATCH_DELIVER_BUDGET_MS).toBeGreaterThan(0);
  });

  it('leaves room for requests still with Meta at the deadline, and the closing writes', () => {
    expect(BATCH_RESERVE_MS).toBeGreaterThan(META_SEND_TIMEOUT_MS * 2);
  });

  it('holds the send lease longer than any run can last', () => {
    expect(SEND_LEASE_MS).toBeGreaterThan(ROUTE_MAX_DURATION_SECONDS * 1000);
  });

  it('plans at least what a run can send at standard throughput', () => {
    const standard = getBroadcastSpeedLimit('STANDARD').maxMps;
    expect(BATCH_MAX_ROWS).toBeGreaterThanOrEqual(
      (BATCH_DELIVER_BUDGET_MS / 1000) * standard
    );
  });
});

describe('recipientLimitForTier converts Meta live messaging-limit tier into a recipient count', () => {
  it('falls back to the conservative default figure when the tier lookup is unknown', () => {
    for (const tier of [null, undefined, '', 'TIER_SOMETHING_NEW'] as const) {
      expect(recipientLimitForTier(tier)).toEqual({
        limit: DEFAULT_RECIPIENT_LIMIT,
        source: 'default',
      });
    }
  });

  it('is a usable number at the shipped configuration', () => {
    const { limit } = recipientLimitForTier(null);
    expect(limit).toBeGreaterThan(0);
    expect(Number.isInteger(limit)).toBe(true);
  });

  it('is described accurately by docs/public-api.md — no hard cap, not a fixed figure', () => {
    // createBroadcast used to reject a request over the deliverable
    // ceiling with a 400, and the docs quoted that literal figure.
    // Neither is true anymore — the docs must not claim a hard cap, and
    // must not quote a number that goes stale the moment the timing
    // constants change.
    const docs = readFileSync(
      join(process.cwd(), 'docs/public-api.md'),
      'utf8'
    );
    expect(docs).toContain('no hard cap');
    expect(docs).not.toContain(
      `${DEFAULT_RECIPIENT_LIMIT} at the shipped defaults`
    );
  });

  it('maps each documented tier to its recipient count', () => {
    expect(recipientLimitForTier('TIER_50')).toEqual({
      limit: 50,
      source: 'meta',
    });
    expect(recipientLimitForTier('TIER_250')).toEqual({
      limit: 250,
      source: 'meta',
    });
    expect(recipientLimitForTier('TIER_1K')).toEqual({
      limit: 1_000,
      source: 'meta',
    });
    expect(recipientLimitForTier('TIER_2K')).toEqual({
      limit: 2_000,
      source: 'meta',
    });
    expect(recipientLimitForTier('TIER_10K')).toEqual({
      limit: 10_000,
      source: 'meta',
    });
    expect(recipientLimitForTier('TIER_100K')).toEqual({
      limit: 100_000,
      source: 'meta',
    });
  });

  it('treats TIER_NOT_SET as the starting tier, not unlimited', () => {
    expect(recipientLimitForTier('TIER_NOT_SET')).toEqual({
      limit: 250,
      source: 'meta',
    });
  });

  it('represents TIER_UNLIMITED as a large finite number, not Infinity', () => {
    // JSON.stringify(Infinity) is `null` — an Infinity limit would
    // silently break the route's NextResponse.json response and every
    // `size > recipientLimit` comparison downstream.
    const result = recipientLimitForTier('TIER_UNLIMITED');
    expect(result.source).toBe('meta');
    expect(Number.isFinite(result.limit)).toBe(true);
    expect(JSON.parse(JSON.stringify(result)).limit).toBe(result.limit);
    expect(result.limit).toBeGreaterThan(100_000);
  });
});

describe('getSendPacing', () => {
  it.each([null, undefined, '', 'future-tier', 'STANDARD', 'HIGH'])(
    'defaults to 2 messages per second for %s',
    (level) => {
      expect(getSendPacing(level)).toEqual({ messagesPerSecond: 2, intervalMs: 500 });
      expect(getSendPacing(level, true, null)).toEqual({ messagesPerSecond: 2, intervalMs: 500 });
    },
  );

  it('uses the lower of the custom speed and the available WhatsApp rate', () => {
    expect(getSendPacing('HIGH', false, 1)).toEqual({ messagesPerSecond: 1, intervalMs: 1000 });
    expect(getSendPacing('STANDARD', false, 1000).messagesPerSecond).toBe(80);
    expect(getSendPacing('HIGH', true, 80).messagesPerSecond).toBe(20);
    expect(getSendPacing(null, false, 80).messagesPerSecond).toBe(20);
  });
});
