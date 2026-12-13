import type { PluginListenerHandle } from '@capacitor/core';

import { IS_MOBILE_APP } from './config';

/**
 * The app's own native plugin (android/.../calls/CallPushPlugin.java)
 * that rings the phone for WhatsApp calls while the app is closed or
 * the phone is locked. The website never loads it.
 */

export type CallAction = 'answer' | 'decline' | 'hangup';

export interface CallPushStatus {
  /** Whether the phone may show notifications at all. */
  notifications: 'granted' | 'denied' | 'prompt';
  /** Whether a call may take over the screen while the phone is locked. */
  fullScreen: boolean;
}

interface CallPushPlugin {
  getToken(): Promise<{
    token: string | null;
    reason?: 'not_configured' | 'failed';
  }>;
  getStatus(): Promise<CallPushStatus>;
  requestNotifications(): Promise<CallPushStatus>;
  openFullScreenSettings(): Promise<void>;
  startOngoing(options: { name: string }): Promise<void>;
  endOngoing(): Promise<void>;
  cancelIncoming(options: { callId: string }): Promise<void>;
  takePendingAction(): Promise<{ action?: CallAction; callId?: string }>;
  addListener(
    event: 'tokenChanged',
    listener: (data: { token: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'callAction',
    listener: (data: { action: CallAction; callId: string }) => void
  ): Promise<PluginListenerHandle>;
}

let plugin: Promise<CallPushPlugin> | null = null;

/**
 * The plugin, loaded on first use like the app's other native code, so
 * the website never downloads Capacitor.
 */
export function callPush(): Promise<CallPushPlugin> {
  plugin ??= import('@capacitor/core').then(({ registerPlugin }) =>
    registerPlugin<CallPushPlugin>('CallPush')
  );
  return plugin;
}

/** The native shell sets window.Capacitor before the page loads. */
function nativePlatform(): string | null {
  if (typeof window === 'undefined') return null;
  const capacitor = (window as { Capacitor?: { getPlatform?: () => string } })
    .Capacitor;
  const platform = capacitor?.getPlatform?.() ?? null;
  return platform === 'web' ? null : platform;
}

/**
 * Android only: ringing an iPhone needs Apple's VoIP push, which needs
 * a paid Apple Developer account.
 */
export function phoneCanRing(): boolean {
  return IS_MOBILE_APP && nativePlatform() === 'android';
}

const TOKEN_KEY = 'peter2.pushToken';

export function storedPushToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function storePushToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private mode: the token is registered again on the next start.
  }
}

export interface DeviceState {
  registered: boolean;
  ringCalls: boolean;
}

/**
 * Tells the server where to ring this phone. A changed token replaces
 * the old one and keeps the phone's switch.
 */
export async function registerThisPhone(
  token: string,
  ringCalls?: boolean
): Promise<DeviceState | null> {
  const previousToken = storedPushToken();
  const response = await fetch('/api/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      platform: 'android',
      ...(ringCalls === undefined ? {} : { ringCalls }),
      ...(previousToken && previousToken !== token ? { previousToken } : {}),
    }),
  }).catch(() => null);
  if (!response?.ok) return null;
  storePushToken(token);
  return (await response.json()) as DeviceState;
}

/** Stops ringing this phone for the person signing out. Best effort. */
export async function forgetThisPhone(): Promise<void> {
  const token = storedPushToken();
  if (!token || !phoneCanRing()) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  await fetch(`/api/devices?token=${encodeURIComponent(token)}`, {
    method: 'DELETE',
    signal: controller.signal,
  }).catch(() => null);
  clearTimeout(timer);
  storePushToken(null);
}
