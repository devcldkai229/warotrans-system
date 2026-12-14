import React, { useEffect, useRef } from 'react';
import { Platform, StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { Check } from 'lucide-react-native';
import { useThemeColors } from '../theme/ThemeContext';
import { SPRING_POP } from './motion';
import { useReducedMotionPreference } from './useReducedMotionPreference';

export interface AnimatedCheckboxProps {
  checked: boolean;
  size?: number;
}

/**
 * Tactile selection checkbox with a subtle spring pop when toggled on.
 * Stays static on initial mount and respects OS Reduce Motion.
 */
export function AnimatedCheckbox({ checked, size = 22 }: AnimatedCheckboxProps) {
  const colors = useThemeColors();
  const reducedMotion = useReducedMotionPreference();
  const prevRef = useRef(checked);
  const scale = useSharedValue(1);

  useEffect(() => {
    const flippedOn = !prevRef.current && checked;
    prevRef.current = checked;
    if (flippedOn && !reducedMotion) {
      scale.value = 0.82;
      scale.value = withSpring(1, SPRING_POP);
    }
    return () => cancelAnimation(scale);
  }, [checked, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  return (
    <Animated.View
      style={[
        styles.box,
        {
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.27),
          borderColor: checked ? colors.darkAction : colors.borderStrong,
          backgroundColor: checked ? colors.darkAction : colors.surface,
        },
        animStyle,
      ]}
    >
      {checked ? (
        <Check size={Math.round(size * 0.64)} strokeWidth={2.6} color={colors.darkActionText} />
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 1.8,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});
