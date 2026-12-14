import { useEffect } from 'react';
import { Platform } from 'react-native';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

/**
 * Keeps the native mobile screen awake while an operational monitoring view
 * (live warehouse map, manual teleop, barcode scanner) is actively visible.
 */
export function useScreenKeepAwake(tag: string, active = true): void {
  useEffect(() => {
    if (Platform.OS === 'web' || !active) return;
    let released = false;
    void activateKeepAwakeAsync(tag).catch(() => {});
    return () => {
      if (!released) {
        released = true;
        void deactivateKeepAwake(tag).catch(() => {});
      }
    };
  }, [tag, active]);
}
