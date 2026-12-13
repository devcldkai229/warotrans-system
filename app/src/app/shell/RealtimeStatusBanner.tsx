import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { WifiOff } from 'lucide-react-native';
import { useNavigation } from '../navigation/NavigationContext';
import { t } from '../../shared/i18n';
import { useRealtimeEvents } from '../../shared/realtime';
import { ThemeColors } from '../../shared/theme/colors';
import { useTopInset } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { CurvedChevronRight, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';

interface RealtimeStatusBannerProps {
  mode: 'bar' | 'floating';
}

const RECONNECT_GRACE_MS = 2500;
const INITIAL_GRACE_MS = 5000;

/**
 * Calm, low-noise banner shown when SignalR live updates disconnect past a short
 * grace window (so cold-start connection or brief Wi-Fi handoffs never flash).
 */
export function RealtimeStatusBanner({ mode }: RealtimeStatusBannerProps) {
  const { isConnected } = useRealtimeEvents();
  const { navigate } = useNavigation();
  const topInset = useTopInset();
  const { styles, colors } = useThemedStyles(createStyles);
  const hasConnectedRef = useRef(isConnected);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (isConnected) {
      hasConnectedRef.current = true;
      setVisible(false);
      return;
    }

    const delayMs = hasConnectedRef.current ? RECONNECT_GRACE_MS : INITIAL_GRACE_MS;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [isConnected]);

  if (!visible) return null;

  const content = (
    <Pressable
      onPress={() => {
        triggerHaptic('tap');
        navigate('offline_hud');
      }}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={t('Tap to check connection status')}
      accessibilityLiveRegion="polite"
      style={({ pressed }) => [
        mode === 'bar' ? styles.bar : styles.pill,
        pressed && styles.pressed,
      ]}
    >
      <WifiOff size={14} color={colors.warningText} strokeWidth={2.2} />
      <Text variant="caption" fontWeight="600" color="warningText" numberOfLines={1} style={styles.label}>
        Live updates paused · Reconnecting…
      </Text>
      <CurvedChevronRight size={14} color={colors.warningText} />
    </Pressable>
  );

  if (mode === 'floating') {
    return (
      <View pointerEvents="box-none" style={[styles.floatingWrap, { top: topInset + 60 }]}>
        {content}
      </View>
    );
  }

  return content;
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 36,
      paddingHorizontal: 16,
      paddingVertical: 6,
      backgroundColor: colors.warningBg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.warningBorder,
      zIndex: 25,
    },
    floatingWrap: {
      position: 'absolute',
      left: 16,
      right: 16,
      zIndex: 40,
      alignItems: 'center',
    },
    pill: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 38,
      paddingHorizontal: 14,
      paddingVertical: 7,
      borderRadius: radii.full,
      backgroundColor: isDark ? 'rgba(45, 34, 18, 0.95)' : colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
      ...shadows.md,
    },
    label: {
      flex: 1,
      minWidth: 0,
    },
    pressed: {
      opacity: 0.78,
    },
  });
