import React, { useEffect, useMemo, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { Bot, Check, Clock, Hand, Pause } from 'lucide-react-native';
import type { PlaceDirectory } from '../../shared/places/placeDirectory';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { t } from '../../shared/i18n';
import { EASE_OUT, LivePulseDot, SPRING_SNAP, useReducedMotionPreference } from '../../shared/motion';
import { SharpMinus, Text } from '../../shared/ui';
import type { AppJobItem } from './jobData';
import { formatJobStepSentence, formatPlaceDisplayName, isTerminalJobStatus } from './jobData';
import { groupStops, stopStatus } from './jobStops';

type StopGroup = ReturnType<typeof groupStops>[number];

interface Props {
  job: AppJobItem;
  places: PlaceDirectory;
  liveSpeed?: number | null;
}

const ROBOT_PILL_SIZE = 24;

function formatElapsedClock(startIso?: string | null, endIso?: string | null, nowMs?: number): string | null {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return null;
  const end = endIso ? Date.parse(endIso) : (nowMs ?? Date.now());
  if (Number.isNaN(end)) return null;
  const totalSec = Math.max(0, Math.floor((end - start) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function shortStopLabel(stop: StopGroup, places: PlaceDirectory): string {
  if (stop.endpointCode) {
    return formatPlaceDisplayName(places, stop.endpointCode, stop.endpointCode);
  }
  const title = stop.tasks[0]?.title?.trim();
  if (title) return title;
  return stop.action === 'PICKUP'
    ? t('Pick-up')
    : stop.action === 'DROPOFF'
      ? t('Drop-off')
      : t('Stop');
}

/**
 * Flighty / Live-Activity inspired horizontal multi-stop mission rail.
 * Projects real BE stops (`groupStops`), smoothly glides an AMR robot indicator
 * along the active track, and displays the current live step + elapsed stopwatch.
 */
export function JobMissionTrack({ job, places, liveSpeed = null }: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const [trackWidth, setTrackWidth] = useState(0);

  const terminal = isTerminalJobStatus(job.status);
  const isCompleted = job.status === 'COMPLETED';
  const isPaused = job.status === 'PAUSED';
  const isWaiting = Boolean(job.hasWaitingHandover) && job.status === 'RUNNING';
  const isActiveLive = job.status === 'RUNNING' || job.status === 'ASSIGNED';
  const isQueued = job.status === 'QUEUED' || job.status === 'CREATED';

  // Live 1-second stopwatch only ticks while the job is actively running.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const shouldTickClock = isActiveLive && Boolean(job.startedAt);

  useEffect(() => {
    if (!shouldTickClock) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [shouldTickClock]);

  const stops = useMemo(() => groupStops(job.tasks), [job.tasks]);

  const milestones = useMemo(() => {
    const relevantStops = stops.filter((stop) => stopStatus(stop) !== 'SKIPPED');
    const displayStops = relevantStops.length >= 2 ? relevantStops : stops;
    if (displayStops.length >= 2) {
      return displayStops.map((stop) => ({
        key: stop.key,
        label: shortStopLabel(stop, places),
        status: stopStatus(stop),
      }));
    }
    const fromLabel = formatPlaceDisplayName(places, job.sourceEndpointCode, t('Pick-up'));
    const toLabel = formatPlaceDisplayName(places, job.destinationEndpointCode, t('Drop-off'));
    return [
      {
        key: 'start',
        label: fromLabel,
        status: isCompleted ? 'COMPLETED' : isQueued ? 'PENDING' : 'COMPLETED',
      },
      {
        key: 'end',
        label: toLabel,
        status: isCompleted ? 'COMPLETED' : isWaiting ? 'WAITING' : isActiveLive ? 'EXECUTING' : 'PENDING',
      },
    ];
  }, [stops, places, job.sourceEndpointCode, job.destinationEndpointCode, isCompleted, isQueued, isWaiting, isActiveLive]);

  const rawProgress = isCompleted ? 100 : Math.max(0, Math.min(100, job.progressPercent ?? 0));
  const fraction = useSharedValue(rawProgress / 100);

  useEffect(() => {
    const target = rawProgress / 100;
    if (reducedMotion) {
      cancelAnimation(fraction);
      fraction.value = target;
    } else {
      fraction.value = withSpring(target, SPRING_SNAP);
    }
    return () => cancelAnimation(fraction);
  }, [rawProgress, reducedMotion, fraction]);

  const activeAccent = isCompleted
    ? colors.success
    : isWaiting || isPaused
      ? colors.warning
      : isQueued
        ? colors.textMuted
        : colors.primary;

  const fillStyle = useAnimatedStyle(
    () => ({
      width: Math.max(0, trackWidth * fraction.value),
    }),
    Platform.OS === 'web' ? [trackWidth, fraction] : undefined,
  );

  const gliderStyle = useAnimatedStyle(
    () => {
      const usable = Math.max(0, trackWidth - ROBOT_PILL_SIZE);
      return {
        transform: [{ translateX: usable * fraction.value }],
      };
    },
    Platform.OS === 'web' ? [trackWidth, fraction] : undefined,
  );

  // Subtle fade-in for the live activity text changes
  const liveStepInfo = useMemo(() => {
    if (isCompleted) return null;
    if (isPaused) {
      return {
        label: t('Execution paused'),
        tone: 'warning' as const,
        pulse: false,
      };
    }
    if (isQueued) {
      return {
        label: t('Queued · Waiting for available robot'),
        tone: 'neutral' as const,
        pulse: false,
      };
    }
    const activeTask =
      job.tasks.find((task) => task.steps.some((step) => step.id === job.activeStepId))
      ?? job.tasks.find((task) => task.steps.some((step) => step.status === 'WAITING' || step.status === 'EXECUTING'));
    const activeStep =
      activeTask?.steps.find((step) => step.id === job.activeStepId)
      ?? activeTask?.steps.find((step) => step.status === 'WAITING' || step.status === 'EXECUTING');
    if (activeStep && activeTask) {
      const place = formatPlaceDisplayName(places, activeTask.endpointCode, t('the stop'));
      const rawContainerId = activeStep.resolvedInputs?.containerId || activeTask.contextValues?.containerId;
      const containerCode =
        typeof rawContainerId === 'string'
          ? job.containers.find((c) => c.containerId === rawContainerId)?.code
          : undefined;
      const isStepWaiting = activeStep.status === 'WAITING';
      return {
        label: formatJobStepSentence(activeStep, place, containerCode, t),
        tone: isStepWaiting ? ('warning' as const) : ('info' as const),
        pulse: true,
      };
    }
    if (isWaiting) {
      return {
        label: t('Robot arrived · Waiting for staff handover'),
        tone: 'warning' as const,
        pulse: true,
      };
    }
    const moving = typeof liveSpeed === 'number' && Math.abs(liveSpeed) >= 0.02;
    return {
      label: moving ? t('Robot in motion on warehouse floor') : t('Coordinating traffic route'),
      tone: 'info' as const,
      pulse: true,
    };
  }, [isCompleted, isPaused, isQueued, isWaiting, job.tasks, job.activeStepId, job.containers, places, liveSpeed]);

  const elapsedClock = useMemo(() => {
    if (isCompleted) return formatElapsedClock(job.startedAt ?? job.createdAtUtc, job.completedAt);
    if (isPaused) return formatElapsedClock(job.startedAt ?? job.createdAtUtc, job.operatorPause?.pausedAt ?? null, nowMs);
    if (isActiveLive) return formatElapsedClock(job.startedAt ?? job.createdAtUtc, null, nowMs);
    return null;
  }, [isCompleted, isPaused, isActiveLive, job.startedAt, job.createdAtUtc, job.completedAt, job.operatorPause?.pausedAt, nowMs]);

  const stripOpacity = useSharedValue(1);
  useEffect(() => {
    if (reducedMotion || !liveStepInfo?.label) return;
    stripOpacity.value = 0.65;
    stripOpacity.value = withTiming(1, { duration: 220, easing: EASE_OUT });
    return () => cancelAnimation(stripOpacity);
  }, [liveStepInfo?.label, reducedMotion, stripOpacity]);

  const stripFadeStyle = useAnimatedStyle(
    () => ({ opacity: stripOpacity.value }),
    Platform.OS === 'web' ? [stripOpacity] : undefined,
  );

  // Only show for active/queued jobs and completed jobs (cancelled/failed keep compact terminal summary).
  if (terminal && !isCompleted) return null;

  const showRobotGlider = (isActiveLive || isPaused) && trackWidth > 0;

  return (
    <View style={styles.wrap}>
      {/* Progress Header Row */}
      <View style={styles.headerRow}>
        <Text variant="caption" color="textMuted" style={styles.microLabel}>
          {isCompleted ? t('Mission Track') : t('Live Mission')}
        </Text>
        <View style={styles.headerRight}>
          {elapsedClock && !isCompleted ? (
            <View style={styles.clockPill}>
              <Clock size={11} color={colors.textSecondary} strokeWidth={2.2} />
              <Text variant="caption" mono fontWeight="700" color="textPrimary" style={styles.clockText}>
                {elapsedClock}
              </Text>
            </View>
          ) : null}
          <Text
            variant="bodyMedium"
            display="bold"
            color={isCompleted ? 'successText' : 'textPrimary'}
            style={styles.percentText}
          >
            {rawProgress}%
          </Text>
        </View>
      </View>

      {/* Multi-Stop Horizontal Rail */}
      <View
        style={styles.railStage}
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: rawProgress }}
      >
        <View
          style={styles.trackArea}
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            if (w > 0 && Math.abs(w - trackWidth) > 0.5) setTrackWidth(w);
          }}
        >
          {/* Base rail line */}
          <View style={styles.trackBase} />

          {/* Filled progress bar */}
          <Animated.View
            style={[
              styles.trackFill,
              { backgroundColor: activeAccent },
              fillStyle,
            ]}
          />

          {/* Stop milestone dots */}
          <View style={styles.nodesOverlay} pointerEvents="none">
            {milestones.map((node) => {
              const done = node.status === 'COMPLETED';
              const skipped = node.status === 'SKIPPED' || node.status === 'CANCELLED';
              const waiting = node.status === 'WAITING';
              const active = node.status === 'EXECUTING' || node.status === 'RUNNING';
              return (
                <View
                  key={node.key}
                  style={[
                    styles.milestoneDot,
                    done
                      ? { backgroundColor: colors.success, borderColor: colors.success }
                      : waiting
                        ? { backgroundColor: colors.warning, borderColor: colors.warning }
                        : active
                          ? { backgroundColor: colors.primary, borderColor: colors.primary }
                          : skipped
                            ? { backgroundColor: colors.surfaceMuted, borderColor: colors.borderStrong }
                            : { backgroundColor: colors.surface, borderColor: colors.borderStrong },
                  ]}
                >
                  {done ? (
                    <Check size={10} color={colors.textInverse} strokeWidth={3} />
                  ) : waiting ? (
                    <Hand size={9} color={colors.textInverse} strokeWidth={2.6} />
                  ) : skipped ? (
                    <SharpMinus size={9} color={colors.textMuted} strokeWidth={2.5} />
                  ) : null}
                </View>
              );
            })}
          </View>

          {/* Gliding Mini AMR Robot Indicator */}
          {showRobotGlider ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.robotGlider,
                {
                  backgroundColor: isPaused ? colors.warning : isWaiting ? colors.warning : colors.darkAction,
                  borderColor: colors.surface,
                },
                gliderStyle,
              ]}
            >
              {isPaused ? (
                <Pause size={11} color={colors.textInverse} strokeWidth={2.6} />
              ) : (
                <Bot size={12} color={isWaiting ? colors.textInverse : colors.darkActionText} strokeWidth={2.3} />
              )}
            </Animated.View>
          ) : null}
        </View>

        {/* Stop Labels Row */}
        <View style={styles.labelsRow}>
          {milestones.map((node, idx) => {
            const isFirst = idx === 0;
            const isLast = idx === milestones.length - 1;
            const isHighlighted =
              node.status === 'EXECUTING' ||
              node.status === 'RUNNING' ||
              node.status === 'WAITING';
            return (
              <View
                key={node.key}
                style={[
                  styles.labelSlot,
                  isFirst && styles.labelSlotStart,
                  isLast && styles.labelSlotEnd,
                ]}
              >
                <Text
                  variant="caption"
                  numberOfLines={1}
                  color={
                    node.status === 'WAITING'
                      ? 'warningText'
                      : isHighlighted
                        ? 'textPrimary'
                        : node.status === 'COMPLETED'
                          ? 'successText'
                          : 'textMuted'
                  }
                  style={[
                    styles.stopLabel,
                    isHighlighted && styles.stopLabelActive,
                    isLast && styles.stopLabelRight,
                    !isFirst && !isLast && styles.stopLabelCenter,
                  ]}
                >
                  {node.label}
                </Text>
              </View>
            );
          })}
        </View>
      </View>

      {/* "Live Now" Activity Strip (Flighty / Dynamic Island style) */}
      {liveStepInfo ? (
        <Animated.View
          style={[
            styles.liveStrip,
            liveStepInfo.tone === 'warning'
              ? { backgroundColor: colors.warningBg, borderColor: colors.warningBorder }
              : liveStepInfo.tone === 'info'
                ? { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }
                : { backgroundColor: colors.surfaceSubtle, borderColor: colors.border },
            stripFadeStyle,
          ]}
        >
          <LivePulseDot
            color={
              liveStepInfo.tone === 'warning'
                ? colors.warning
                : liveStepInfo.tone === 'info'
                  ? colors.primary
                  : colors.textMuted
            }
            pulse={liveStepInfo.pulse}
            size={7}
          />
          <Text
            variant="caption"
            fontWeight="600"
            color={
              liveStepInfo.tone === 'warning'
                ? 'warningText'
                : liveStepInfo.tone === 'info'
                  ? 'primaryText'
                  : 'textSecondary'
            }
            numberOfLines={2}
            style={styles.liveStripText}
          >
            {liveStepInfo.label}
          </Text>
        </Animated.View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    wrap: {
      gap: 10,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    headerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    microLabel: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.8,
      textTransform: 'uppercase',
    },
    clockPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    clockText: {
      fontSize: 11,
      lineHeight: 14,
      fontVariant: ['tabular-nums'],
    },
    percentText: {
      fontSize: 15,
      lineHeight: 20,
      letterSpacing: -0.25,
      fontVariant: ['tabular-nums'],
    },
    railStage: {
      gap: 6,
      paddingTop: 2,
    },
    trackArea: {
      height: ROBOT_PILL_SIZE,
      justifyContent: 'center',
      position: 'relative',
    },
    trackBase: {
      height: 4,
      borderRadius: 2,
      backgroundColor: colors.surfaceMuted,
      width: '100%',
    },
    trackFill: {
      position: 'absolute',
      left: 0,
      height: 4,
      borderRadius: 2,
    },
    nodesOverlay: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: ROBOT_PILL_SIZE,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    milestoneDot: {
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 1.8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    robotGlider: {
      position: 'absolute',
      left: 0,
      width: ROBOT_PILL_SIZE,
      height: ROBOT_PILL_SIZE,
      borderRadius: ROBOT_PILL_SIZE / 2,
      borderWidth: 2,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.22,
      shadowRadius: 4,
      elevation: 4,
    },
    labelsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    labelSlot: {
      flex: 1,
      minWidth: 0,
    },
    labelSlotStart: {
      alignItems: 'flex-start',
    },
    labelSlotEnd: {
      alignItems: 'flex-end',
    },
    stopLabel: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '600',
      letterSpacing: 0.2,
    },
    stopLabelActive: {
      fontWeight: '700',
    },
    stopLabelCenter: {
      textAlign: 'center',
    },
    stopLabelRight: {
      textAlign: 'right',
    },
    liveStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 11,
      paddingVertical: 8,
      borderRadius: radii.md,
      borderWidth: StyleSheet.hairlineWidth,
    },
    liveStripText: {
      flex: 1,
      fontSize: 12.5,
      lineHeight: 17,
    },
  });
