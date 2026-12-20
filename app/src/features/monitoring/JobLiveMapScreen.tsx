import { WarehouseMapLayer } from '../../shared/components/WarehouseMapLayer';
import { getMapVersionDetail } from '../../shared/api';
import React, { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Platform,
  Pressable,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ProgressMeter, StatusPill, Text } from '../../shared/ui';
import { Bot, ChevronRight, RefreshCw } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { t } from '../../shared/i18n';
import { LivePulseDot, SPRING_SHEET, TIMING_FAST, useReducedMotionPreference } from '../../shared/motion';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { BatteryIndicator, OnlineBadge } from '../../shared/ui/RobotBadges';
import { robotStatusLabel } from '../../shared/maps/robotLabels';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { ThemeColors } from '../../shared/theme/colors';
import { dockReservedSpace } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useScreenKeepAwake } from '../../shared/utils/useScreenKeepAwake';

import { useRealtimeEvents } from '../../shared/realtime';
import { getJobDetail, localizeRobot } from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import {
  formatJobStepSentence,
  formatPlaceDisplayName,
  isTerminalJobStatus,
  mapJobDetailToAppJobItem,
} from '../jobs/jobData';
import { useAuth } from '../auth/authContext';
import { useMapFleet } from '../../shared/maps/hooks/useMapFleet';
import { mapRobotState } from '../../shared/maps/mapTelemetry';
import { displayCode } from '../../shared/displayCode';

const SHEET_GAP = 8;
const DOCK_ZONE_GAP = 12;
const SHEET_FALLBACK_HEIGHT = 124;

const WEB_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(24px) saturate(180%)',
        WebkitBackdropFilter: 'blur(24px) saturate(180%)',
      } as unknown as ViewStyle)
    : null;

export function JobLiveMapScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  useScreenKeepAwake('job-live-map', true);
  const sheetEnterY = useSharedValue(reducedMotion ? 0 : 18);
  const sheetEnterOpacity = useSharedValue(reducedMotion ? 1 : 0);

  useEffect(() => {
    if (reducedMotion) {
      sheetEnterY.value = 0;
      sheetEnterOpacity.value = 1;
      return;
    }
    sheetEnterY.value = withSpring(0, SPRING_SHEET);
    sheetEnterOpacity.value = withTiming(1, TIMING_FAST);
    return () => {
      cancelAnimation(sheetEnterY);
      cancelAnimation(sheetEnterOpacity);
    };
  }, [reducedMotion, sheetEnterY, sheetEnterOpacity]);

  const sheetMotionStyle = useAnimatedStyle(
    () => ({
      opacity: sheetEnterOpacity.value,
      transform: [{ translateY: sheetEnterY.value }],
    }),
    Platform.OS === 'web' ? [sheetEnterOpacity, sheetEnterY] : undefined,
  );
  const insets = useSafeAreaInsets();
  const { session } = useAuth();
  const { params, dockHeight, goBack, navigate, replace } = useNavigation();
  const { lastJobUpdate } = useRealtimeEvents();
  const dockInset = dockReservedSpace(dockHeight);
  const [sheetHeight, setSheetHeight] = useState(0);
  const sheetBottom = Math.max(insets.bottom, SHEET_GAP);
  const dockZoneBottom = sheetBottom + (sheetHeight || SHEET_FALLBACK_HEIGHT) + DOCK_ZONE_GAP;
  const initialRobotParam =
    typeof params?.robotId === 'string' && params.robotId !== 'Unassigned' ? params.robotId : '';
  const [selectedRobot, setSelectedRobot] = useState<string>(initialRobotParam);
  const [endpointSheetOpen, setEndpointSheetOpen] = useState(false);
  const [toastFeedback, setToastFeedback] = useState<string | null>(null);
  const jobId = params?.jobId || '';
  const job = useQuery({
    queryKey: ['live-map-job', jobId],
    queryFn: () => getJobDetail(jobId),
    enabled: !!jobId,
    refetchInterval: (q) => (q.state.data && isTerminalJobStatus(q.state.data.status) ? false : 5_000),
  });
  const fleet = useMapFleet(session?.id || '');
  const mapId = job.data?.mapVersionId;
  const mapQuery = useQuery({
    queryKey: ['live-map-detail', mapId],
    queryFn: ({ signal }) => getMapVersionDetail(mapId!, signal),
    enabled: !!mapId,
  });
  const activeMap = mapQuery.data && mapQuery.data.id === mapId ? mapQuery.data : null;
  const fleetRobots = fleet.robots;
  const liveJob = useMemo(() => (job.data ? mapJobDetailToAppJobItem(job.data) : null), [job.data]);
  const places = usePlaceDirectory();
  const mapError = job.error?.message || mapQuery.error?.message || fleet.error?.message || (!jobId ? 'Open a job to view its map.' : null);
  const route = params?.route || t('No Job Selected');
  const headerJobNo = displayCode(liveJob?.jobNo);
  const topBanner = toastFeedback
    ? { text: toastFeedback, tone: 'info' as const }
    : mapError
      ? { text: mapError, tone: 'danger' as const }
      : null;
  const formattedRoute = liveJob && (liveJob.sourceEndpointCode || liveJob.destinationEndpointCode)
    ? `${formatPlaceDisplayName(places, liveJob.sourceEndpointCode, t('Pick-up'))} → ${formatPlaceDisplayName(places, liveJob.destinationEndpointCode, t('Drop-off'))}`
    : route;

  useEffect(() => {
    if (lastJobUpdate?.jobId === jobId) void job.refetch();
  }, [lastJobUpdate, jobId, job.refetch]);

  useEffect(() => { setSelectedRobot(initialRobotParam); }, [jobId, initialRobotParam]);

  useEffect(() => {
    const robots = fleet.data?.items || [];
    const requested = initialRobotParam
      ? robots.find(robot => robot.id === initialRobotParam || robot.code === initialRobotParam)
      : undefined;
    const assigned = robots.find(robot => robot.id === job.data?.contextValues?.assignedRobotId);
    setSelectedRobot(current => {
      if (current) {
        const match = robots.find(robot => (robot.code === current || robot.id === current) && (!mapId || robot.currentMapVersionId === mapId));
        if (match) return match.code;
      }
      return assigned?.code || requested?.code || '';
    });
  }, [fleet.data, job.data, initialRobotParam, mapId]);

  // SignalR refreshes the complete snapshot; it never joins an event pose to an older map ID.
  const telemetry = selectedRobot
    ? fleetRobots.find(robot => robot.code === selectedRobot && (!activeMap?.id || robot.currentMapVersionId === activeMap.id))
    : undefined;
  const telemetryState = telemetry && activeMap ? mapRobotState(telemetry, activeMap, Date.now(), fleet.updateMode) : null;
  const lastReported = telemetryState?.lastReported;
  const liveMission = useMemo(() => {
    if (!liveJob || liveJob.status === 'CANCELLED' || liveJob.status === 'FAILED') return null;
    const isCompleted = liveJob.status === 'COMPLETED';
    const isPaused = liveJob.status === 'PAUSED';
    const isQueued = liveJob.status === 'QUEUED' || liveJob.status === 'CREATED';
    const isWaitingHandover = Boolean(liveJob.hasWaitingHandover && liveJob.status === 'RUNNING');
    const progress = isCompleted ? 100 : Math.max(0, Math.min(100, liveJob.progressPercent ?? 0));

    let label: string;
    if (isCompleted) {
      label = t('Job completed');
    } else if (isPaused) {
      label = t('Execution paused');
    } else if (isQueued) {
      label = t('Queued · Waiting for available robot');
    } else {
      const activeTask =
        liveJob.tasks.find((task) => task.steps.some((step) => step.id === liveJob.activeStepId))
        ?? liveJob.tasks.find((task) => task.steps.some((step) => step.status === 'WAITING' || step.status === 'EXECUTING'));
      const activeStep =
        activeTask?.steps.find((step) => step.id === liveJob.activeStepId)
        ?? activeTask?.steps.find((step) => step.status === 'WAITING' || step.status === 'EXECUTING');
      if (activeStep && activeTask) {
        const place = formatPlaceDisplayName(places, activeTask.endpointCode, t('the stop'));
        const rawContainerId = activeStep.resolvedInputs?.containerId || activeTask.contextValues?.containerId;
        const containerCode = typeof rawContainerId === 'string'
          ? liveJob.containers.find((c) => c.containerId === rawContainerId)?.code
          : undefined;
        label = formatJobStepSentence(activeStep, place, containerCode, t);
      } else if (isWaitingHandover) {
        label = t('Robot arrived · Waiting for staff handover');
      } else {
        const speedVal = Number(telemetry?.linearVelocity ?? 0);
        label = Number.isFinite(speedVal) && Math.abs(speedVal) >= 0.02
          ? t('Robot in motion on warehouse floor')
          : t('Coordinating traffic route');
      }
    }

    const tone = isCompleted
      ? ('success' as const)
      : isWaitingHandover || isPaused
        ? ('warning' as const)
        : ('primary' as const);
    const pulse = !isCompleted && !isPaused && !isQueued;
    return {
      jobId: liveJob.id,
      label,
      progress,
      tone,
      pulse,
      isWaitingHandover,
      isCompleted,
      isQueued,
    };
  }, [liveJob, places, telemetry?.linearVelocity]);
  const handleRefresh = async () => {
    if (!jobId) { setToastFeedback('Open a job to view its map.'); return; }
    triggerHaptic('tap');
    const results = await Promise.all([job.refetch(), fleet.refetch(), ...(mapId ? [mapQuery.refetch()] : [])]);
    setToastFeedback(results.some(result => result.isError) ? 'Map refresh failed. Try again.' : 'Map snapshot refreshed.');
  };
  useEffect(() => {
    if (!toastFeedback) return;
    const timer = setTimeout(() => setToastFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [toastFeedback]);

  return (
    <View style={styles.container}>
      {/* Safe-Area Aware Industrial SubScreenHeader with Back & Center Actions */}
      <SubScreenHeader
        label={selectedRobot ? t('Tracking {robot}', { robot: selectedRobot }) : t('Live Job')}
        title={headerJobNo.length === 36 ? 'Live Job' : headerJobNo}
        onBack={goBack}
        rightAction={
          <Pressable
            onPress={() => { void handleRefresh(); }}
            style={({ pressed }) => [
              styles.headerLocateBtn,
              pressed && styles.headerLocateBtnPressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel="Refresh map snapshot"
          >
            <RefreshCw size={20} color={colors.textPrimary} />
          </Pressable>
        }
      />

      <View style={styles.mapViewport}>
        {topBanner && (
          <View style={[styles.toast, topBanner.tone === 'danger' && styles.toastDanger]}>
            <Text variant="caption" fontWeight="600" color={topBanner.tone === 'danger' ? 'dangerText' : 'darkActionText'}>
              {t(topBanner.text)}
            </Text>
          </View>
        )}

        <WarehouseMapLayer map={activeMap} robots={fleetRobots}
          onLocalizeRobot={sessionIs(session, ROLES.everyone)
            ? async (robotId, endpointId) => { await localizeRobot(robotId, endpointId); setToastFeedback('Localize command accepted.'); void fleet.refetch(); }
            : undefined}
          onManualDrive={sessionIs(session, ROLES.adminOrTechnician)
            ? (robotId) => navigate('manual_drive', { robotId })
            : undefined}
          jobContext={liveJob && (!liveJob.mapVersionId || liveJob.mapVersionId === activeMap?.id)
            ? {
                jobId: job.data?.id ?? jobId,
                status: job.data?.status ?? liveJob.status,
                robotId:
                  typeof job.data?.contextValues?.assignedRobotId === 'string'
                    ? job.data.contextValues.assignedRobotId
                    : telemetry?.id ?? null,
                pickupCode: liveJob.sourceEndpointCode,
                dropoffCode: liveJob.destinationEndpointCode,
                robotCode: liveJob.robot && liveJob.robot !== 'Unassigned' ? liveJob.robot : undefined,
              }
            : undefined}
          selectedRobot={selectedRobot} onSelectRobot={setSelectedRobot} updateMode={fleet.updateMode} loading={!!jobId && (job.isPending || mapQuery.isEnabled && mapQuery.isPending)} contentInsets={{ top: 0, bottom: dockZoneBottom }}
          floatingSheetBottom={sheetBottom} onEndpointSheetOpenChange={setEndpointSheetOpen} />

        {/* Telemetry Bottom Sheet */}
        {!endpointSheetOpen ? (
        <Animated.View
          style={[styles.telemetrySheet, WEB_GLASS_STYLE, { bottom: sheetBottom }, sheetMotionStyle]}
          onLayout={(event) => setSheetHeight(event.nativeEvent.layout.height)}
        >
          <View style={styles.sheetTop}>
            <View
              style={[
                styles.sheetRobotIconWell,
                telemetry?.isOnline
                  ? { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }
                  : { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
              ]}
            >
              <Bot size={18} color={telemetry?.isOnline ? colors.primaryText : colors.textMuted} />
            </View>
            <View style={styles.sheetTitleCol}>
              <Text variant="headline" display="bold" style={styles.sheetRobotId} numberOfLines={1}>
                {selectedRobot || t('No robot assigned')}
              </Text>
              <Text variant="caption" color="textSecondary" style={styles.sheetRoute} numberOfLines={1}>
                {formattedRoute}
              </Text>
            </View>
            {telemetry ? <OnlineBadge online={!!telemetry.isOnline} /> : <OnlineBadge online={false} label="No robot" />}
          </View>

          {liveMission ? (
            <View style={styles.missionStrip}>
              <View style={styles.missionHeaderRow}>
                <View style={styles.missionLabelRow}>
                  <LivePulseDot
                    color={
                      liveMission.tone === 'success'
                        ? colors.success
                        : liveMission.tone === 'warning'
                          ? colors.warning
                          : liveMission.isQueued
                            ? colors.textMuted
                            : colors.primary
                    }
                    pulse={liveMission.pulse}
                    size={6}
                  />
                  <Text
                    variant="caption"
                    fontWeight="600"
                    color={
                      liveMission.tone === 'warning'
                        ? 'warningText'
                        : liveMission.tone === 'success'
                          ? 'successText'
                          : 'textPrimary'
                    }
                    numberOfLines={1}
                    style={styles.missionLabelText}
                  >
                    {liveMission.label}
                  </Text>
                </View>
                <Text variant="caption" fontWeight="700" color="textPrimary" style={styles.missionPercent}>
                  {`${liveMission.progress}%`}
                </Text>
              </View>
              <ProgressMeter
                value={liveMission.progress}
                tone={liveMission.tone}
                height={3.5}
                accessibilityLabel={t('Job progress {percent}%', { percent: liveMission.progress })}
              />
              {liveMission.isWaitingHandover ? (
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    replace('job_detail', { jobId: liveMission.jobId });
                  }}
                  style={({ pressed }) => [
                    styles.handoverCallout,
                    pressed && styles.handoverCalloutPressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={t('Robot at stop · Open Handover')}
                >
                  <Text variant="caption" fontWeight="700" color="warningText" numberOfLines={1} style={styles.handoverCalloutText}>
                    {t('Robot at stop · Open Handover')}
                  </Text>
                  <ChevronRight size={15} color={colors.warningText} />
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {/* Instrument Telemetry Strip */}
          <View style={styles.metricRow}>
            <View style={styles.metricCol}>
              <BatteryIndicator percent={telemetry && Number.isFinite(Number(telemetry.batteryPercent)) ? Number(telemetry.batteryPercent) : null} charging={telemetry?.status === 'CHARGING'} />
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Battery</Text>
            </View>
            <View style={styles.metricCol}>
              {telemetry && Number.isFinite(Number(telemetry.linearVelocity)) ? (
                <View style={styles.speedRow}>
                  <Text display="bold" color="textPrimary" style={styles.speedNumber} numberOfLines={1}>
                    {Math.abs(Number(telemetry.linearVelocity)).toFixed(2)}
                  </Text>
                  <Text mono color="textMuted" style={styles.speedUnit}>
                    m/s
                  </Text>
                </View>
              ) : (
                <Text display="bold" color="textMuted" style={styles.speedNumber}>—</Text>
              )}
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Speed</Text>
            </View>
            <View style={[styles.metricCol, { borderRightWidth: 0 }]}>
              <StatusPill
                status={telemetry?.status ?? 'UNKNOWN'}
                label={t(robotStatusLabel(telemetry?.status))}
                size="sm"
                dot
                pulse={telemetry?.status === 'EXECUTING' || telemetry?.status === 'ERROR'}
                style={styles.statusPillCentered}
              />
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Status</Text>
            </View>
          </View>
        </Animated.View>
        ) : null}
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  headerLocateBtn: {
    width: 44,
    height: 44,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerLocateBtnPressed: {
    backgroundColor: colors.surfaceMuted,
  },
  toast: {
    position: 'absolute',
    top: 56,
    alignSelf: 'center',
    maxWidth: '90%',
    backgroundColor: colors.darkAction,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    zIndex: 50,
    ...shadows.float,
  },
  toastDanger: {
    backgroundColor: isDark ? 'rgba(45, 22, 23, 0.95)' : colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  mapViewport: {
    flex: 1,
    backgroundColor: colors.mapBackground,
    position: 'relative',
    overflow: 'hidden',
  },
  telemetrySheet: {
    position: 'absolute',
    left: 14,
    right: 14,
    backgroundColor:
      Platform.OS === 'web'
        ? isDark
          ? 'rgba(21, 23, 28, 0.94)'
          : 'rgba(255, 255, 255, 0.96)'
        : colors.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.09)',
    padding: 15,
    ...shadows.float,
  },
  sheetTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetRobotIconWell: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  sheetTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sheetRobotId: {
    fontSize: 16.5,
    lineHeight: 20,
    letterSpacing: -0.35,
    fontVariant: ['tabular-nums'],
  },
  sheetRoute: {
    marginTop: 0,
  },
  missionStrip: {
    marginTop: 11,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: 7,
  },
  missionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  missionLabelRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  missionLabelText: {
    flex: 1,
    minWidth: 0,
  },
  missionPercent: {
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  handoverCallout: {
    marginTop: 2,
    minHeight: 36,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: radii.sm,
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  handoverCalloutPressed: {
    opacity: 0.82,
  },
  handoverCalloutText: {
    flex: 1,
    minWidth: 0,
  },
  metricRow: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    marginTop: 12,
    paddingTop: 11,
  },
  metricCol: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.border,
    paddingHorizontal: 4,
    gap: 4,
  },
  statusPillCentered: {
    alignSelf: 'center',
  },
  speedRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 3,
  },
  speedNumber: {
    fontSize: 17,
    lineHeight: 20,
    letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  speedUnit: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '600',
  },
  metricLabel: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '700',
    letterSpacing: 0.75,
    textTransform: 'uppercase',
    marginTop: 0,
  },
});
