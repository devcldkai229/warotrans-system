import { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

function readInitialWebReducedMotion(): boolean {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.matchMedia) {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Reactive reduced-motion preference across Android, iOS, and Web.
 * Unlike Reanimated's static `useReducedMotion()`, this updates immediately
 * if the operator toggles OS reduced-motion while the app is open.
 */
export function useReducedMotionPreference(): boolean {
  const [reduced, setReduced] = useState<boolean>(readInitialWebReducedMotion);

  useEffect(() => {
    let active = true;

    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.matchMedia) {
      try {
        const query = window.matchMedia('(prefers-reduced-motion: reduce)');
        setReduced(query.matches);
        const onChange = (event: MediaQueryListEvent) => {
          if (active) setReduced(event.matches);
        };
        if (typeof query.addEventListener === 'function') {
          query.addEventListener('change', onChange);
          return () => {
            active = false;
            query.removeEventListener('change', onChange);
          };
        }
        query.addListener?.(onChange);
        return () => {
          active = false;
          query.removeListener?.(onChange);
        };
      } catch {
        return undefined;
      }
    }

    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setReduced(Boolean(enabled));
      })
      .catch(() => {});

    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
      if (active) setReduced(Boolean(enabled));
    });

    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);

  return reduced;
}
