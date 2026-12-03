import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextStyle,
  View,
  ViewStyle,
} from 'react-native';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { useThemedStyles } from '../theme/ThemeContext';
import { typography } from '../theme/typography';

interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'outline' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  disabled?: boolean;
  loading?: boolean;
  icon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  style?: ViewStyle;
  textStyle?: TextStyle;
}

export function Button({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  icon,
  rightIcon,
  style,
  textStyle,
}: ButtonProps) {
  const { baseStyles, pressedStyles, textStyles, colors } = useThemedStyles(createButtonStyles);
  const isInteractive = !disabled && !loading;
  const resolvedLabel = translateText(label);

  return (
    <Pressable
      onPress={isInteractive ? onPress : undefined}
      disabled={!isInteractive}
      accessibilityRole="button"
      accessibilityLabel={resolvedLabel}
      accessibilityState={{ disabled: !isInteractive, busy: loading }}
      style={({ pressed }) => [
        baseStyles.base,
        baseStyles[variant],
        baseStyles[size],
        style,
        disabled && baseStyles.disabled,
        pressed && isInteractive && pressedStyles[variant],
      ]}
    >
      {loading ? (
        <ActivityIndicator
          size="small"
          color={
            variant === 'primary'
              ? colors.darkActionText
              : variant === 'danger'
              ? '#ffffff'
              : colors.primary
          }
        />
      ) : (
        <View style={baseStyles.contentRow}>
          {icon && <View style={baseStyles.iconLeft}>{icon}</View>}
          <Text
            style={[
              textStyles.base,
              textStyles[variant],
              textStyles[size],
              disabled && textStyles.disabled,
              textStyle,
            ]}
          >
            {resolvedLabel}
          </Text>
          {rightIcon && <View style={baseStyles.iconRight}>{rightIcon}</View>}
        </View>
      )}
    </Pressable>
  );
}

const createButtonStyles = (colors: ThemeColors) => ({
  baseStyles: StyleSheet.create({
    base: {
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      flexDirection: 'row',
    },
    primary: {
      backgroundColor: colors.darkAction,
      borderWidth: 1,
      borderColor: colors.darkActionBorder,
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.15,
      shadowRadius: 4,
      elevation: 3,
    },
    secondary: {
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    outline: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: colors.primaryBorder,
    },
    danger: {
      backgroundColor: colors.danger,
      borderWidth: 1,
      borderColor: colors.danger,
    },
    sm: {
      paddingVertical: 8,
      paddingHorizontal: 14,
    },
    md: {
      paddingVertical: 12,
      paddingHorizontal: 20,
    },
    lg: {
      minHeight: 54,
      paddingVertical: 15,
      paddingHorizontal: 24,
    },
    disabled: {
      backgroundColor: colors.surfaceMuted,
      borderColor: colors.border,
      opacity: 0.5,
      shadowOpacity: 0,
      elevation: 0,
    },
    contentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 1,
      minWidth: 0,
    },
    iconLeft: {
      marginRight: 8,
      flexShrink: 0,
    },
    iconRight: {
      marginLeft: 8,
      flexShrink: 0,
    },
  }),
  pressedStyles: StyleSheet.create({
    primary: {
      backgroundColor: colors.darkActionPressed,
      transform: [{ scale: 0.985 }],
      shadowOpacity: 0.05,
      elevation: 1,
    },
    secondary: {
      backgroundColor: colors.surfaceMuted,
      transform: [{ scale: 0.98 }],
    },
    outline: {
      backgroundColor: colors.primaryLight,
      transform: [{ scale: 0.98 }],
    },
    danger: {
      opacity: 0.88,
      transform: [{ scale: 0.98 }],
    },
  }),
  textStyles: StyleSheet.create({
    base: {
      fontWeight: '600',
      fontFamily: typography.fontSans,
      letterSpacing: 0,
      textAlign: 'center',
      flexShrink: 1,
    },
    primary: {
      color: colors.darkActionText,
    },
    secondary: {
      color: colors.textPrimary,
    },
    outline: {
      color: colors.primaryText,
    },
    danger: {
      color: '#ffffff',
    },
    sm: {
      fontSize: 13,
      fontWeight: '600',
      fontFamily: typography.fontSans,
    },
    md: {
      fontSize: 14,
      fontWeight: '600',
      fontFamily: typography.fontSans,
    },
    lg: {
      fontSize: 15,
      fontWeight: '700',
      letterSpacing: 0,
      fontFamily: typography.fontSans,
    },
    disabled: {
      color: colors.textMuted,
    },
  }),
});

