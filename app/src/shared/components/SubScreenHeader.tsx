import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { radii } from '../theme/radii';
import { ThemeShadows } from '../theme/shadows';
import { useTopInset } from '../theme/layout';
import { useThemedStyles } from '../theme/ThemeContext';
import { CurvedArrowLeft } from '../ui/icons/CurvedArrow';
import { Text } from '../ui/Text';

interface SubScreenHeaderProps {
  label?: string;
  title: string;
  onBack: () => void;
  rightAction?: React.ReactNode;
}

const HEADER_CONTENT = 56;

export function SubScreenHeader({
  label,
  title,
  onBack,
  rightAction,
}: SubScreenHeaderProps) {
  const topInset = useTopInset();
  const { styles, colors } = useThemedStyles(createStyles);

  return (
    <View style={[styles.header, { paddingTop: topInset, minHeight: topInset + HEADER_CONTENT }]}>
      <View style={styles.leftGroup}>
        <Pressable
          onPress={onBack}
          hitSlop={6}
          style={({ pressed }) => [
            styles.backBtn,
            pressed && styles.backBtnPressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel={translateText('Go back')}
        >
          <CurvedArrowLeft size={20} color={colors.textPrimary} />
        </Pressable>

        <View style={styles.titleGroup}>
          {label ? (
            <Text variant="caption" color={colors.textSecondary} numberOfLines={1} style={styles.eyebrow}>
              {label}
            </Text>
          ) : null}
          <Text variant="headline" color={colors.textPrimary} numberOfLines={1} style={styles.title}>
            {title}
          </Text>
        </View>
      </View>

      {rightAction && <View style={styles.rightAction}>{rightAction}</View>}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: isDark ? colors.background : colors.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      paddingHorizontal: 16,
      paddingBottom: 10,
      zIndex: 30,
      ...(isDark ? null : shadows.sm),
    },
    leftGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      flex: 1,
      minWidth: 0,
    },
    backBtn: {
      width: 38,
      height: 38,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    backBtnPressed: {
      opacity: 0.72,
      transform: [{ scale: 0.94 }],
    },
    titleGroup: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    eyebrow: {
      fontWeight: '600',
      letterSpacing: 0.2,
    },
    title: {
      fontWeight: '700',
    },
    rightAction: {
      marginLeft: 8,
    },
  });
