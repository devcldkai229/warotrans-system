import React, { useEffect } from 'react';
import { Platform } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { CurvedChevronDown } from '../ui/icons/CurvedArrow';
import { EASE_OUT } from './motion';
import { useReducedMotionPreference } from './useReducedMotionPreference';

export interface RotatingChevronProps {
  expanded: boolean;
  size?: number;
  color: string;
}

/** GPU-rotated chevron (0deg -> 180deg) for accordions and inline disclosure controls. */
export function RotatingChevron({ expanded, size = 15, color }: RotatingChevronProps) {
  const reducedMotion = useReducedMotionPreference();
  const rot = useSharedValue(expanded ? 180 : 0);

  useEffect(() => {
    rot.value = reducedMotion
      ? expanded
        ? 180
        : 0
      : withTiming(expanded ? 180 : 0, { duration: 180, easing: EASE_OUT });
    return () => cancelAnimation(rot);
  }, [expanded, reducedMotion, rot]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ rotate: `${rot.value}deg` }] }),
    Platform.OS === 'web' ? [rot] : undefined,
  );

  return (
    <Animated.View style={animStyle}>
      <CurvedChevronDown size={size} color={color} />
    </Animated.View>
  );
}
