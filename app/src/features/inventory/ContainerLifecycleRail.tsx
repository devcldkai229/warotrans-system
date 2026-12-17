import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { LivePulseDot } from '../../shared/motion';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { ContainerStatus } from '../../shared/types/contracts';
import { Text } from '../../shared/ui';

export interface ContainerLifecycleRailProps {
  status: ContainerStatus | string;
  inActiveTransport?: boolean;
  hasLocation?: boolean;
  voucherType?: 'INBOUND' | 'OUTBOUND' | null;
  compact?: boolean;
}

type NodeState = 'done' | 'active' | 'transit' | 'warn' | 'danger' | 'idle';

/**
 * Compact 3-stage physical container lifecycle rail: Created -> Stored -> Issued.
 * Shared by the Scan quick-preview BottomSheet and the full Container Digital Twin screen.
 */
export function ContainerLifecycleRail({
  status,
  inActiveTransport = false,
  hasLocation = false,
  voucherType = null,
  compact = false,
}: ContainerLifecycleRailProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const upper = String(status || '').toUpperCase();

  const isIssued = upper === 'ISSUED';
  const isStored = upper === 'STORED';
  const isMoving = upper === 'IN_TRANSIT' || upper === 'RESERVED' || inActiveTransport;
  const isHold = upper === 'HOLD';
  const isOut = upper === 'OUT_OF_SERVICE';
  const isEmpty = upper === 'EMPTY';

  const movingToOutbound = isMoving && (voucherType === 'OUTBOUND' || hasLocation);
  const movingToStorage = isMoving && !movingToOutbound;

  const s0: NodeState = isIssued || isStored || isMoving || isHold || isOut || isEmpty ? 'done' : 'active';
  const s1: NodeState = isIssued
    ? 'done'
    : isStored
      ? 'done'
      : movingToOutbound
        ? 'done'
        : movingToStorage
          ? 'transit'
          : isHold
            ? 'warn'
            : isOut
              ? 'danger'
              : 'idle';
  const s2: NodeState = isIssued ? 'done' : movingToOutbound ? 'transit' : 'idle';

  const line01Active = s1 === 'done' || s1 === 'transit' || s1 === 'warn' || s1 === 'danger';
  const line12Active = s2 === 'done' || s2 === 'transit';

  const stages: Array<{ key: string; label: string; state: NodeState }> = [
    { key: 'created', label: 'Created', state: s0 },
    { key: 'stored', label: 'Stored', state: s1 },
    { key: 'issued', label: 'Issued', state: s2 },
  ];

  const renderNode = (state: NodeState) => {
    if (state === 'transit') {
      return <LivePulseDot color={colors.primary} pulse size={8} />;
    }
    if (state === 'done') {
      return (
        <View style={[styles.node, { backgroundColor: colors.success, borderColor: colors.success }]}>
          <Check size={10} color={colors.textInverse} strokeWidth={3} />
        </View>
      );
    }
    if (state === 'active') {
      return (
        <View style={[styles.node, { backgroundColor: colors.primary, borderColor: colors.primary }]}>
          <View style={[styles.innerPip, { backgroundColor: colors.textInverse }]} />
        </View>
      );
    }
    if (state === 'warn') {
      return (
        <View style={[styles.node, { backgroundColor: colors.warningBg, borderColor: colors.warning }]}>
          <View style={[styles.innerPip, { backgroundColor: colors.warning }]} />
        </View>
      );
    }
    if (state === 'danger') {
      return (
        <View style={[styles.node, { backgroundColor: colors.dangerBg, borderColor: colors.danger }]}>
          <View style={[styles.innerPip, { backgroundColor: colors.danger }]} />
        </View>
      );
    }
    return <View style={[styles.node, styles.nodeIdle]} />;
  };

  return (
    <View style={[styles.railWrap, compact && styles.railWrapCompact]}>
      <View style={styles.trackRow}>
        <View style={styles.nodeSlot}>{renderNode(stages[0].state)}</View>
        <View
          style={[
            styles.connector,
            line01Active && {
              backgroundColor:
                s1 === 'transit'
                  ? colors.primary
                  : s1 === 'warn'
                    ? colors.warning
                    : s1 === 'danger'
                      ? colors.danger
                      : colors.success,
            },
          ]}
        />
        <View style={styles.nodeSlot}>{renderNode(stages[1].state)}</View>
        <View
          style={[
            styles.connector,
            line12Active && {
              backgroundColor: s2 === 'transit' ? colors.primary : colors.success,
            },
          ]}
        />
        <View style={styles.nodeSlot}>{renderNode(stages[2].state)}</View>
      </View>

      <View style={styles.labelsRow}>
        {stages.map((stage, idx) => {
          const isEmphasized = stage.state !== 'idle';
          const textColor =
            stage.state === 'transit'
              ? 'primaryText'
              : stage.state === 'warn'
                ? 'warningText'
                : stage.state === 'danger'
                  ? 'dangerText'
                  : isEmphasized
                    ? 'textPrimary'
                    : 'textMuted';
          return (
            <Text
              key={stage.key}
              variant="caption"
              color={textColor}
              style={[
                styles.stageLabel,
                idx === 1 && styles.stageLabelCenter,
                idx === 2 && styles.stageLabelRight,
              ]}
            >
              {stage.label}
            </Text>
          );
        })}
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    railWrap: {
      gap: 7,
      paddingHorizontal: 13,
      paddingVertical: 11,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    railWrapCompact: {
      paddingVertical: 9,
      paddingHorizontal: 12,
    },
    trackRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 4,
    },
    nodeSlot: {
      width: 18,
      height: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    node: {
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 1.5,
      alignItems: 'center',
      justifyContent: 'center',
    },
    nodeIdle: {
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: colors.surface,
      borderColor: colors.borderStrong,
    },
    innerPip: {
      width: 5,
      height: 5,
      borderRadius: 2.5,
    },
    connector: {
      flex: 1,
      height: 2,
      borderRadius: 1,
      backgroundColor: colors.borderStrong,
      opacity: 0.65,
      marginHorizontal: 4,
    },
    labelsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    stageLabel: {
      flex: 1,
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.65,
      textTransform: 'uppercase',
    },
    stageLabelCenter: {
      textAlign: 'center',
    },
    stageLabelRight: {
      textAlign: 'right',
    },
  });
