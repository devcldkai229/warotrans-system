import React from 'react';
import { StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Svg, { Line } from 'react-native-svg';
import type { ThemeColors } from '../theme/colors';
import { useThemedStyles } from '../theme/ThemeContext';

export interface ReceiptSeamProps {
  /** Optional container override; defaults to full-bleed inside a bordered card (`overflow: 'hidden'`). */
  style?: StyleProp<ViewStyle>;
}

/**
 * Perforated electronic slip divider with subtle inward semicircular cutouts.
 *
 * Uses SVG `strokeDasharray` instead of React Native `borderStyle: 'dashed'`
 * because Android silently flattens 1px dashed borders on Views to solid lines.
 */
export function ReceiptSeam({ style }: ReceiptSeamProps) {
  const { styles, colors } = useThemedStyles(createStyles);

  return (
    <View
      style={[styles.wrap, style]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[styles.notch, styles.notchLeft]} />
      <View style={styles.lineWrap}>
        <Svg height={2} width="100%">
          <Line
            x1="0"
            y1="1"
            x2="100%"
            y2="1"
            stroke={colors.borderStrong}
            strokeOpacity={0.55}
            strokeWidth={1.1}
            strokeDasharray="5 4"
          />
        </Svg>
      </View>
      <View style={[styles.notch, styles.notchRight]} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    wrap: {
      height: 16,
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      position: 'relative',
    },
    lineWrap: {
      flex: 1,
      paddingHorizontal: 14,
      justifyContent: 'center',
    },
    notch: {
      position: 'absolute',
      width: 14,
      height: 14,
      borderRadius: 7,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      top: 1,
    },
    notchLeft: {
      left: -7,
    },
    notchRight: {
      right: -7,
    },
  });
