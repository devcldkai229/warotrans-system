import { useCameraPermissions } from 'expo-camera';
import { useEffect } from 'react';
import { AppState, Linking } from 'react-native';

/**
 * The camera permission as the phone has it. The phone asks the person the first time; after a refusal, and to take the
 * permission back, only the phone's own settings can change it, so they are opened.
 */
export function useCameraAccess(active: boolean): { allowed: boolean; toggle: () => Promise<void> } {
  const [permission, request, refresh] = useCameraPermissions();

  useEffect(() => {
    if (!active) return;
    void refresh().catch(() => {});
    // Back from the phone's settings.
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') void refresh().catch(() => {});
    });
    return () => sub.remove();
  }, [active, refresh]);

  const toggle = async () => {
    if (permission?.granted || permission?.canAskAgain === false) {
      await Linking.openSettings();
      return;
    }
    await request();
  };

  return { allowed: permission?.granted === true, toggle };
}
