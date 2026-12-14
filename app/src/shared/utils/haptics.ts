import * as Haptics from 'expo-haptics';
import { Platform, Vibration } from 'react-native';

export type HapticType = 'tap' | 'tick' | 'hold' | 'success' | 'warning' | 'error';

/**
 * Trigger calibrated tactile haptic feedback via hardware Haptics APIs (with Vibration fallback).
 * Routine interactions (tap, tick) remain silent on phones to prevent motor spam during shifts.
 * High-impact operational events (hold checkpoint, scan/confirm success, warnings, errors) fire crisp hardware haptics.
 */
export function triggerHaptic(type: HapticType = 'tap') {
  if (Platform.OS === 'web') return;
  try {
    switch (type) {
      case 'tick':
      case 'tap':
        // Silenced on mobile devices to prevent excessive buzz on physical smartphones
        break;
      case 'hold':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          try { Vibration.vibrate(Platform.OS === 'ios' ? 8 : [0, 10]); } catch {}
        });
        break;
      case 'success':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {
          try { Vibration.vibrate(Platform.OS === 'ios' ? 10 : [0, 12]); } catch {}
        });
        break;
      case 'warning':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {
          try { Vibration.vibrate(Platform.OS === 'ios' ? 15 : [0, 18]); } catch {}
        });
        break;
      case 'error':
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {
          try { Vibration.vibrate([0, 20, 30, 20]); } catch {}
        });
        break;
      default:
        break;
    }
  } catch {
    // Graceful fallback on devices without haptic hardware
  }
}
