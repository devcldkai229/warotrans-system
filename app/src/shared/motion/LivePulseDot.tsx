import React, { useEffect } from 'react';
import { Platform, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { useReducedMotionPreference } from './useReducedMotionPreference';

export interface LivePulseDotProps {
  color: string;
  /** Only pulses when representing an actively live or awaiting-action state. */
  pulse?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
}

/**
 * Restrained live telemetry indicator dot with a slow breathing sonar halo.
 * Runs purely on the GPU UI thread and settles to a static dot when idle or
 * when OS Reduce Motion is enabled.
 */
export function LivePulseDot({
  color,
  pulse = true,
  size = 7,
  style,
}: LivePulseDotProps) {
  const reducedMotion = useReducedMotionPreference();
  const active = pulse && !reducedMotion;
  const phase = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(phase);
    if (!active) {
      phase.value = 0;
      return;
    }
    phase.value = 0;
    phase.value = withRepeat(
      withTiming(1, {
        duration: 2100,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      }),
      -1,
      false,
    );
    return () => cancelAnimation(phase);
  }, [active, phase]);

  const haloStyle = useAnimatedStyle(
    () => ({
      opacity: active ? interpolate(phase.value, [0, 0.2, 1], [0.42, 0.34, 0]) : 0,
      transform: [{ scale: active ? interpolate(phase.value, [0, 1], [1, 2.35]) : 1 }],
    }),
    Platform.OS === 'web' ? [active, phase] : undefined,
  );

  const boxSize = Math.max(size + 6, 12);

  return (
    <View
      style={[styles.slot, { width: boxSize, height: boxSize }, style]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {active ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.halo,
            {
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: color,
            },
            haloStyle,
          ]}
        />
      ) : null}
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  slot: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  halo: {
    position: 'absolute',
  },
});
