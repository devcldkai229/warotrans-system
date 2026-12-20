import React, { useEffect, useRef } from 'react';
import { Platform, StyleProp, StyleSheet, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SPRING_POP, SPRING_PRESS, useReducedMotionPreference } from '../motion';
import { SemanticTone, ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { radii } from '../theme/radii';
import { useTheme } from '../theme/ThemeContext';
import {
  ContainerStatus,
  JobContainerStatus,
  JobStatus,
  JobStepStatus,
  JobTaskStatus,
  LocalizationStatus,
  MapStatus,
  NavigationStatus,
  RobotStatus,
  TransportRequestDetailStatus,
  TransportRequestStatus,
  WorkflowStatus,
} from '../types/contracts';
import { Text } from './Text';

/** Any status union from `shared/types/contracts`, or a raw string. */
export type StatusValue =
  | RobotStatus
  | NavigationStatus
  | LocalizationStatus
  | JobStatus
  | JobTaskStatus
  | JobStepStatus
  | JobContainerStatus
  | ContainerStatus
  | TransportRequestStatus
  | TransportRequestDetailStatus
  | MapStatus
  | WorkflowStatus
  | (string & {});

/**
 * Status -> tone.
 *
 * The rule behind the table: colour answers "does this need me?", never "what is
 * this?". Anything the operator must act on is `danger`; anything in motion is
 * `info`; anything finished or ready is `success`; anything temporarily held is
 * `warning`; anything merely "not yet" is `neutral` so a screen full of chips
 * does not read as a screen full of alarms.
 *
 * One flat map rather than one per enum, because several values repeat across
 * enums (`PAUSED` exists on Robot, Job, Task and Step) and they must always
 * land on the same tone.
 */
const TONE_BY_STATUS: Record<string, SemanticTone> = {
  // Not yet happening — no alarm.
  CREATED: 'neutral',
  PENDING: 'neutral',
  IDLE: 'neutral',
  UNKNOWN: 'neutral',
  QUEUED: 'neutral',
  SUBMITTED: 'neutral',
  DRAFT: 'neutral',
  OFFLINE: 'neutral',
  EMPTY: 'neutral',
  ARCHIVED: 'neutral',
  CLOSED: 'neutral',
  SKIPPED: 'neutral',
  NOT_PICKED_UP: 'neutral',

  // In motion.
  EXECUTING: 'info',
  RUNNING: 'info',
  IN_PROGRESS: 'info',
  IN_TRANSIT: 'info',
  EN_ROUTE: 'info',
  ASSIGNED: 'info',
  ACKNOWLEDGED: 'info',
  ONBOARD: 'info',
  NAVIGATING: 'info',
  MAINTENANCE: 'info',

  // Done or ready to go.
  ACTIVE: 'success',
  AVAILABLE: 'success',
  STANDBY: 'success',
  READY: 'success',
  COMPLETED: 'success',
  SUCCEEDED: 'success',
  DELIVERED: 'success',
  STORED: 'success',
  PACKED: 'success',
  ISSUED: 'success',
  CONFIRMED: 'success',
  POSTED: 'success',
  LOCALIZED: 'success',
  PUBLISHED: 'success',
  HANDED_OVER: 'success',
  RESOLVED: 'success',
  RECOVERED_MANUALLY: 'success',

  // Temporarily held.
  PAUSED: 'warning',
  OPEN: 'warning',
  WAITING: 'warning',
  WAITING_HANDOVER: 'warning',
  AWAITING_HANDOVER: 'warning',
  HOLD: 'warning',
  CHARGING: 'warning',
  RESERVED: 'warning',
  REASSIGNING: 'warning',
  PARTIALLY_COMPLETED: 'warning',
  CANCELLING: 'warning',
  CANCEL_PENDING_RECOVERY: 'warning',
  INSPECTION_HOLD: 'warning',

  // Needs a human.
  ERROR: 'danger',
  FAILED: 'danger',
  RETRYING: 'danger',
  LOST: 'danger',
  CANCELLED: 'danger',
  CANCELED: 'danger',
  REJECTED: 'danger',
  OUT_OF_SERVICE: 'danger',
  RECOVERY_REQUIRED: 'danger',
  UNRECOVERED: 'danger',
};

/** `RECOVERY_REQUIRED` -> `Recovery Required`. */
export function statusLabel(status: string): string {
  const spaced = status.replace(/_/g, ' ').trim().toLowerCase();
  const human = spaced.charAt(0).toUpperCase() + spaced.slice(1);
  return translateText(status) !== status ? translateText(status) : translateText(human);
}

/** Tone a status renders as. Unknown values fall back to `neutral`. */
export function statusTone(status: string): SemanticTone {
  return TONE_BY_STATUS[status.toUpperCase()] ?? 'neutral';
}

export interface StatusPillProps {
  /** A domain status, e.g. `status={robot.status}`. */
  status: StatusValue;
  /** Overrides the humanised status text. */
  label?: string;
  /** Overrides the tone derived from `status`. */
  tone?: SemanticTone;
  size?: 'sm' | 'md';
  /** @deprecated No-op; tinted status pills convey status without a leading dot. */
  dot?: boolean;
  /** Opt-in calm breathing indicator dot for live active hero statuses (never dense history rows). */
  pulse?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Status chip.
 *
 * Reads the status straight from the contract so a screen never hand-rolls a
 * `<Badge tone={...}>` map and drifts from it. Foreground is the darker `*Text`
 * token rather than `*` because 12pt text on the `*Bg` tint must clear 4.5:1 —
 * `colors.success` on `colors.successBg` is only 3.6:1.
 */
export function StatusPill({
  status,
  label,
  tone,
  size = 'md',
  pulse = false,
  style,
}: StatusPillProps) {
  const { colors, isDark } = useTheme();
  const reducedMotion = useReducedMotionPreference();
  const resolvedTone = tone ?? statusTone(status);
  const palette = getTonePalette(colors, isDark)[resolvedTone];
  const isSm = size === 'sm';

  const displayText = label ?? statusLabel(status);
  const transitionKey = `${resolvedTone}:${displayText}`;
  const prevKeyRef = useRef(transitionKey);
  const popScale = useSharedValue(1);
  const dotPulse = useSharedValue(1);

  useEffect(() => {
    if (prevKeyRef.current !== transitionKey) {
      prevKeyRef.current = transitionKey;
      if (!reducedMotion) {
        popScale.value = withSequence(
          withSpring(1.05, SPRING_POP),
          withSpring(1, SPRING_PRESS),
        );
      }
    }
  }, [transitionKey, reducedMotion, popScale]);

  useEffect(() => {
    if (!pulse || reducedMotion) {
      cancelAnimation(dotPulse);
      dotPulse.value = 1;
      return;
    }
    dotPulse.value = withRepeat(
      withSequence(
        withTiming(0.42, {
          duration: 900,
          easing: Easing.inOut(Easing.ease),
          reduceMotion: ReduceMotion.System,
        }),
        withTiming(1, {
          duration: 900,
          easing: Easing.inOut(Easing.ease),
          reduceMotion: ReduceMotion.System,
        }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(dotPulse);
  }, [pulse, reducedMotion, dotPulse]);

  useEffect(() => {
    return () => {
      cancelAnimation(popScale);
      cancelAnimation(dotPulse);
    };
  }, [popScale, dotPulse]);

  const pillAnimStyle = useAnimatedStyle(
    () => ({
      transform: [{ scale: popScale.value }],
    }),
    Platform.OS === 'web' ? [popScale] : undefined,
  );

  const dotAnimStyle = useAnimatedStyle(
    () => ({
      opacity: dotPulse.value,
      transform: [{ scale: 0.85 + dotPulse.value * 0.18 }],
    }),
    Platform.OS === 'web' ? [dotPulse] : undefined,
  );

  return (
    <Animated.View
      accessibilityRole="text"
      style={[
        styles.base,
        palette.container,
        isSm ? styles.baseSm : styles.baseMd,
        pillAnimStyle,
        style,
      ]}
    >
      {pulse ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.pulseDot,
            { backgroundColor: palette.text },
            dotAnimStyle,
          ]}
        />
      ) : null}
      <Text
        variant={isSm ? 'caption' : 'label'}
        color={palette.text}
        numberOfLines={1}
        style={[
          styles.label,
          isSm ? styles.labelSm : styles.labelMd,
        ]}
      >
        {displayText}
      </Text>
    </Animated.View>
  );
}

function getTonePalette(
  colors: ThemeColors,
  isDark: boolean,
): Record<SemanticTone, { container: ViewStyle; text: string }> {
  return {
    neutral: {
      container: {
        backgroundColor: isDark ? colors.surfaceMuted : 'rgba(33, 34, 38, 0.06)',
        borderColor: isDark ? colors.border : 'transparent',
      },
      text: colors.textSecondary,
    },
    info: {
      container: {
        backgroundColor: isDark ? colors.infoBg : 'rgba(2, 132, 199, 0.10)',
        borderColor: 'transparent',
      },
      text: colors.infoText,
    },
    success: {
      container: {
        backgroundColor: isDark ? colors.successBg : 'rgba(5, 150, 105, 0.10)',
        borderColor: 'transparent',
      },
      text: colors.successText,
    },
    warning: {
      container: {
        backgroundColor: isDark ? colors.warningBg : 'rgba(217, 119, 6, 0.12)',
        borderColor: 'transparent',
      },
      text: colors.warningText,
    },
    danger: {
      container: {
        backgroundColor: isDark ? colors.dangerBg : 'rgba(220, 38, 38, 0.10)',
        borderColor: 'transparent',
      },
      text: colors.dangerText,
    },
  };
}

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    maxWidth: '100%',
  },
  pulseDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  baseSm: {
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  baseMd: {
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  labelSm: {
    fontWeight: '600',
  },
  labelMd: {
    fontWeight: '500',
  },
  /** The label is the only child allowed to give up width. */
  label: {
    flexShrink: 1,
  },
});