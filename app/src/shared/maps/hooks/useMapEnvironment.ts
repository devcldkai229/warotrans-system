import { useEffect, useState } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';

export function useMapEnvironment(enabled = true) {
  const [now, setNow] = useState(Date.now);
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const [reducedMotion, setReducedMotion] = useState(false);
  const active = appActive && enabled;

  useEffect(() => {
    let mounted = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (mounted) setReducedMotion(value); }).catch(() => {});
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', setReducedMotion);
    const lifecycle = AppState.addEventListener('change', state => setAppActive(state === 'active'));
    return () => { mounted = false; motion.remove(); lifecycle.remove(); };
  }, []);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  return { now, active, reducedMotion };
}
