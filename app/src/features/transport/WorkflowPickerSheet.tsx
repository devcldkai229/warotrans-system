import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Check,
  Package,
  X,
  type LucideIcon,
} from 'lucide-react-native';
import type { WorkflowListItem } from '../../shared/api';
import { t } from '../../shared/i18n';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { type ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { CurvedChevronRight, EmptyState, Text } from '../../shared/ui';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { triggerHaptic } from '../../shared/utils/haptics';
import { workflowKindOf, type WorkflowKind } from './composerData';
import { formatWorkflowDisplayName } from './dispatchData';

export const WORKFLOW_KIND_TITLE: Record<WorkflowKind, string> = {
  INBOUND: 'Put away received containers',
  OUTBOUND: 'Bring containers to shipping',
  INTERNAL: 'Move containers between shelves',
  OTHER: 'Move containers',
};

export function workflowKindIcon(kind: WorkflowKind): LucideIcon {
  switch (kind) {
    case 'INBOUND':
      return ArrowDownToLine;
    case 'OUTBOUND':
      return ArrowUpFromLine;
    case 'INTERNAL':
      return ArrowLeftRight;
    default:
      return Package;
  }
}

export interface WorkflowPickerSheetProps {
  workflows: ReadonlyArray<Pick<WorkflowListItem, 'id' | 'code' | 'name'>>;
  selectedWorkflowId?: string;
  readyCounts?: Record<string, number>;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelect: (workflowId: string) => void;
  onClose: () => void;
}

export function WorkflowPickerSheet({
  workflows,
  selectedWorkflowId,
  readyCounts,
  loading = false,
  error = null,
  onRetry,
  onSelect,
  onClose,
}: WorkflowPickerSheetProps) {
  const { styles, colors } = useThemedStyles(createStyles);

  return (
    <BottomSheet autoHeight onClose={onClose} accessibilityLabel="Choose workflow">
      <View style={styles.sheet}>
        <View style={styles.headerRow}>
          <Text variant="title" numberOfLines={1} style={styles.headerTitle}>
            Transport Type
          </Text>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.closeBtnPressed]}
          >
            <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
          </Pressable>
        </View>

        {loading && !workflows.length ? (
          <View style={styles.groupedSurface}>
            {[0, 1, 2].map((slot) => (
              <React.Fragment key={slot}>
                {slot > 0 ? <View style={styles.rowDivider} /> : null}
                <View style={styles.skeletonRow}>
                  <View style={styles.skeletonIcon} />
                  <View style={styles.skeletonTextCol}>
                    <View style={[styles.skeletonBar, styles.skeletonTitle]} />
                    <View style={[styles.skeletonBar, styles.skeletonSub]} />
                  </View>
                </View>
              </React.Fragment>
            ))}
          </View>
        ) : error && !workflows.length ? (
          <EmptyState
            compact
            title="Could Not Load"
            message={error}
            actionTitle={onRetry ? 'Retry' : undefined}
            onAction={onRetry}
          />
        ) : !workflows.length ? (
          <EmptyState
            compact
            title="No Workflows Available"
            message="Publish a transport workflow before creating a request."
          />
        ) : (
          <View style={styles.groupedSurface}>
            {workflows.map((item, index) => {
              const itemKind = workflowKindOf(item.code);
              const Icon = workflowKindIcon(itemKind);
              const isSelected = item.id === selectedWorkflowId;
              const workflowLabel = t(formatWorkflowDisplayName(item.name, item.code));
              const hasReadyCount =
                readyCounts !== undefined &&
                Object.prototype.hasOwnProperty.call(readyCounts, item.id);
              const secondaryLabel = hasReadyCount
                ? `${workflowLabel} · ${t('{count} ready', { count: readyCounts[item.id] })}`
                : workflowLabel;

              return (
                <React.Fragment key={item.id}>
                  {index > 0 ? <View style={styles.rowDivider} /> : null}
                  <Pressable
                    onPress={() => {
                      triggerHaptic('tap');
                      onSelect(item.id);
                    }}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected }}
                    accessibilityLabel={`${t(WORKFLOW_KIND_TITLE[itemKind])}, ${secondaryLabel}`}
                    style={({ pressed }) => [
                      styles.row,
                      isSelected && styles.rowSelected,
                      pressed && styles.rowPressed,
                    ]}
                  >
                    <Icon
                      size={20}
                      strokeWidth={1.9}
                      color={colors.textPrimary}
                    />
                    <View style={styles.rowTextCol}>
                      <Text
                        variant="bodyMedium"
                        fontWeight="600"
                        color={colors.textPrimary}
                        numberOfLines={1}
                      >
                        {WORKFLOW_KIND_TITLE[itemKind]}
                      </Text>
                      <Text
                        variant="caption"
                        color="textSecondary"
                        numberOfLines={1}
                        style={styles.tabularNums}
                      >
                        {secondaryLabel}
                      </Text>
                    </View>
                    {isSelected ? (
                      <Check size={18} color={colors.textPrimary} strokeWidth={2.3} />
                    ) : (
                      <CurvedChevronRight size={16} color={colors.textPrimary} />
                    )}
                  </Pressable>
                </React.Fragment>
              );
            })}
          </View>
        )}
      </View>
    </BottomSheet>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    sheet: {
      paddingHorizontal: 20,
      paddingTop: 2,
      paddingBottom: 8,
      gap: 14,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    headerTitle: {
      flex: 1,
    },
    closeBtn: {
      width: 32,
      height: 32,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    closeBtnPressed: {
      opacity: 0.72,
      transform: [{ scale: 0.94 }],
    },
    groupedSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 58,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    rowSelected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : colors.surfaceSubtle,
    },
    rowPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.11)' : colors.surfaceMuted,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 48,
    },
    rowTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    skeletonRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 58,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    skeletonIcon: {
      width: 20,
      height: 20,
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonTextCol: {
      flex: 1,
      gap: 6,
    },
    skeletonBar: {
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonTitle: {
      width: '68%',
      height: 14,
    },
    skeletonSub: {
      width: '40%',
      height: 12,
    },
  });
