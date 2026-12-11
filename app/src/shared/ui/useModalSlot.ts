import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';

const IOS_DISMISS_FALLBACK_MS = 400;
const NOOP = () => {};

/**
 * Coordinates mutually exclusive native `<Modal>` presentations inside a screen or sheet.
 *
 * - On Android & Web, `active` mirrors `desired` synchronously (never rendering two modals at once).
 * - On iOS, swapping from modal A to modal B waits for modal A's native `onDismiss` (with a 400ms
 *   safety fallback) before presenting modal B, preventing UIKit from silently dropping the second
 *   `RCTModalHostViewController` presentation while the first is still animating out.
 */
export function useModalSlot<T extends string>(desired: T | null): {
  active: T | null;
  notifyDismissed: () => void;
} {
  const isIOS = Platform.OS === 'ios';
  const [active, setActive] = useState<T | null>(desired);
  const desiredRef = useRef<T | null>(desired);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  desiredRef.current = desired;

  const clearFallbackTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const notifyDismissed = useCallback(() => {
    clearFallbackTimer();
    setActive(desiredRef.current);
  }, [clearFallbackTimer]);

  useEffect(() => {
    if (!isIOS) return;
    if (desired === active) {
      clearFallbackTimer();
      return;
    }
    if (active === null) {
      clearFallbackTimer();
      setActive(desired);
      return;
    }
    // Dismiss current modal first; onDismiss (or safety timeout) will open desiredRef.current.
    setActive(null);
    clearFallbackTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setActive(desiredRef.current);
    }, IOS_DISMISS_FALLBACK_MS);
  }, [isIOS, desired, active, clearFallbackTimer]);

  useEffect(() => clearFallbackTimer, [clearFallbackTimer]);

  if (!isIOS) {
    return { active: desired, notifyDismissed: NOOP };
  }
  return { active, notifyDismissed };
}
