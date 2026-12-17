import React, { useEffect, useState } from 'react';
import { Platform, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { TIMING_METER, useReducedMotionPreference } from '../motion';
import { SemanticTone, ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { useThemeColors } from '../theme/ThemeContext';

/** `primary` is the default fill; the semantic tones drive status meters. */
export type MeterTone = 'primary' | SemanticTone;

export interface ProgressMeterProps {
  /** Completion in percent. Clamped to 0-100 so a bad DTO cannot overflow the track. */
  value: number;
  /** Fill tone. `primary` unless the meter is reporting battery or a hold. */
  tone?: MeterTone;
  /** Track (unfilled) colour. Defaults to `surfaceMuted`. */
  trackColor?: string;
  /** Bar thickness. 4pt by default — a meter, not a progress dialog. */
  height?: number;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

function getToneFill(colors: ThemeColors): Record<MeterTone, string> {
  return {
    primary: colors.primary,
    neutral: colors.textMuted,
    info: colors.info,
    success: colors.success,
    warning: colors.warning,
    danger: colors.danger,
  };
}

export function ProgressMeter({
  value,
  tone = 'primary',
  trackColor,
  height = 4,
  accessibilityLabel,
  style,
}: ProgressMeterProps) {
  const colors = useThemeColors();
  const reducedMotion = useReducedMotionPreference();
  const resolvedTrackColor = trackColor ?? colors.surfaceMuted;
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const fraction = clamped / 100;
  const [trackWidth, setTrackWidth] = useState(0);
  const progressSV = useSharedValue(fraction);

  useEffect(() => {
    progressSV.value = reducedMotion ? fraction : withTiming(fraction, TIMING_METER);
  }, [fraction, reducedMotion, progressSV]);

  useEffect(() => {
    return () => cancelAnimation(progressSV);
  }, [progressSV]);

  const fillStyle = useAnimatedStyle(
    () => {
      const ratio = progressSV.value;
      if (trackWidth <= 0) {
        return { opacity: ratio > 0 ? 1 : 0, transform: [{ scaleX: ratio }] };
      }
      const half = trackWidth / 2;
      return {
        opacity: ratio > 0.001 ? 1 : 0,
        transform: [{ translateX: -half }, { scaleX: ratio }, { translateX: half }],
      };
    },
    Platform.OS === 'web' ? [progressSV, trackWidth] : undefined,
  );

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: clamped }}
      onLayout={(event) => {
        const w = event.nativeEvent.layout.width;
        if (w > 0 && Math.abs(w - trackWidth) > 0.5) setTrackWidth(w);
      }}
      style={[
        styles.track,
        { height, backgroundColor: resolvedTrackColor },
        style,
      ]}
    >
      <Animated.View
        style={[
          styles.fill,
          { backgroundColor: getToneFill(colors)[tone] },
          trackWidth > 0 ? { width: '100%' } : { width: `${clamped}%` },
          trackWidth > 0 ? fillStyle : undefined,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    width: '100%',
    borderRadius: radii.pill,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: radii.pill,
  },
});