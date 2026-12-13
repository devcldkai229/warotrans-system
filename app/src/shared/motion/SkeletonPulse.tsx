import React, { useEffect } from 'react';
import { Platform, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { useThemedStyles } from '../theme/ThemeContext';
import { useReducedMotionPreference } from './useReducedMotionPreference';

interface SkeletonPulseProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * Calm GPU-composited opacity pulse wrapper for card-shaped loading placeholders.
 * Pauses into a steady muted surface when OS Reduce Motion is enabled.
 */
export function SkeletonPulse({ children, style }: SkeletonPulseProps) {
  const reducedMotion = useReducedMotionPreference();
  const opacity = useSharedValue(reducedMotion ? 0.65 : 0.45);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(opacity);
      opacity.value = 0.65;
      return;
    }
    opacity.value = 0.45;
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.88, {
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          reduceMotion: ReduceMotion.System,
        }),
        withTiming(0.45, {
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          reduceMotion: ReduceMotion.System,
        }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reducedMotion]);

  const pulseStyle = useAnimatedStyle(
    () => ({ opacity: opacity.value }),
    Platform.OS === 'web' ? [opacity] : undefined,
  );

  return (
    <Animated.View style={[pulseStyle, style]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {children}
    </Animated.View>
  );
}

interface SkeletonCardRowsProps {
  count?: number;
  style?: StyleProp<ViewStyle>;
}

/** Ready-made card list skeleton matching WaroTrans's grouped inset row silhouette. */
export function SkeletonCardList({ count = 4, style }: SkeletonCardRowsProps) {
  const styles = useThemedStyles(createStyles);
  const rows = Array.from({ length: count }, (_, idx) => idx);

  return (
    <SkeletonPulse style={[styles.surface, style]}>
      {rows.map((slot) => (
        <React.Fragment key={slot}>
          {slot > 0 ? <View style={styles.divider} /> : null}
          <View style={styles.row}>
            <View style={styles.badge} />
            <View style={styles.textCol}>
              <View style={styles.topLine}>
                <View style={[styles.bar, styles.codeBar]} />
                <View style={styles.pillBar} />
              </View>
              <View style={[styles.bar, styles.subBar]} />
              <View style={[styles.bar, styles.metaBar]} />
            </View>
          </View>
        </React.Fragment>
      ))}
    </SkeletonPulse>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    surface: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 58,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 14,
    },
    badge: {
      width: 34,
      height: 34,
      borderRadius: radii.control,
      backgroundColor: colors.surfaceMuted,
    },
    textCol: {
      flex: 1,
      gap: 7,
    },
    topLine: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    bar: {
      height: 11,
      borderRadius: 5.5,
      backgroundColor: colors.surfaceMuted,
    },
    codeBar: {
      width: '44%',
      height: 13,
    },
    pillBar: {
      width: 68,
      height: 20,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceMuted,
    },
    subBar: {
      width: '76%',
    },
    metaBar: {
      width: '52%',
    },
  });
