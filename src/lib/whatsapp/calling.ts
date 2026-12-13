import type { CallingSettings } from './calling-api';

/**
 * Meta only lets a number use calling once its messaging limit is at
 * least 2,000 unique recipients a day.
 */
const CALLING_TIERS = new Set([
  'TIER_2K',
  'TIER_10K',
  'TIER_100K',
  'TIER_UNLIMITED',
]);

export type CallingLimitState = 'ok' | 'low' | 'unknown';

export function callingLimitState(
  tier: string | null | undefined
): CallingLimitState {
  if (!tier) return 'unknown';
  return CALLING_TIERS.has(tier) ? 'ok' : 'low';
}

export interface CallingSettingsResponse {
  connected: boolean;
  /** Also on the WhatsApp Business app, which Meta's calling doesn't support. */
  coexistence: boolean;
  messagingLimit: CallingLimitState;
  settings: CallingSettings | null;
  /** Meta's own error text when the settings couldn't be read. */
  loadError: string | null;
}

/** GET /api/whatsapp/calls/permission */
export interface CallPermissionResponse {
  permission: 'none' | 'temporary' | 'permanent';
  expiresAt: number | null;
  canCall: boolean;
  canRequest: boolean;
  /** A free-form request needs the 24-hour window. */
  windowOpen: boolean;
}
