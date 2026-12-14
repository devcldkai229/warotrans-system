import React, { useEffect } from 'react';
import {
  Platform,
  Pressable,
  StyleProp,
  StyleSheet,
  View,
  ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { SPRING_PRESS, useReducedMotionPreference } from '../motion';
import { ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { ThemeShadows } from '../theme/shadows';
import { useThemedStyles } from '../theme/ThemeContext';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export type CardPadding = 'none' | 'sm' | 'md' | 'lg';

export interface CardProps {
  children: React.ReactNode;
  /** `md` unless a dense list of rows needs to fit more per screen. */
  padding?: CardPadding;
  /** Present → the card becomes tappable. Pressed state is a 2% opacity dip. */
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  /**
   * Gap between the card's own children, in points.
   *
   * This lives on the *inner* wrapper on purpose: `style` lands on the outer
   * card, which is a single child box and therefore has nothing to space out.
   * A `gap` passed in `style` is silently inert, which is how the Home hero
   * card ended up with its rows flush against each other while the stylesheet
   * said otherwise.
   */
  gap?: number;
  /** Extra styles for the inner content wrapper — background wells, insets. */
  contentStyle?: StyleProp<ViewStyle>;
}

/**
 * The default content container: white surface, 1px hairline, one soft shadow.
 *
 * Flat by construction. There is no bevel and no gradient — cards separate
 * themselves from the `#eef1f6` canvas through the border and `shadows.md`, and
 * the caller keeps control of internal rhythm through `padding` and `gap`.
 */
export function Card({
  children,
  padding = 'md',
  onPress,
  disabled = false,
  accessibilityLabel,
  style,
  gap,
  contentStyle,
}: CardProps) {
  const styles = useThemedStyles(createStyles);
  const body = (
    <View style={[styles.inner, paddingStyles[padding], gap !== undefined && { gap }, contentStyle]}>
      {children}
    </View>
  );

  if (!onPress) {
    return <View style={[styles.card, style]}>{body}</View>;
  }

  return (
    <TactilePressableCard
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      style={[styles.card, styles.cardPressable, disabled && styles.disabled, style]}
    >
      {body}
    </TactilePressableCard>
  );
}

function TactilePressableCard({
  onPress,
  disabled,
  accessibilityLabel,
  style,
  children,
}: {
  onPress: () => void;
  disabled: boolean;
  accessibilityLabel?: string;
  style: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const reducedMotion = useReducedMotionPreference();
  const isInteractive = !disabled;
  const pressSV = useSharedValue(0);

  useEffect(() => {
    if (!isInteractive) pressSV.value = 0;
    return () => cancelAnimation(pressSV);
  }, [isInteractive, pressSV]);

  const pressStyle = useAnimatedStyle(
    () => ({
      opacity: disabled ? 0.55 : interpolate(pressSV.value, [0, 1], [1, 0.94]),
      transform: [{ scale: reducedMotion ? 1 : interpolate(pressSV.value, [0, 1], [1, 0.988]) }],
    }),
    Platform.OS === 'web' ? [pressSV, reducedMotion, disabled] : undefined,
  );

  return (
    <AnimatedPressable
      onPress={isInteractive ? onPress : undefined}
      onPressIn={() => {
        if (!isInteractive) return;
        pressSV.value = reducedMotion ? 1 : withSpring(1, SPRING_PRESS);
      }}
      onPressOut={() => {
        pressSV.value = reducedMotion ? 0 : withSpring(0, SPRING_PRESS);
      }}
      disabled={!isInteractive}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={[style, pressStyle]}
    >
      {children}
    </AnimatedPressable>
  );
}

const paddingStyles = StyleSheet.create({
  none: { padding: 0 },
  sm: { padding: 12 },
  md: { padding: 16 },
  lg: { padding: 20 },
});

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.md,
    },
    /** `overflow: hidden` lives on the outer card so the hairline follows the radius. */
    inner: {
      width: '100%',
    },
    /** Touch floor for a pressable card — see the call site for the reasoning. */
    cardPressable: {
      minWidth: 44,
      minHeight: 44,
    },
    pressed: {
      opacity: 0.9,
    },
    disabled: {
      opacity: 0.5,
    },
  });