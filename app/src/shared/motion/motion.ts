import { Easing, ReduceMotion } from 'react-native-reanimated';

/**
 * Calm Operations motion tokens.
 *
 * Crisp, critically damped industrial feel: fast start, clean settle, zero toy bounce.
 * Every token embeds `reduceMotion: ReduceMotion.System` alongside JS-side
 * `useReducedMotionPreference()` fallbacks for web and runtime toggles.
 */
export const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
export const EASE_IN_OUT = Easing.bezier(0.4, 0, 0.2, 1);

export const SPRING_PRESS = {
  damping: 22,
  stiffness: 460,
  mass: 0.7,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

export const SPRING_SNAP = {
  duration: 240,
  dampingRatio: 0.92,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

export const SPRING_SHEET = {
  damping: 28,
  stiffness: 320,
  mass: 0.9,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

export const SPRING_POP = {
  damping: 16,
  stiffness: 300,
  mass: 0.75,
  reduceMotion: ReduceMotion.System,
} as const;

export const TIMING_FAST = {
  duration: 150,
  easing: EASE_OUT,
  reduceMotion: ReduceMotion.System,
} as const;

export const TIMING_STANDARD = {
  duration: 220,
  easing: EASE_OUT,
  reduceMotion: ReduceMotion.System,
} as const;

export const TIMING_METER = {
  duration: 320,
  easing: EASE_OUT,
  reduceMotion: ReduceMotion.System,
} as const;

export const TIMING_EXIT = {
  duration: 140,
  easing: EASE_OUT,
  reduceMotion: ReduceMotion.System,
} as const;
