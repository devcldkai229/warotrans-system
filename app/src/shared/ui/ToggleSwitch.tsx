import React, { useEffect, useRef } from 'react';
import { Platform, Pressable, StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { SPRING_PRESS, SPRING_SNAP, useReducedMotionPreference } from '../motion';
import type { ThemeColors } from '../theme/colors';
import type { ThemeShadows } from '../theme/shadows';
import { useThemedStyles } from '../theme/ThemeContext';

const TRACK_WIDTH = 46;
const TRACK_HEIGHT = 28;
const TRACK_PADDING = 2;
const THUMB_SIZE = 24;
const SWITCH_TRAVEL = TRACK_WIDTH - TRACK_PADDING * 2 - THUMB_SIZE;

// Apple HIG iOS systemGreen and translucent systemFill tokens
const IOS_GREEN_LIGHT = '#34C759';
const IOS_GREEN_DARK = '#30D158';
const IOS_FILL_LIGHT = 'rgba(120, 120, 128, 0.16)';
const IOS_FILL_DARK = 'rgba(120, 120, 128, 0.32)';

export interface ToggleSwitchProps {
  value: boolean;
  onValueChange: (next: boolean) => void;
  accessibilityLabel: string;
  disabled?: boolean;
}

/**
 * Apple iOS UISwitch-styled toggle with system green active track,
 * white tactile thumb across light/dark modes, press-stretch, and spring motion.
 */
export function ToggleSwitch({
  value,
  onValueChange,
  accessibilityLabel,
  disabled = false,
}: ToggleSwitchProps) {
  const { styles, isDark } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const onColor = isDark ? IOS_GREEN_DARK : IOS_GREEN_LIGHT;
  const offColor = isDark ? IOS_FILL_DARK : IOS_FILL_LIGHT;

  const progress = useSharedValue(value ? 1 : 0);
  const pressedSV = useSharedValue(0);
  const prevValueRef = useRef(value);

  useEffect(() => {
    // Only animate actual value transitions so initial mount stays settled
    if (prevValueRef.current !== value) {
      prevValueRef.current = value;
      progress.value = reducedMotion ? (value ? 1 : 0) : withSpring(value ? 1 : 0, SPRING_SNAP);
    }
  }, [value, reducedMotion, progress]);

  useEffect(() => {
    return () => {
      cancelAnimation(progress);
      cancelAnimation(pressedSV);
    };
  }, [progress, pressedSV]);

  const trackAnimatedStyle = useAnimatedStyle(
    () => ({
      backgroundColor: interpolateColor(progress.value, [0, 1], [offColor, onColor]),
    }),
    Platform.OS === 'web' ? [progress, offColor, onColor] : undefined,
  );

  const thumbAnimatedStyle = useAnimatedStyle(
    () => {
      const stretch = reducedMotion ? 1 : interpolate(pressedSV.value, [0, 1], [1, 1.14]);
      const extraHalf = ((stretch - 1) * THUMB_SIZE) / 2;
      // Anchor stretch inward from whichever side the thumb currently rests on.
      const anchorShift = interpolate(progress.value, [0, 1], [extraHalf, -extraHalf]);
      return {
        transform: [
          { translateX: progress.value * SWITCH_TRAVEL + anchorShift },
          { scaleX: stretch },
        ],
      };
    },
    Platform.OS === 'web' ? [progress, pressedSV, reducedMotion] : undefined,
  );

  return (
    <Pressable
      onPress={() => onValueChange(!value)}
      onPressIn={() => {
        if (!disabled && !reducedMotion) pressedSV.value = withSpring(1, SPRING_PRESS);
      }}
      onPressOut={() => {
        pressedSV.value = reducedMotion ? 0 : withSpring(0, SPRING_PRESS);
      }}
      disabled={disabled}
      hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }}
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => [
        styles.pressable,
        pressed && !disabled && styles.pressablePressed,
        disabled && styles.pressableDisabled,
      ]}
    >
      <Animated.View style={[styles.track, trackAnimatedStyle]}>
        <Animated.View style={[styles.thumb, thumbAnimatedStyle]} />
      </Animated.View>
    </Pressable>
  );
}

const createStyles = (_colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    pressable: {
      justifyContent: 'center',
    },
    pressablePressed: {
      opacity: 0.92,
    },
    pressableDisabled: {
      opacity: 0.45,
    },
    track: {
      width: TRACK_WIDTH,
      height: TRACK_HEIGHT,
      borderRadius: TRACK_HEIGHT / 2,
      padding: TRACK_PADDING,
      justifyContent: 'center',
    },
    thumb: {
      width: THUMB_SIZE,
      height: THUMB_SIZE,
      borderRadius: THUMB_SIZE / 2,
      backgroundColor: '#ffffff',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(0, 0, 0, 0.04)',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: isDark ? 0.32 : 0.18,
      shadowRadius: 3,
      elevation: 2,
    },
  });
