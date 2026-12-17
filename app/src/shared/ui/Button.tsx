import { LucideIcon } from 'lucide-react-native';
import React, { useEffect } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleProp,
  StyleSheet,
  TextStyle,
  View,
  ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { SPRING_PRESS, TIMING_FAST, useReducedMotionPreference } from '../motion';
import { radii } from '../theme/radii';
import { useThemeColors } from '../theme/ThemeContext';
import { Text, TextColor } from './Text';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'success';
export type ButtonSize = 'sm' | 'md' | 'lg';
export type ButtonIconComponent =
  | LucideIcon
  | React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

export interface ButtonProps {
  /** The action, as a verb: "Start Handover", "Report Exception". */
  title: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Icon component, e.g. `Play` from `lucide-react-native` or `CurvedArrowRight`. */
  icon?: ButtonIconComponent;
  iconPosition?: 'left' | 'right';
  disabled?: boolean;
  loading?: boolean;
  /** Stretch to the container width. Use for the single primary action on a screen. */
  fullWidth?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
}

/**
 * The app's action control.
 *
 * Flat by design: a 1px hairline (or no border at all) plus one soft shadow
 * step. The old bevelled bottom edge is gone — a bevel reads as "physical key"
 * and fights the calmer surface language.
 *
 * Touch targets: 44pt at `size="sm"`, 48pt at `size="md"` — the size every
 * primary action uses — and 52pt at `size="lg"`, so a primary CTA is
 * comfortably hittable one-handed on a PDA without looking down.
 *
 * `loading` keeps the label in place and swaps the icon for a spinner: a button
 * that changes width mid-tap makes the operator re-aim their thumb.
 */
export function Button({
  title,
  onPress,
  variant = 'primary',
  size = 'md',
  icon: Icon,
  iconPosition = 'left',
  disabled = false,
  loading = false,
  fullWidth = false,
  accessibilityLabel,
  style,
  textStyle,
}: ButtonProps) {
  const colors = useThemeColors();
  const reducedMotion = useReducedMotionPreference();
  const isInteractive = !disabled && !loading;
  const tone = getTone(colors)[variant];
  const metrics = SIZE_METRICS[size];
  const IconCmp = Icon;
  const iconSize = metrics.icon;
  const pressSV = useSharedValue(0);

  useEffect(() => {
    if (!isInteractive) {
      pressSV.value = withTiming(0, TIMING_FAST);
    }
    return () => cancelAnimation(pressSV);
  }, [isInteractive, pressSV]);

  const isFilledVariant = variant === 'primary' || variant === 'danger' || variant === 'success';
  const showDisabledLook = disabled && !loading;
  const labelColor: TextColor = showDisabledLook ? colors.textMuted : tone.text;

  const pressStyle = useAnimatedStyle(
    () => {
      const p = pressSV.value;
      const scale = reducedMotion ? 1 : interpolate(p, [0, 1], [1, 0.975]);
      const opacity = showDisabledLook
        ? isFilledVariant
          ? 1
          : 0.55
        : interpolate(p, [0, 1], [1, 0.9]);
      return {
        opacity,
        transform: [{ scale }],
      };
    },
    Platform.OS === 'web' ? [pressSV, reducedMotion, showDisabledLook, isFilledVariant] : undefined,
  );

  const iconNode = loading ? (
    <ActivityIndicator size="small" color={labelColor} />
  ) : IconCmp ? (
    <IconCmp size={iconSize} color={labelColor} strokeWidth={2.2} />
  ) : null;

  const disabledFilledContainer: ViewStyle | false =
    showDisabledLook && isFilledVariant
      ? {
          backgroundColor: colors.surfaceMuted,
          borderColor: colors.border,
        }
      : false;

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
      accessibilityLabel={translateText(accessibilityLabel ?? title)}
      accessibilityState={{ disabled, busy: loading }}
      style={[
        styles.base,
        tone.container,
        disabledFilledContainer,
        sizeStyles[size],
        fullWidth && styles.fullWidth,
        pressStyle,
        style,
      ]}
    >
      <View style={[styles.row, metrics.rowGap]}>
        {iconNode && iconPosition === 'left' ? <View style={styles.slot}>{iconNode}</View> : null}
        <Text
          variant={metrics.variant}
          color={labelColor}
          textAlign="center"
          style={[styles.label, textStyle]}
        >
          {title}
        </Text>
        {iconNode && iconPosition === 'right' ? <View style={styles.slot}>{iconNode}</View> : null}
      </View>
    </AnimatedPressable>
  );
}

/** Per-variant container + foreground. Kept in one table so they cannot drift. */
function getTone(colors: ThemeColors): Record<ButtonVariant, { container: ViewStyle; text: TextColor }> {
  return {
    primary: {
      container: {
        backgroundColor: colors.darkAction,
        borderWidth: 1,
        borderColor: colors.darkActionBorder,
      },
      text: colors.darkActionText,
    },
    secondary: {
      container: { backgroundColor: colors.surfaceSubtle, borderColor: colors.border },
      text: colors.textPrimary,
    },
    outline: {
      container: { backgroundColor: 'transparent', borderColor: colors.primaryBorder },
      text: colors.primaryText,
    },
    ghost: {
      container: { backgroundColor: 'transparent', borderColor: 'transparent' },
      text: colors.primaryText,
    },
    danger: {
      container: { backgroundColor: colors.danger, borderColor: colors.danger },
      text: '#ffffff',
    },
    success: {
      container: { backgroundColor: colors.success, borderColor: colors.success },
      text: colors.textInverse,
    },
  };
}

const SIZE_METRICS: Record<ButtonSize, { icon: number; variant: 'label' | 'bodyMedium' | 'headline'; rowGap: ViewStyle }> = {
  sm: { icon: 16, variant: 'label', rowGap: { gap: 6 } },
  md: { icon: 18, variant: 'bodyMedium', rowGap: { gap: 8 } },
  lg: { icon: 20, variant: 'headline', rowGap: { gap: 10 } },
};

const sizeStyles = StyleSheet.create({
  sm: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.control,
  },
  /**
   * 48pt, not 44. This is the size every primary action on a card or a sheet
   * uses ("Start Handover", "Inspect Issue"), and it is the one an operator
   * hits while holding a scanner in the other hand. 44pt is the general
   * minimum; a primary action gets the Material/iOS comfortable target.
   */
  md: {
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: radii.control,
  },
  lg: {
    minHeight: 52,
    paddingHorizontal: 24,
    paddingVertical: 14,
    borderRadius: radii.md,
  },
});

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    // A short label ("OK", "Cancel") would otherwise produce a ~60x44 control;
    // the 44pt floor keeps every button, whatever its text, thumb-sized.
    minWidth: 44,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 1,
    minWidth: 0,
  },
  /**
   * The icon slot keeps its width when the label wraps, and `flexShrink: 0`
   * stops the glyph from being squashed by a long label.
   */
  /**
   * The label is the only element allowed to give up width: it wraps inside the
   * pill instead of escaping it. `textAlign: center` keeps a wrapped label
   * centred, which a plain RN `Text` would left-align.
   */
  label: {
    flexShrink: 1,
    textAlign: 'center',
  },
  slot: {
    flexShrink: 0,
  },
  fullWidth: {
    alignSelf: 'stretch',
    width: '100%',
  },
  /** Subtle mechanical press: 2% travel, no colour swap. */
  pressed: {
    opacity: 0.88,
    transform: [{ scale: 0.98 }],
  },
});