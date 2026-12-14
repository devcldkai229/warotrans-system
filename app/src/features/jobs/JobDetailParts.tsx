import React, { useEffect, useState } from 'react';
import { LayoutAnimation, Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  Circle,
  Clock,
  Gauge,
  Hand,
  Map as MapIcon,
  MapPin,
  Package,
  Pause,
  PauseCircle,
  Route,
  X,
} from 'lucide-react-native';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { typography } from '../../shared/theme/typography';
import { CurvedChevronRight, SharpMinus, StatusPill, Text } from '../../shared/ui';
import { BatteryIndicator, OnlineBadge } from '../../shared/ui/RobotBadges';
import type { PlaceDirectory } from '../../shared/places/placeDirectory';
import { t } from '../../shared/i18n';
import { LivePulseDot, RotatingChevron, useReducedMotionPreference } from '../../shared/motion';
import { JobMissionTrack } from './JobMissionTrack';
import type { AppJobItem, AppJobTaskItem, JobContainerItem } from './jobData';
import {
  formatHistoryDateHeader,
  formatJobBlockingReason,
  formatJobClockTime,
  formatJobDuration,
  formatJobFailureReason,
  formatPlaceDisplayName,
  isTerminalJobStatus,
  JOB_STATUS_PRESENTATION,
  jobStepTitle,
} from './jobData';
import type { JobStatus, JobStepResponse } from '../../shared/types/contracts';
import { containerRoutes, groupStops, stopStatus } from './jobStops';

type Tone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

function toneColors(colors: ThemeColors, tone: Tone) {
  switch (tone) {
    case 'success': return { fg: colors.successText, bg: colors.successBg, border: colors.successBorder, solid: colors.success };
    case 'info': return { fg: colors.primaryText, bg: colors.primaryLight, border: colors.primaryBorder, solid: colors.primary };
    case 'warning': return { fg: colors.warningText, bg: colors.warningBg, border: colors.warningBorder, solid: colors.warning };
    case 'danger': return { fg: colors.dangerText, bg: colors.dangerBg, border: colors.dangerBorder, solid: colors.danger };
    default: return { fg: colors.textSecondary, bg: colors.surfaceMuted, border: colors.border, solid: colors.textMuted };
  }
}

function stepTone(status: string): Tone {
  if (status === 'COMPLETED') return 'success';
  if (status === 'EXECUTING' || status === 'RUNNING') return 'info';
  if (status === 'WAITING' || status === 'PAUSED') return 'warning';
  if (status === 'FAILED') return 'danger';
  return 'neutral';
}

const STEP_STATUS: Record<string, string> = {
  PENDING: 'Not started', READY: 'Ready', EXECUTING: 'In progress', RUNNING: 'In progress', WAITING: 'Waiting for staff',
  PAUSED: 'Paused', COMPLETED: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped', CANCELLED: 'Cancelled',
};

/** What a step does, in words a staff member uses, with the place by name. */
export function stepSentence(step: JobStepResponse, place: string, container?: string): string {
  const code = `${step.operationCode} ${step.workflowStepKey}`.toUpperCase();
  if (step.stepType === 'MOVE') return t('Robot drives to {place}', { place });
  if (step.stepType === 'HUMAN_INTERACTION') {
    if (code.includes('PICKUP')) return container ? t('Staff loads {container} onto the robot', { container }) : t('Staff loads the container at {place}', { place });
    if (code.includes('DROPOFF') || code.includes('DELIVER')) return container ? t('Staff unloads {container} at {place}', { container, place }) : t('Staff unloads the container at {place}', { place });
    return t('Staff confirms at {place}', { place });
  }
  if (step.stepType === 'WAIT') return t('Wait at {place}', { place });
  return jobStepTitle(step);
}

/** The task's headline: "Pick up at Shelf C 1" / "Deliver to Shelf A 2". */
export function taskSentence(task: AppJobTaskItem, places: PlaceDirectory): string {
  const place = formatPlaceDisplayName(places, task.endpointCode, t('the stop'));
  const action = task.contextValues?.stopAction;
  if (action === 'PICKUP') return t('Pick up at {place}', { place });
  if (action === 'DROPOFF') return t('Deliver to {place}', { place });
  return task.title;
}

interface OverviewProps {
  job: AppJobItem;
  places: PlaceDirectory;
  robotName?: string | null;
  online: boolean | null;
  speed: number | null;
  battery: number | null;
  charging: boolean;
  onOpenMap?: () => void;
  language?: 'en' | 'vi';
  cancelReason?: string | null;
}

/** Status, the trip by place name, progress/execution summary, and the robot context. */
function TelemetryRouteConnector({
  status,
  colors,
}: {
  status: JobStatus;
  colors: ThemeColors;
}) {
  const reducedMotion = useReducedMotionPreference();
  const isRunning = status === 'RUNNING' || status === 'ASSIGNED';
  const flow = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(flow);
    if (!isRunning || reducedMotion) {
      flow.value = 0;
      return;
    }
    flow.value = 0;
    flow.value = withRepeat(
      withTiming(1, {
        duration: 1350,
        easing: Easing.linear,
        reduceMotion: ReduceMotion.System,
      }),
      -1,
      false,
    );
    return () => cancelAnimation(flow);
  }, [isRunning, reducedMotion, flow]);

  const c0Style = useAnimatedStyle(
    () => ({
      opacity: isRunning && !reducedMotion
        ? interpolate(flow.value, [0, 0.25, 0.55, 1], [0.28, 1, 0.28, 0.28])
        : 0.75,
    }),
    Platform.OS === 'web' ? [flow, isRunning, reducedMotion] : undefined,
  );

  const c1Style = useAnimatedStyle(
    () => ({
      opacity: isRunning && !reducedMotion
        ? interpolate(flow.value, [0, 0.2, 0.5, 0.8, 1], [0.28, 0.28, 1, 0.28, 0.28])
        : 0.88,
    }),
    Platform.OS === 'web' ? [flow, isRunning, reducedMotion] : undefined,
  );

  const c2Style = useAnimatedStyle(
    () => ({
      opacity: isRunning && !reducedMotion
        ? interpolate(flow.value, [0, 0.45, 0.75, 1], [0.28, 0.28, 1, 0.28])
        : 1,
    }),
    Platform.OS === 'web' ? [flow, isRunning, reducedMotion] : undefined,
  );

  if (status === 'COMPLETED') {
    return (
      <View
        style={[
          routeConnectorStyles.badge,
          { backgroundColor: colors.successBg, borderColor: colors.successBorder },
        ]}
      >
        <Check size={13} color={colors.successText} strokeWidth={2.6} />
      </View>
    );
  }

  if (status === 'PAUSED') {
    return (
      <View
        style={[
          routeConnectorStyles.badge,
          { backgroundColor: colors.warningBg, borderColor: colors.warningBorder },
        ]}
      >
        <Pause size={11} color={colors.warningText} strokeWidth={2.5} />
      </View>
    );
  }

  if (isRunning) {
    return (
      <View style={routeConnectorStyles.flowRow} accessibilityElementsHidden>
        <Animated.View style={[routeConnectorStyles.chevronOverlap, c0Style]}>
          <ChevronRight size={13} color={colors.primary} strokeWidth={2.4} />
        </Animated.View>
        <Animated.View style={[routeConnectorStyles.chevronOverlap, c1Style]}>
          <ChevronRight size={13} color={colors.primary} strokeWidth={2.4} />
        </Animated.View>
        <Animated.View style={c2Style}>
          <ChevronRight size={13} color={colors.primary} strokeWidth={2.4} />
        </Animated.View>
      </View>
    );
  }

  return <ArrowRight size={16} color={colors.textMuted} />;
}

const routeConnectorStyles = StyleSheet.create({
  badge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  flowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    paddingHorizontal: 1,
  },
  chevronOverlap: {
    marginRight: -6,
  },
});

export function JobOverviewCard({
  job,
  places,
  online,
  speed,
  battery,
  charging,
  onOpenMap,
  language = 'en',
  cancelReason,
}: OverviewProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const presentation = JOB_STATUS_PRESENTATION[job.status];
  const drops = [...new Set(job.tasks.filter(task => task.contextValues?.stopAction === 'DROPOFF' && task.endpointCode).map(task => task.endpointCode as string))];
  const hasRoute = Boolean(job.sourceEndpointCode || job.destinationEndpointCode || drops.length > 0);
  const from = formatPlaceDisplayName(places, job.sourceEndpointCode, t('Pick-up'));
  const to = drops.length > 1
    ? drops.map(code => formatPlaceDisplayName(places, code)).join(', ')
    : formatPlaceDisplayName(places, drops[0] ?? job.destinationEndpointCode, t('Drop-off'));
  const assigned = !!job.assignedRobotId || (!!job.robot && job.robot !== 'Unassigned');
  const robotLabel = job.robot && job.robot !== 'Unassigned' ? job.robot : t('Assigned Robot');
  const terminal = isTerminalJobStatus(job.status);
  const showMapLink = Boolean(onOpenMap) && (!terminal || (job.status === 'COMPLETED' && assigned));
  const blockingText = job.status === 'QUEUED' ? formatJobBlockingReason(job.blockingReason, t) : null;
  const absSpeed = speed !== null ? Math.abs(speed) : null;
  const isRobotMoving = absSpeed !== null && absSpeed >= 0.02;
  const isRobotHolding = absSpeed !== null && absSpeed < 0.02 && job.status === 'RUNNING';

  const endIso = job.completedAt ?? job.createdAtUtc;
  const endDateLabel = endIso ? formatHistoryDateHeader(endIso, new Date(), language) : null;
  const endClockLabel = formatJobClockTime(endIso);
  const endTimestamp = endDateLabel && endClockLabel
    ? `${endDateLabel} · ${endClockLabel}`
    : endClockLabel || endDateLabel;
  const durationLabel = job.status === 'COMPLETED'
    ? formatJobDuration(job.startedAt ?? job.createdAtUtc, job.completedAt, language)
    : null;

  return (
    <View style={styles.card}>
      <View style={styles.rowBetween}>
        <View style={styles.pillRow}>
          <StatusPill
            status={job.status}
            label={presentation.label}
            tone={presentation.tone}
            size="sm"
          />
          {job.tripNo && job.tripNo > 1 ? (
            <StatusPill
              status="TRIP"
              label={t('Trip {no}', { no: job.tripNo })}
              tone="neutral"
              size="sm"
            />
          ) : null}
        </View>
        {showMapLink ? (
          <Pressable
            onPress={onOpenMap}
            hitSlop={6}
            style={({ pressed }) => [styles.linkButton, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={t('View on map')}
          >
            <MapIcon size={15} color={colors.primaryText} />
            <Text variant="caption" fontWeight="700" color={colors.primaryText}>View map</Text>
          </Pressable>
        ) : null}
      </View>

      {hasRoute ? (
        <View style={styles.route}>
          <View style={styles.routeEnd}>
            <Text variant="caption" color="textMuted" style={styles.microLabel}>From</Text>
            <Text variant="headline" display="semibold" numberOfLines={2} style={styles.routePlaceTitle}>{from}</Text>
          </View>
          <TelemetryRouteConnector status={job.status} colors={colors} />
          <View style={styles.routeEnd}>
            <Text variant="caption" color="textMuted" style={styles.microLabel}>To</Text>
            <Text variant="headline" display="semibold" numberOfLines={2} style={styles.routePlaceTitle}>{to}</Text>
          </View>
        </View>
      ) : null}

      {terminal ? (
        <>
          {job.status === 'COMPLETED' ? (
            <JobMissionTrack job={job} places={places} />
          ) : null}
          <View style={styles.terminalSummary}>
            <View style={styles.rowBetweenWrap}>
              {assigned ? (
                <View style={styles.terminalRobot}>
                  <Bot size={16} color={colors.textSecondary} />
                  <Text variant="code" fontWeight="700" color="textPrimary">{robotLabel}</Text>
                </View>
              ) : (
                <Text variant="caption" color="textSecondary">
                  {job.status === 'CANCELLED' ? 'Cancelled before dispatch' : 'No robot assigned'}
                </Text>
              )}
              {endTimestamp ? (
                <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                  {durationLabel ? `${endTimestamp} · ${durationLabel}` : endTimestamp}
                </Text>
              ) : null}
            </View>

            {job.status === 'CANCELLED' && cancelReason ? (
              <View style={styles.cancelNotice}>
                <AlertTriangle size={14} color={colors.dangerText} style={{ marginTop: 1, flexShrink: 0 }} />
                <Text variant="caption" color="dangerText" style={{ flex: 1 }}>
                  {cancelReason}
                </Text>
              </View>
            ) : null}

            {job.status === 'FAILED' ? (() => {
              const failureText = formatJobFailureReason(job.failureCode, job.failureMessage);
              return failureText ? (
                <View style={styles.cancelNotice}>
                  <AlertTriangle size={14} color={colors.dangerText} style={{ marginTop: 1, flexShrink: 0 }} />
                  <Text variant="caption" color="dangerText" style={{ flex: 1 }}>
                    {failureText}
                  </Text>
                </View>
              ) : null;
            })() : null}
          </View>
        </>
      ) : (
        <>
          <JobMissionTrack job={job} places={places} liveSpeed={speed} />

          {blockingText ? (
            <View style={styles.blockingNotice}>
              <Clock size={14} color={colors.warningText} style={{ marginTop: 1, flexShrink: 0 }} />
              <Text variant="caption" color="warningText" style={{ flex: 1 }}>
                {blockingText}
              </Text>
            </View>
          ) : null}

          <View style={styles.robotBox}>
            <View
              style={[
                styles.robotIconWell,
                assigned
                  ? { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }
                  : { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
              ]}
            >
              <Bot size={18} color={assigned ? colors.primaryText : colors.textMuted} />
            </View>
            {assigned ? (
              <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
                <View style={styles.rowBetween}>
                  <Text variant="code" fontWeight="700" color="textPrimary" numberOfLines={1} style={styles.robotCodeTitle}>
                    {robotLabel}
                  </Text>
                  {online !== null ? <OnlineBadge online={online} /> : null}
                </View>
                <View style={styles.robotStats}>
                  <View style={styles.robotStat}>
                    {isRobotMoving ? (
                      <LivePulseDot color={colors.primary} pulse={true} size={6} />
                    ) : (
                      <Gauge size={14} color={isRobotHolding ? colors.warningText : colors.textSecondary} />
                    )}
                    <Text
                      variant="caption"
                      fontWeight="600"
                      color={isRobotMoving ? 'primaryText' : isRobotHolding ? 'warningText' : 'textPrimary'}
                      style={styles.tabularNums}
                    >
                      {isRobotMoving && absSpeed !== null
                        ? `${t('Moving')} · ${absSpeed.toFixed(2)} m/s`
                        : isRobotHolding && absSpeed !== null
                          ? `${t('Holding')} · ${absSpeed.toFixed(2)} m/s`
                          : absSpeed !== null
                            ? `${absSpeed.toFixed(2)} m/s`
                            : '—'}
                    </Text>
                  </View>
                  <View style={styles.statDivider} />
                  <BatteryIndicator percent={battery} charging={charging} />
                </View>
              </View>
            ) : (
              <Text variant="caption" color="textSecondary" style={{ flex: 1 }}>
                Awaiting robot assignment
              </Text>
            )}
          </View>
        </>
      )}
    </View>
  );
}

const CONTAINER_STATE: Record<string, { label: string; tone: Tone }> = {
  PICKUP: { label: 'Pending Pickup', tone: 'info' },
  'KEEP ONBOARD': { label: 'Onboard', tone: 'warning' },
  UNLOAD: { label: 'Unload', tone: 'warning' },
  DELIVERED: { label: 'Delivered', tone: 'success' },
  FAILED: { label: 'Failed', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
};

/** Every container of the job, its state, and where it goes. */
export function JobContainersCard({
  containers,
  places,
  from,
  to,
  tasks,
  jobStatus,
}: {
  containers: JobContainerItem[];
  places: PlaceDirectory;
  from: string;
  to: string;
  tasks: AppJobTaskItem[];
  jobStatus?: JobStatus;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  if (!containers.length) return null;
  const routes = containerRoutes(tasks);
  const countLabel = containers.length === 1
    ? t('1 container')
    : t('{count} containers', { count: containers.length });

  return (
    <View style={styles.card}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionIconWell}>
          <Package size={16} color={colors.textSecondary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text variant="headline" display="semibold" style={styles.sectionHeading}>Containers</Text>
          <Text variant="caption" color="textSecondary">{countLabel}</Text>
        </View>
      </View>
      {containers.map(container => {
        const isFailedContainer = container.action === 'FAILED' || container.status === 'FAILED';
        const isCancelledContainer =
          !isFailedContainer &&
          (container.action === 'CANCELLED' ||
            container.status === 'CANCELLED' ||
            (jobStatus === 'CANCELLED' && container.action !== 'DELIVERED'));
        const effectiveAction = isFailedContainer
          ? 'FAILED'
          : isCancelledContainer
            ? 'CANCELLED'
            : container.action;
        const state = CONTAINER_STATE[effectiveAction] ?? { label: effectiveAction, tone: 'neutral' as Tone };
        const failureNote = isFailedContainer
          ? formatJobFailureReason(container.failureCode, container.failureMessage)
          : null;
        const fromPlace = routes[container.code]?.from
          ? formatPlaceDisplayName(places, routes[container.code].from)
          : from;
        const toPlace = routes[container.code]?.to
          ? formatPlaceDisplayName(places, routes[container.code].to)
          : to;

        const custodyStage =
          effectiveAction === 'DELIVERED'
            ? 3
            : effectiveAction === 'KEEP ONBOARD' || effectiveAction === 'UNLOAD'
              ? 2
              : effectiveAction === 'PICKUP'
                ? 1
                : 0;
        const custodyColor =
          custodyStage === 3
            ? colors.success
            : custodyStage === 2
              ? colors.warning
              : colors.primary;

        return (
          <View key={container.containerId ?? container.code} style={styles.containerRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <View style={styles.containerTopRow}>
                <Text variant="code" fontWeight="700" color="textPrimary" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {container.code}
                </Text>
                <StatusPill
                  status={effectiveAction}
                  label={t(state.label)}
                  tone={state.tone}
                  size="sm"
                />
              </View>
              {container.product && container.product !== 'Unknown Product' ? (
                <Text variant="caption" color="textSecondary" numberOfLines={1}>{container.product}</Text>
              ) : null}
              <View style={styles.inlineRoute}>
                <MapPin size={12} color={colors.textMuted} style={{ flexShrink: 0 }} />
                <Text variant="caption" color="textSecondary" numberOfLines={1} style={{ flexShrink: 1 }}>{fromPlace}</Text>
                <ArrowRight size={12} color={colors.textMuted} style={{ flexShrink: 0 }} />
                <Text variant="caption" color="textPrimary" fontWeight="600" numberOfLines={1} style={{ flexShrink: 1 }}>{toPlace}</Text>
              </View>
              {custodyStage > 0 ? (
                <View style={styles.custodyTrack} accessibilityElementsHidden>
                  {[1, 2, 3].map((step) => (
                    <View
                      key={step}
                      style={[
                        styles.custodySeg,
                        { backgroundColor: step <= custodyStage ? custodyColor : colors.border },
                      ]}
                    />
                  ))}
                </View>
              ) : null}
              {failureNote ? (
                <Text variant="caption" color="dangerText" numberOfLines={2}>{failureNote}</Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function ActiveStepPulseRing({
  color,
  reducedMotion,
}: {
  color: string;
  reducedMotion: boolean;
}) {
  const pulse = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(pulse);
    if (reducedMotion) {
      pulse.value = 0;
      return;
    }
    pulse.value = 0;
    pulse.value = withRepeat(
      withTiming(1, { duration: 1450, easing: Easing.out(Easing.cubic) }),
      -1,
      false,
    );
    return () => cancelAnimation(pulse);
  }, [reducedMotion, pulse]);

  const ringStyle = useAnimatedStyle(
    () => ({
      opacity: (1 - pulse.value) * 0.42,
      transform: [{ scale: 1 + pulse.value * 0.58 }],
    }),
    Platform.OS === 'web' ? [pulse] : undefined,
  );

  if (reducedMotion) return null;

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: 'absolute',
          width: 26,
          height: 26,
          borderRadius: 13,
          backgroundColor: color,
        },
        ringStyle,
      ]}
    />
  );
}

function StepIcon({ status, type, color, mutedColor, inverseColor }: { status: string; type: string; color: string; mutedColor: string; inverseColor: string }) {
  if (status === 'COMPLETED') return <Check size={14} color={inverseColor} strokeWidth={3} />;
  if (status === 'FAILED') return <X size={14} color={inverseColor} strokeWidth={3} />;
  if (status === 'CANCELLED' || status === 'SKIPPED') return <SharpMinus size={13} color={mutedColor} strokeWidth={2.5} />;
  if (status === 'PAUSED') return <PauseCircle size={14} color={inverseColor} />;
  if (status === 'WAITING') return <Hand size={14} color={inverseColor} />;
  if (type === 'MOVE') return <Route size={13} color={status === 'EXECUTING' ? inverseColor : color} />;
  if (status === 'EXECUTING') return <Clock size={13} color={inverseColor} />;
  return <Circle size={10} color={color} />;
}

/** The workflow as stops; each opens to its steps. The current stop is open by default. */
export function JobStepsAccordion({
  tasks,
  places,
  activeStepId,
  suppressedErrorMessage,
}: {
  tasks: AppJobTaskItem[];
  places: PlaceDirectory;
  activeStepId?: string;
  suppressedErrorMessage?: string | null;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const stops = groupStops(tasks);
  const current = stops.find(stop => stop.steps.some(item => item.step.id === activeStepId))
    ?? stops.find(stop => stopStatus(stop) !== 'COMPLETED');
  const [open, setOpen] = useState<Record<string, boolean>>(() => (current ? { [current.key]: true } : {}));
  useEffect(() => {
    if (!current?.key) return;
    setOpen((prev) => (prev[current.key] ? prev : { ...prev, [current.key]: true }));
  }, [current?.key]);
  const done = stops.filter(stop => stopStatus(stop) === 'COMPLETED').length;
  const cancelledStops = stops.filter(stop => stopStatus(stop) === 'CANCELLED').length;
  const subtitleText = cancelledStops > 0
    ? `${t('{done} of {total} tasks done', { done, total: stops.length })} · ${t('{count} cancelled', { count: cancelledStops })}`
    : t('{done} of {total} tasks done', { done, total: stops.length });

  return (
    <View style={styles.card}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionIconWell}>
          <Route size={16} color={colors.textSecondary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text variant="headline" display="semibold" style={styles.sectionHeading}>Workflow Tasks</Text>
          <Text variant="caption" color="textSecondary">{subtitleText}</Text>
        </View>
      </View>
      {stops.map((stop, index) => {
        const status = stopStatus(stop);
        const tone = toneColors(colors, stepTone(status));
        const expanded = open[stop.key] ?? false;
        const place = formatPlaceDisplayName(places, stop.endpointCode, t('the stop'));
        const title = stop.action === 'PICKUP'
          ? t('Pick up at {place}', { place })
          : stop.action === 'DROPOFF'
            ? t('Deliver to {place}', { place })
            : stop.tasks[0].title;
        const stepsDone = stop.steps.filter(item => item.step.status === 'COMPLETED').length;
        const highlightWaiting = status === 'WAITING';

        return (
          <View
            key={stop.key}
            style={[
              styles.taskBlock,
              {
                borderColor: highlightWaiting ? colors.warningBorder : colors.border,
                backgroundColor: highlightWaiting && expanded ? colors.warningBg : colors.surface,
              },
            ]}
          >
            <Pressable
              onPress={() => {
                if (Platform.OS !== 'web' && !reducedMotion) {
                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                }
                setOpen(previous => ({ ...previous, [stop.key]: !expanded }));
              }}
              style={styles.taskHeader}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
            >
              <View style={[styles.taskNumber, { backgroundColor: tone.solid }]}>
                {status === 'COMPLETED'
                  ? <Check size={14} color={colors.textInverse} strokeWidth={3} />
                  : status === 'CANCELLED' || status === 'SKIPPED'
                    ? <SharpMinus size={14} color={colors.textInverse} strokeWidth={2.5} />
                    : <Text variant="caption" fontWeight="800" color={colors.textInverse}>{index + 1}</Text>}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text variant="bodyMedium" fontWeight="700">{title}</Text>
                <Text variant="caption" color={tone.fg} fontWeight="600">
                  {t(STEP_STATUS[status] ?? status)} · {t('{done}/{total} steps', { done: stepsDone, total: stop.steps.length })}
                </Text>
              </View>
              <RotatingChevron expanded={expanded} size={16} color={colors.foregroundStrong} />
            </Pressable>
            {expanded ? (
              <View style={styles.stepList}>
                {stop.steps.map(({ step, containerCode }, stepIndex) => {
                  const stepColors = toneColors(colors, stepTone(step.status));
                  const last = stepIndex === stop.steps.length - 1;
                  const isOutlinedNode =
                    step.status === 'PENDING' ||
                    step.status === 'READY' ||
                    step.status === 'CANCELLED' ||
                    step.status === 'SKIPPED';
                  const showStepError = Boolean(
                    step.errorMessage &&
                    (!suppressedErrorMessage || step.errorMessage.trim() !== suppressedErrorMessage.trim()),
                  );

                  const isActivePulseStep =
                    step.status === 'EXECUTING' ||
                    step.status === 'WAITING';

                  return (
                    <View key={step.id} style={styles.stepRow}>
                      <View style={styles.stepRail}>
                        <View style={styles.stepDotWrap}>
                          {isActivePulseStep ? (
                            <ActiveStepPulseRing
                              color={stepColors.solid}
                              reducedMotion={reducedMotion}
                            />
                          ) : null}
                          <View
                            style={[
                              styles.stepDot,
                              {
                                backgroundColor: isOutlinedNode ? colors.surface : stepColors.solid,
                                borderColor: step.status === 'CANCELLED' || step.status === 'SKIPPED'
                                  ? colors.borderStrong
                                  : stepColors.solid,
                              },
                            ]}
                          >
                            <StepIcon
                              status={step.status}
                              type={step.stepType}
                              color={stepColors.solid}
                              mutedColor={colors.textMuted}
                              inverseColor={colors.textInverse}
                            />
                          </View>
                        </View>
                        {!last ? (
                          <View
                            style={[
                              styles.stepLine,
                              { backgroundColor: step.status === 'COMPLETED' ? colors.success : colors.border },
                            ]}
                          />
                        ) : null}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : 12, gap: 2 }}>
                        <Text variant="bodyMedium" fontWeight={step.id === activeStepId ? '700' : '500'}>
                          {stepSentence(step, place, containerCode)}
                        </Text>
                        <Text variant="caption" color={stepColors.fg}>{t(STEP_STATUS[step.status] ?? step.status)}</Text>
                        {showStepError ? (
                          <View style={styles.stepError}>
                            <AlertTriangle size={12} color={colors.dangerText} style={{ marginTop: 2, flexShrink: 0 }} />
                            <Text variant="caption" color="dangerText" style={{ flex: 1 }}>{step.errorMessage}</Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** Compact single-row issue action while the job is open. */
export function ReportProblemCard({ onPress }: { onPress: () => void }) {
  const { styles, colors } = useThemedStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.reportRow, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel="Report an Issue"
    >
      <View style={styles.reportIconWell}>
        <AlertTriangle size={16} color={colors.dangerText} />
      </View>
      <Text variant="bodyMedium" fontWeight="600" color={colors.dangerText} style={{ flex: 1 }}>
        Report an Issue
      </Text>
      <CurvedChevronRight size={16} color={colors.textPrimary} />
    </Pressable>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  pressed: { opacity: 0.85 },
  card: { gap: 14, padding: 16, borderRadius: radii.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowBetweenWrap: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  pillRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, flexShrink: 1 },
  blockingNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    backgroundColor: colors.warningBg,
  },
  linkButton: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: colors.primaryLight },
  route: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  routeEnd: { flex: 1, minWidth: 0, gap: 3, padding: 12, borderRadius: radii.md, backgroundColor: colors.surfaceSubtle },
  microLabel: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  routePlaceTitle: {
    fontSize: 16.5,
    lineHeight: 21,
    letterSpacing: -0.3,
  },
  progressPercentText: {
    fontSize: 15,
    lineHeight: 20,
    letterSpacing: -0.25,
  },
  terminalSummary: {
    gap: 10,
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSubtle,
  },
  terminalRobot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  cancelNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  robotBox: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radii.md, backgroundColor: colors.surfaceSubtle },
  robotIconWell: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  robotCodeTitle: { fontSize: 14, fontFamily: typography.fontMono, flexShrink: 1 },
  robotStats: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  robotStat: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  statDivider: { width: StyleSheet.hairlineWidth, height: 12, backgroundColor: colors.borderStrong },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  sectionIconWell: {
    width: 32,
    height: 32,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  sectionHeading: {
    fontSize: 16.5,
    lineHeight: 21,
    letterSpacing: -0.3,
  },
  containerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: radii.md, backgroundColor: colors.surfaceSubtle },
  containerTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  inlineRoute: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  custodyTrack: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  custodySeg: { flex: 1, height: 3, borderRadius: 2 },
  taskBlock: { borderRadius: radii.md, borderWidth: 1, overflow: 'hidden' },
  taskHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
  taskNumber: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  stepList: { paddingHorizontal: 14, paddingBottom: 14, paddingTop: 2 },
  stepRow: { flexDirection: 'row', gap: 12 },
  stepRail: { alignItems: 'center', width: 26 },
  stepDotWrap: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  stepDot: { width: 26, height: 26, borderRadius: 13, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  stepLine: { width: 2, flex: 1, minHeight: 12 },
  stepError: { flexDirection: 'row', alignItems: 'flex-start', gap: 4, marginTop: 2 },
  reportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  reportIconWell: {
    width: 32,
    height: 32,
    borderRadius: radii.sm,
    backgroundColor: colors.dangerBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
