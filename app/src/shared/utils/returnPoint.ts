import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const KEY = 'warotrans.return_point';
/** Longer than anybody takes a photo; an older one is from another visit. */
const MAX_AGE_MS = 10 * 60_000;

export interface ReturnEntry { screen: string; params: Record<string, unknown> }

let readStack: () => ReturnEntry[] = () => [];
export function registerReturnStack(read: () => ReturnEntry[]): void {
  readStack = read;
}

/**
 * Runs the phone's own camera or gallery. Android may close this app behind it to free memory; the open screen is kept
 * so the app comes back to it instead of Home. Nothing is left behind when the app survives.
 */
export async function withReturnPoint<T>(open: () => Promise<T>): Promise<T> {
  if (Platform.OS !== 'android') return open();
  try {
    await SecureStore.setItemAsync(KEY, JSON.stringify({ at: Date.now(), stack: readStack() }));
  } catch {
    // Without the note the camera still opens; only the way back is lost.
  }
  try {
    return await open();
  } finally {
    void SecureStore.deleteItemAsync(KEY).catch(() => {});
  }
}

export function parseReturnPoint(raw: string | null, now: number): ReturnEntry[] | null {
  if (!raw) return null;
  try {
    const { at, stack } = JSON.parse(raw) as { at?: unknown; stack?: unknown };
    if (typeof at !== 'number' || now - at > MAX_AGE_MS || now < at || !Array.isArray(stack) || !stack.length) return null;
    return stack.every(entry => entry && typeof entry.screen === 'string' && entry.params && typeof entry.params === 'object')
      ? stack as ReturnEntry[]
      : null;
  } catch {
    return null;
  }
}

/** The screen to come back to, once; null in the normal case. */
export async function takeReturnPoint(): Promise<ReturnEntry[] | null> {
  if (Platform.OS !== 'android') return null;
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    if (raw) await SecureStore.deleteItemAsync(KEY);
    return parseReturnPoint(raw, Date.now());
  } catch {
    return null;
  }
}
