import { StyleSheet } from 'react-native';
import { ThemeColors } from '../../shared/theme/colors';
import { ThemeShadows } from '../../shared/theme/shadows';
import { radii } from '../../shared/theme/radii';

export const createVoucherStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
    flex: { flex: 1, minWidth: 0, gap: 4 },
    iconButton: {
      minHeight: 44,
      minWidth: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radii.md,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    error: {
      padding: 12,
      gap: 10,
      backgroundColor: colors.dangerBg,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder,
    },
    formSection: { gap: 16 },
    containerRow: {
      paddingVertical: 14,
      gap: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.rowSeparator,
    },
    reviewCard: { borderCurve: 'continuous', ...shadows.sm },
    batchStatBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    summaryRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.rowSeparator,
    },
    summaryIcon: {
      width: 36,
      height: 36,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    summaryInfo: { flex: 1, minWidth: 0, gap: 2 },
    summaryMetrics: { alignItems: 'flex-end', gap: 2, flexShrink: 0 },
    tabular: { fontVariant: ['tabular-nums'] },
    stat: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  });
