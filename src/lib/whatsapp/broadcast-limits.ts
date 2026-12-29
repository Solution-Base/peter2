// ============================================================
// Single source of truth for the broadcast send pipeline's limits.
//
// These numbers are interdependent — the duration budget, the send
// pacing and the per-call recipient caps only make sense relative to
// one another — so they live together and derive from one another
// where possible. Previously they were spread across broadcast-core,
// four route files and the dashboard hook, which let them drift.
//
// Read the derivation below before changing any single value: loosening
// the pacing without raising the budget (or vice versa) reintroduces
// the "Send window elapsed" failure this module exists to make
// reasonable about.
// ============================================================

/**
 * The execution ceiling every fan-out route declares: 300 seconds, the
 * most Vercel Hobby allows (the paid plans allow more, so 300 fits all).
 *
 * ⚠️ Next statically analyzes route segment config: `export const
 * maxDuration` MUST be a literal in each route file. An imported
 * binding is silently *ignored* and the route falls back to the
 * platform default — so the routes cannot import this value, they can
 * only mirror it. `broadcast-limits.test.ts` asserts every route's
 * literal matches this constant, which is what actually keeps them in
 * sync.
 *
 * This is a *declaration*, not an enforcement mechanism. Vercel stops
 * the function at this limit, counted from the start of the request
 * (including its `after()` work). A self-hosted `next start` ignores it
 * entirely, since no platform layer reads the build output. Which of the
 * two the send loop plans for is `BROADCAST_DELIVERY_MODE` (see
 * lib/broadcasts/delivery-mode.ts).
 *
 * MUST be mirrored in each route file as a literal, not an import:
 * export const maxDuration = [ROUTE_MAX_DURATION_SECONDS]; // in each route file
 */
export const ROUTE_MAX_DURATION_SECONDS = 300;

/**
 * Tail of the continuous budget reserved for DB writes rather than sends.
 *
 * When the deadline hits, `deliverBroadcast` still has to stamp every
 * unreached recipient row as failed. That work needs to finish inside
 * the same invocation, so it gets carved out of the budget up front.
 */
export const DELIVERY_WRITE_RESERVE_MS = 10_000;

/**
 * How long one continuous run may last. Continuous delivery is for a
 * server that runs the work to the end (Docker, `next start`), where
 * `maxDuration` is not enforced, so this is the app's own ceiling.
 */
export const CONTINUOUS_RUN_SECONDS = 43_200;

/**
 * Deadline for a continuous send loop.
 *
 * Rows not reached before this are marked `failed` with an explicit
 * message rather than being stranded in `pending` — in continuous mode
 * nothing picks a `pending` row back up, while `failed` is recoverable
 * by retry.
 */
export const DELIVER_BUDGET_MS =
  CONTINUOUS_RUN_SECONDS * 1000 - DELIVERY_WRITE_RESERVE_MS;

/**
 * Part of the route ceiling a batched run leaves unused for sending. It
 * covers the planning done before `after()` starts the send loop (the
 * budget is counted from the request's start), Meta requests still in
 * flight at the deadline (META_SEND_TIMEOUT_MS) and the closing writes.
 */
export const BATCH_RESERVE_MS = 60_000;

/** Deadline for a batched send loop, counted from the request's start. */
export const BATCH_DELIVER_BUDGET_MS =
  ROUTE_MAX_DURATION_SECONDS * 1000 - BATCH_RESERVE_MS;

/**
 * How long a batched run holds `broadcasts.send_lease_until`. Longer than
 * the route ceiling, so the lease always outlives the run that holds it:
 * a run the platform kills is only picked back up once it is surely gone.
 */
export const SEND_LEASE_MS = ROUTE_MAX_DURATION_SECONDS * 1000 + 30_000;

/**
 * Most pending recipients one batched run plans. 240 seconds at 80
 * messages per second (Meta's standard throughput) is 19,200. A faster
 * number sends this many and the next run, a minute later, goes on.
 */
export const BATCH_MAX_ROWS = 20_000;

export const MAX_IN_FLIGHT = 2_000;
export const META_SEND_TIMEOUT_MS = 10_000;
export const DISPATCH_STALE_MS = 60_000;
export const STOP_CHECK_INTERVAL_MS = 2_000;
export const STOP_DRAIN_POLL_INTERVAL_MS = 250;

export const MAX_BROADCAST_SEND_MPS = 1_000;
export const DEFAULT_BROADCAST_SEND_MPS = 2;
const CONSERVATIVE_BROADCAST_MAX_MPS = 20;
const MILLISECONDS_PER_SECOND = 1_000;

/**
 * Above this, the speed setting and the send confirmations warn that a
 * mistaken broadcast goes out fast and can't be taken back. At 10 per
 * second, 1,000 contacts are done in under 2 minutes, about the time
 * it takes to notice a mistake.
 */
export const HIGH_BROADCAST_SEND_MPS = 10;

export function isHighBroadcastSpeed(mps: number): boolean {
  return Number.isFinite(mps) && mps > HIGH_BROADCAST_SEND_MPS;
}

/**
 * Roughly how many messages can still go out after Stop at this speed:
 * the send loop looks for Stop every STOP_CHECK_INTERVAL_MS and keeps
 * starting sends until then, and the sends already on their way (up to
 * two seconds' worth, see the worker count in deliverBroadcast) still
 * reach Meta.
 */
export function messagesAfterStop(mps: number): number {
  const untilChecked = Math.round((mps * STOP_CHECK_INTERVAL_MS) / MILLISECONDS_PER_SECOND);
  const inFlight = Math.min(MAX_IN_FLIGHT, mps * 2);
  return untilChecked + inFlight;
}

/** How long sending `count` messages takes at this speed, rounded up. */
export function sendDuration(
  count: number,
  mps: number,
): { unit: 'seconds' | 'minutes'; value: number } {
  const seconds = Math.max(1, Math.ceil(count / mps));
  return seconds < 120
    ? { unit: 'seconds', value: seconds }
    : { unit: 'minutes', value: Math.ceil(seconds / 60) };
}

export interface BroadcastSpeedLimit {
  maxMps: number;
  source: 'meta' | 'default';
}

export interface BroadcastSpeedSettings extends BroadcastSpeedLimit {
  sendMps: number;
}

/** Meta's throughput is shared by inbound and outbound traffic on the number. */
export function getBroadcastSpeedLimit(
  throughputLevel: string | null | undefined,
  isCoexistence = false,
): BroadcastSpeedLimit {
  if (isCoexistence) return { maxMps: CONSERVATIVE_BROADCAST_MAX_MPS, source: 'meta' };
  if (throughputLevel === 'HIGH') return { maxMps: MAX_BROADCAST_SEND_MPS, source: 'meta' };
  if (throughputLevel === 'STANDARD') return { maxMps: 80, source: 'meta' };
  return { maxMps: CONSERVATIVE_BROADCAST_MAX_MPS, source: 'default' };
}

export function getSendPacing(
  throughputLevel: string | null | undefined,
  isCoexistence = false,
  configuredMps?: number | null,
): { messagesPerSecond: number; intervalMs: number } {
  const { maxMps } = getBroadcastSpeedLimit(throughputLevel, isCoexistence);
  const messagesPerSecond = Math.min(configuredMps ?? DEFAULT_BROADCAST_SEND_MPS, maxMps);
  return {
    messagesPerSecond,
    intervalMs: MILLISECONDS_PER_SECOND / messagesPerSecond,
  };
}

/** Ideal capacity at the default speed, used when Meta's audience limit is unknown. */
export function maxDeliverableRecipients(
  budgetMs: number = DELIVER_BUDGET_MS,
  intervalMs: number = MILLISECONDS_PER_SECOND / DEFAULT_BROADCAST_SEND_MPS,
): number {
  return Math.floor(budgetMs / intervalMs);
}

// ============================================================
// Recipient limit — surfaced to the dashboard wizard
// (use-broadcast-sending.ts, step2-select-audience.tsx) via
// /api/broadcasts/recipient-limit as an audience-size warning.
//
// This is Meta's own messaging-limit tier for the account — the
// actual maximum number of unique WhatsApp users a business can
// message outside a customer-service window in a rolling 24-hour
// period
// (https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits)
// — not a figure derived from the route's execution-time budget.
// That's a real Meta-enforced ceiling, not just an estimate of how
// fast we happen to be able to push messages out.
// ============================================================

const RECIPIENTS_BY_TIER = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_1K: 1_000,
  TIER_2K: 2_000,
  TIER_10K: 10_000,
  TIER_100K: 100_000,
  TIER_UNLIMITED: Number.MAX_SAFE_INTEGER, // Infinity → null over JSON, breaks `size > limit`
  TIER_NOT_SET: 250,   // unverified/never-sent number — treat as starting tier
} as const;

export type MessagingLimitTier = keyof typeof RECIPIENTS_BY_TIER | string | null | undefined;

export interface RecipientLimit {
  limit: number;
  source: 'meta' | 'default';
}

/**
 * Convert Meta's live messaging-limit tier into a recipient count.
 *
 * `tier` unknown (lookup failed, not yet checked, or a value Meta
 * documents nothing for) falls back to `maxDeliverableRecipients()` —
 * the estimate derived from the default send rate, since there's no live data to convert.
 *
 * Note this is the account's rolling-24-hour ceiling across *every*
 * send, not a per-broadcast one — a broadcast smaller than this limit
 * can still fail partway through if other sends already used up the
 * day's budget. It's still the right advisory figure for the wizard:
 * a real Meta-enforced number beats a guess at execution speed.
 */
export function recipientLimitForTier(
  tier: MessagingLimitTier,
): RecipientLimit {
  if (tier && tier in RECIPIENTS_BY_TIER) {
    return { limit: RECIPIENTS_BY_TIER[tier as keyof typeof RECIPIENTS_BY_TIER], source: 'meta' };
  }
  return { limit: maxDeliverableRecipients(), source: 'default' };
}
