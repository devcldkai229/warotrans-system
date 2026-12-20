import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  BackHandler,
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import {
  BatteryMedium,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ShieldAlert,
} from 'lucide-react-native';
import { t } from '../../shared/i18n';
import { EASE_OUT, LivePulseDot, SPRING_SNAP, useReducedMotionPreference } from '../../shared/motion';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import type { ThemeColors } from '../../shared/theme/colors';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import {
  Button,
  CurvedArrowRight,
  ProgressMeter,
  SharpPlus,
  StatusPill,
  statusTone,
  Text,
} from '../../shared/ui';
import { toast } from '../../shared/context/ToastContext';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useScreenKeepAwake } from '../../shared/utils/useScreenKeepAwake';
import { useRealtimeEvents } from '../../shared/realtime';
import { getOperatingContext } from '../../shared/api/operatingContextApi';
import { homeFleetOnMap } from './homeFleet';
import { listJobs, localizeRobot } from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { AppJobItem, formatPlaceDisplayName, JOB_STATUS_PRESENTATION, mapJobDetailToAppJobItem, EMPTY_JOB } from '../jobs/jobData';
import { ContainerRoutes } from '../jobs/ContainerRoutes';
import { HomeMapPanel } from './HomeMapPanel';
import { RobotJobCard } from './RobotJobCard';
import { dockReservedSpace } from '../../shared/theme/layout';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { useMapFleet } from '../../shared/maps/hooks/useMapFleet';
import { displayCode } from '../../shared/displayCode';


const INITIAL_JOB = EMPTY_JOB;

const WEB_SHEET_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(24px) saturate(180%)',
        WebkitBackdropFilter: 'blur(24px) saturate(180%)',
      } as unknown as ViewStyle)
    : null;

function AnimatedReveal({
  offsetY = 8,
  reducedMotion,
  children,
}: {
  offsetY?: number;
  reducedMotion: boolean;
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(0);
  const translateY = useSharedValue(reducedMotion ? 0 : offsetY);

  useEffect(() => {
    opacity.value = withTiming(1, {
      duration: reducedMotion ? 100 : 180,
      easing: EASE_OUT,
    });
    if (!reducedMotion && offsetY !== 0) {
      translateY.value = withTiming(0, { duration: 180, easing: EASE_OUT });
    }
  }, [offsetY, reducedMotion, opacity, translateY]);

  const animatedStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateY: translateY.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateY] : undefined,
  );

  return <Animated.View style={animatedStyle}>{children}</Animated.View>;
}

/**
 * Modern "Command Center" HomeScreen.
 *
 * Visual Architecture:
 *   - Background: Live Interactive 2D Warehouse Telemetry Map with AMR markers,
 *     published geometry and telemetry from the same map version.
 *   - Foreground Float: Next Handover Task card (peek sheet), with smooth
 *     expand/collapse to inspect the full fleet status.
 */
export function HomeScreen({ isFocused = true }: { isFocused?: boolean } = {}) {
  const { session } = useAuth();
  const { navigate, dockHeight } = useNavigation();
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const places = usePlaceDirectory();
  const reducedMotion = useReducedMotionPreference();
  useScreenKeepAwake('home-live-map', isFocused);
  const [peekSheetHeight, setPeekSheetHeight] = useState(86);
  const fleetQuery = useMapFleet(session?.id || '', isFocused);
  // robot.localize: tell a robot where it stands after power-on; the snapshot refresh shows LOCALIZED when it converged.
  const onLocalizeRobot = sessionIs(session, ROLES.everyone)
    ? async (robotId: string, endpointId: string) => { await localizeRobot(robotId, endpointId); toast.success('Localize command accepted.'); void fleetQuery.refetch(); }
    : undefined;
  const onManualDrive = sessionIs(session, ROLES.adminOrTechnician)
    ? (robotId: string) => navigate('manual_drive', { robotId })
    : undefined;
  const rawFleet = fleetQuery.robots;
  const onlineFleet = useMemo(() => rawFleet.filter(robot => robot.isOnline), [rawFleet]);
  const [selectedRobotId, setSelectedRobotId] = useState<string>('');
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  // A robot tapped on the map: the card shows only that robot's current Job (none: says so). It stays while the robot
  // is followed and after its sheet closes; "Show all Jobs" or deselecting the robot clears it.
  const [robotFocus, setRobotFocus] = useState<string>('');
  const [isFleetExpanded, setIsFleetExpanded] = useState<boolean>(false);
  const [isSheetExpanded, setIsSheetExpanded] = useState<boolean>(false);
  const [endpointSheetOpen, setEndpointSheetOpen] = useState<boolean>(false);
  const { lastJobUpdate } = useRealtimeEvents();
  const operating = useQuery({
    queryKey: ['operating-context'],
    queryFn: () => getOperatingContext(),
    staleTime: 15_000,
    refetchInterval: isFocused ? 30_000 : false,
  });
  const jobsQuery = useQuery({
    queryKey: ['jobs', session?.id],
    queryFn: () => listJobs(),
    enabled: Boolean(session?.id),
    refetchInterval: isFocused ? 5_000 : false,
  });
  const { refetch: refetchJobs } = jobsQuery;

  useEffect(() => {
    if (lastJobUpdate && isFocused) void refetchJobs();
  }, [lastJobUpdate, isFocused, refetchJobs]);

  const activeJobs = useMemo(() => {
    const mapped = (jobsQuery.data || []).filter(job => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status))
      .map(job => mapJobDetailToAppJobItem(job, session?.id));
    const priority = (job: AppJobItem) => job.hasWaitingHandover ? 0
      : ['RECOVERY_REQUIRED', 'PAUSED'].includes(job.status) ? 1
      : job.status === 'RUNNING' ? 2 : ['QUEUED', 'CREATED'].includes(job.status) ? 3 : 4;
    return mapped.sort((a, b) => priority(a) - priority(b));
  }, [jobsQuery.data, session?.id]);

  // The Jobs the card may show: every active Job, or only the focused robot's.
  const shownJobs = useMemo(() => {
    if (!robotFocus) return activeJobs;
    const robot = rawFleet.find(r => r.code === robotFocus || r.id === robotFocus);
    return activeJobs.filter(
      job => (job.robot && job.robot === robotFocus) || (robot != null && job.assignedRobotId === robot.id),
    );
  }, [activeJobs, robotFocus, rawFleet]);

  const activeJobIndex = useMemo(() => {
    if (!shownJobs.length) return -1;
    if (selectedJobId) {
      const idx = shownJobs.findIndex(job => job.id === selectedJobId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [shownJobs, selectedJobId]);

  const activeJob = activeJobIndex >= 0 ? shownJobs[activeJobIndex] : INITIAL_JOB;

  const handleSelectRobot = useCallback((code: string) => {
    setSelectedRobotId(code);
    setRobotFocus(code);
    if (!code) return;
    const matched = onlineFleet.find(r => r.code === code || r.id === code);
    const robotJob = activeJobs.find(
      job =>
        (job.robot && job.robot === code)
        || (matched && job.assignedRobotId === matched.id),
    );
    setSelectedJobId(robotJob?.id ?? '');
  }, [onlineFleet, activeJobs]);

  const clearRobotFocus = useCallback(() => {
    triggerHaptic('tap');
    setRobotFocus('');
  }, []);

  const stepActiveJob = useCallback((delta: -1 | 1) => {
    if (shownJobs.length <= 1 || activeJobIndex < 0) return;
    triggerHaptic('tap');
    const nextIndex = (activeJobIndex + delta + shownJobs.length) % shownJobs.length;
    const nextJob = shownJobs[nextIndex];
    setSelectedJobId(nextJob.id);
    if (!robotFocus && nextJob.robot && nextJob.robot !== 'Unassigned' && onlineFleet.some(r => r.code === nextJob.robot)) {
      setSelectedRobotId(nextJob.robot);
    }
  }, [shownJobs, activeJobIndex, onlineFleet, robotFocus]);

  const fleetUpdateMode = fleetQuery.isError || fleetQuery.isPaused ? 'unavailable' : fleetQuery.updateMode;
  const fleetStatusCurrent = fleetUpdateMode !== 'unavailable' && fleetUpdateMode !== 'paused';
  const robots = useMemo(() => homeFleetOnMap(onlineFleet, operating.data, fleetUpdateMode), [onlineFleet, operating.data, fleetUpdateMode]);
  const activeRobotCount = robots.filter(robot => robot.active).length;
  const fleetCountLabel = operating.data ? `${fleetStatusCurrent ? activeRobotCount : '—'}/${robots.length}` : '…';

  useEffect(() => {
    if (selectedRobotId && !onlineFleet.some(robot => robot.code === selectedRobotId)) {
      setSelectedRobotId('');
      setRobotFocus('');
    }
  }, [onlineFleet, selectedRobotId]);

  const canCreateTransport = sessionIs(session, ROLES.adminOrStaff);
  const hasActiveJob = Boolean(activeJob.id);

  const isWaitingHandover = Boolean(activeJob.hasWaitingHandover);
  const isCreated = activeJob.status === 'CREATED';
  const isQueuedOrCreated = isCreated || activeJob.status === 'QUEUED';
  const activeStatusLabel = isWaitingHandover ? 'Awaiting Handover' : JOB_STATUS_PRESENTATION[activeJob.status]?.label || activeJob.status;
  const collapsedStatusLabel = isWaitingHandover ? 'At Stop' : JOB_STATUS_PRESENTATION[activeJob.status]?.label || activeJob.status;
  const activeTargetLabel = formatPlaceDisplayName(
    places,
    activeJob.destinationEndpointCode || activeJob.target,
    t('Unknown Destination'),
  );
  const activePositionLabel = isWaitingHandover ? 'At Stop' : isQueuedOrCreated ? 'Queued' : activeJob.status === 'RUNNING' ? 'En Route' : activeJob.status;
  const collapsedBtnTitle = isWaitingHandover ? 'Verify' : isCreated ? 'Start' : 'Open';
  const expandedBtnTitle = isWaitingHandover ? 'Verify Handover' : isCreated ? 'Open & Start Job' : 'View Job Detail';

  const collapsedTone = statusTone(isWaitingHandover ? 'WAITING_HANDOVER' : activeJob.status);
  const collapsedStatusDotColor =
    collapsedTone === 'danger'
      ? colors.danger
      : collapsedTone === 'warning'
      ? colors.warning
      : collapsedTone === 'info'
      ? colors.primary
      : collapsedTone === 'success'
      ? isDark
        ? '#30D158'
        : '#34C759'
      : colors.textMuted;

  const emptyStatusDotColor = jobsQuery.isError
    ? colors.danger
    : !jobsQuery.isPending && fleetStatusCurrent && activeRobotCount > 0
    ? isDark
      ? '#30D158'
      : '#34C759'
    : colors.textMuted;
  const focusedIdle = Boolean(robotFocus) && !jobsQuery.isPending && !jobsQuery.isError;
  const emptyHeadline = jobsQuery.isPending
    ? 'Loading Jobs…'
    : jobsQuery.isError
    ? 'Jobs Unavailable'
    : focusedIdle
    ? t('No current Job')
    : 'No Active Jobs';
  const emptySubtitle = jobsQuery.isError
    ? jobsQuery.error.message
    : focusedIdle
    ? robotFocus
    : jobsQuery.isPending
    ? 'Checking active tasks…'
    : !fleetStatusCurrent
    ? 'Live status unavailable'
    : activeRobotCount === 0
    ? 'No online robots on this map'
    : activeRobotCount === 1
    ? '1 robot online'
    : t('{count} robots online', { count: activeRobotCount });

  const isSheetExpandedRef = useRef(isSheetExpanded);
  isSheetExpandedRef.current = isSheetExpanded;
  const peekDragY = useSharedValue(0);

  const setSheetExpandedSmooth = useCallback(
    (next: boolean) => {
      if (isSheetExpandedRef.current === next) return;
      triggerHaptic('tap');
      if (!reducedMotion && Platform.OS !== 'web') {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      }
      setIsSheetExpanded(next);
    },
    [reducedMotion],
  );

  const toggleSheetExpand = useCallback(() => {
    setSheetExpandedSmooth(!isSheetExpandedRef.current);
  }, [setSheetExpandedSmooth]);

  const peekSwipeGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-10, 10])
        .onUpdate((event) => {
          peekDragY.value = Math.max(-12, Math.min(18, event.translationY * 0.24));
        })
        .onEnd((event) => {
          peekDragY.value = withSpring(0, SPRING_SNAP);
          if (event.translationY < -20 || event.velocityY < -360) {
            scheduleOnRN(setSheetExpandedSmooth, true);
          } else if (event.translationY > 24 || event.velocityY > 380) {
            scheduleOnRN(setSheetExpandedSmooth, false);
          }
        })
        .onFinalize((_, success) => {
          if (!success) {
            peekDragY.value = withSpring(0, SPRING_SNAP);
          }
        }),
    [peekDragY, setSheetExpandedSmooth],
  );

  const peekCardMotionStyle = useAnimatedStyle(
    () => ({
      transform: [{ translateY: peekDragY.value }],
    }),
    Platform.OS === 'web' ? [peekDragY] : undefined,
  );

  useEffect(() => {
    if (Platform.OS !== 'android' || !isFocused || !isSheetExpanded) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!reducedMotion && Platform.OS !== 'web') {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      }
      setIsSheetExpanded(false);
      return true;
    });
    return () => sub.remove();
  }, [isFocused, isSheetExpanded, reducedMotion]);

  const toggleFleetExpand = () => {
    triggerHaptic('tap');
    if (!reducedMotion && Platform.OS !== 'web') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setIsFleetExpanded(!isFleetExpanded);
  };

  const handleStartHandover = () => {
    if (!activeJob.id) { navigate('jobs'); return; }
    triggerHaptic('tap');
    navigate('job_detail', { jobId: activeJob.id });
  };

  const activeJobRobotId = useMemo(
    () =>
      activeJob.id
        ? onlineFleet.find((r) => r.code === activeJob.robot || r.id === activeJob.robot)?.id ?? null
        : null,
    [activeJob.id, activeJob.robot, onlineFleet],
  );
  const mapJobContext = useMemo(
    () =>
      activeJob.id
        ? {
            jobId: activeJob.id,
            status: activeJob.status,
            robotId: activeJobRobotId,
            pickupCode: activeJob.sourceEndpointCode,
            dropoffCode: activeJob.destinationEndpointCode,
            robotCode: activeJob.robot,
          }
        : undefined,
    [
      activeJob.id,
      activeJob.status,
      activeJobRobotId,
      activeJob.sourceEndpointCode,
      activeJob.destinationEndpointCode,
      activeJob.robot,
    ],
  );

  const destructiveColor = isDark ? '#FF453A' : '#DC2626';

  return (
    <View style={styles.root}>
      {/* 1. Full-screen Interactive 2D Facility Map */}
      <HomeMapPanel
        active={isFocused}
        bottomInset={dockReservedSpace(dockHeight) + peekSheetHeight + 10}
        onOpenJobs={() => navigate('jobs')}
        fleet={onlineFleet}
        updateMode={fleetQuery.updateMode}
        jobContext={mapJobContext}
        jobMapVersionId={activeJob.id ? activeJob.mapVersionId : undefined}
        onLocalizeRobot={onLocalizeRobot}
        onManualDrive={onManualDrive}
        onReportHazard={
          sessionIs(session, ROLES.everyone)
            ? (preset) => navigate('block_path', preset ?? {})
            : undefined
        }
        floatingSheetBottom={dockHeight + 10}
        onEndpointSheetOpenChange={setEndpointSheetOpen}
        selectedRobotId={selectedRobotId}
        onSelectRobot={handleSelectRobot}
        robotJobCard={robotFocus ? (
          <RobotJobCard
            job={activeJob.id ? activeJob : null}
            loading={jobsQuery.isPending}
            error={jobsQuery.isError}
            onOpenJob={jobId => {
              triggerHaptic('tap');
              navigate('job_detail', { jobId });
            }}
          />
        ) : undefined}
        style={styles.mapCanvas}
      />

      {/* 2. Floating Next Handover Task Card (Peek Sheet) */}
      {!endpointSheetOpen ? (
      <Animated.View
        onLayout={event => {
          if (!isSheetExpanded || !hasActiveJob) {
            setPeekSheetHeight(event.nativeEvent.layout.height);
          }
        }}
        style={[
          styles.peekSheetContainer,
          !hasActiveJob && styles.peekSheetCompact,
          WEB_SHEET_GLASS_STYLE,
          { bottom: dockHeight + 10 },
          peekCardMotionStyle,
        ]}
      >
        {hasActiveJob ? (
          <GestureDetector gesture={peekSwipeGesture}>
            <Pressable
              onPress={toggleSheetExpand}
              style={styles.cardHeaderHandle}
              hitSlop={{ top: 14, bottom: 14, left: 24, right: 24 }}
              accessibilityRole="button"
              accessibilityLabel={t(isSheetExpanded ? 'Collapse card' : 'Expand card')}
            >
              <View style={styles.dragPill} />
            </Pressable>
          </GestureDetector>
        ) : null}
        {fleetQuery.isError ? <Text variant="caption" color={colors.dangerText}>Fleet could not be refreshed. Showing last reported positions.</Text> : null}

        {robotFocus ? (
          <View style={styles.focusRow}>
            <Pressable onPress={clearRobotFocus} accessibilityRole="button" hitSlop={10}>
              <Text variant="caption" color="primaryText" fontWeight="600">{t('Show all Jobs')}</Text>
            </Pressable>
          </View>
        ) : null}

        {!hasActiveJob ? (
          <View style={styles.collapsedRow}>
            <View style={styles.collapsedInfo}>
              <View style={styles.collapsedTopLine}>
                <LivePulseDot
                  color={emptyStatusDotColor}
                  pulse={!jobsQuery.isError && onlineFleet.length > 0}
                  size={7}
                />
                <Text variant="headline" color={colors.textPrimary} numberOfLines={1} style={styles.collapsedJobCode}>
                  {emptyHeadline}
                </Text>
              </View>
              <Text
                variant="caption"
                color={jobsQuery.isError ? colors.dangerText : colors.textSecondary}
                numberOfLines={1}
                style={styles.collapsedTarget}
              >
                {emptySubtitle}
              </Text>
            </View>

            {jobsQuery.isError ? (
              <Button
                title="Retry"
                variant="primary"
                size="sm"
                onPress={() => {
                  triggerHaptic('tap');
                  void refetchJobs();
                }}
                style={styles.compactStartBtn}
              />
            ) : canCreateTransport ? (
              <Button
                title="Create Request"
                variant="primary"
                size="sm"
                icon={SharpPlus}
                iconPosition="left"
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('transport_create');
                }}
                style={styles.compactStartBtn}
              />
            ) : (
              <Button
                title="View Jobs"
                variant="secondary"
                size="sm"
                icon={CurvedArrowRight}
                iconPosition="right"
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('jobs');
                }}
                style={styles.compactStartBtn}
              />
            )}
          </View>
        ) : !isSheetExpanded ? (
          /* Collapsed Mode: crisp 2-line preview + primary CTA */
          <AnimatedReveal key="peek-collapsed" offsetY={-4} reducedMotion={reducedMotion}>
          <View style={styles.collapsedRow}>
            <View style={styles.collapsedInfo}>
              <View style={styles.collapsedTopLine}>
                <Pressable
                  onPress={toggleSheetExpand}
                  style={styles.collapsedCodePress}
                  accessibilityRole="button"
                  accessibilityLabel={`Job ${displayCode(activeJob.jobNo)}, ${activeStatusLabel}. Tap to view details.`}
                >
                  <LivePulseDot
                    color={collapsedStatusDotColor}
                    pulse={
                      activeJob.status === 'RUNNING' ||
                      activeJob.status === 'ASSIGNED' ||
                      activeJob.steps.some((step) => step.status === 'WAITING')
                    }
                    size={7}
                  />
                  <Text variant="headline" display="bold" color={colors.textPrimary} numberOfLines={1} style={styles.collapsedJobCode}>
                    {displayCode(activeJob.jobNo)}
                  </Text>
                </Pressable>
                {shownJobs.length > 1 ? (
                  <View style={styles.jobSwitcher}>
                    <Pressable
                      onPress={() => stepActiveJob(-1)}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel={t('Previous job')}
                      style={({ pressed }) => [styles.jobSwitcherBtn, pressed && styles.pressed]}
                    >
                      <ChevronLeft size={13} color={colors.textPrimary} />
                    </Pressable>
                    <Text mono color="textSecondary" style={styles.jobSwitcherCount}>
                      {`${activeJobIndex + 1}/${shownJobs.length}`}
                    </Text>
                    <Pressable
                      onPress={() => stepActiveJob(1)}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel={t('Next job')}
                      style={({ pressed }) => [styles.jobSwitcherBtn, pressed && styles.pressed]}
                    >
                      <ChevronRight size={13} color={colors.textPrimary} />
                    </Pressable>
                  </View>
                ) : null}
              </View>
              <Pressable
                onPress={toggleSheetExpand}
                accessibilityRole="button"
                accessibilityLabel={`Job ${displayCode(activeJob.jobNo)}, ${activeStatusLabel}. Tap to view details.`}
              >
                <Text variant="caption" color={colors.textSecondary} numberOfLines={1} style={styles.collapsedTarget}>
                  {collapsedStatusLabel}
                  {' · '}
                  {activeTargetLabel}
                  {activeJob.robot && activeJob.robot !== 'Unassigned' ? (
                    <>
                      {' · '}
                      <Text style={styles.collapsedRobotMono}>{activeJob.robot}</Text>
                    </>
                  ) : null}
                </Text>
              </Pressable>
            </View>

            <Button
              title={collapsedBtnTitle}
              variant="primary"
              size="sm"
              onPress={handleStartHandover}
              icon={CurvedArrowRight}
              iconPosition="right"
              style={styles.compactStartBtn}
            />
          </View>
          </AnimatedReveal>
        ) : (
          /* Expanded Mode: Full inspection (scrollable so small screens never clip above header) */
          <AnimatedReveal key="peek-expanded" offsetY={10} reducedMotion={reducedMotion}>
          <ScrollView
            style={styles.expandedScroll}
            contentContainerStyle={styles.expandedScrollContent}
            showsVerticalScrollIndicator={false}
            nestedScrollEnabled
          >
            {/* Top row: Status pill + Action controls */}
            <View style={styles.expandedTopBar}>
              <StatusPill
                status={activeJob.status}
                label={activeStatusLabel}
                size="sm"
                dot
                pulse={isWaitingHandover || activeJob.status === 'RUNNING'}
              />

              <View style={styles.expandedHeaderActions}>
                <Pressable
                  onPress={toggleFleetExpand}
                  accessibilityRole="button"
                  accessibilityLabel={isFleetExpanded ? 'Collapse fleet details' : 'Expand fleet details'}
                  style={({ pressed }) => [styles.fleetToggleBtn, pressed && styles.pressed]}
                >
                  <Text variant="caption" color={colors.textPrimary} style={styles.fleetToggleText}>
                    {isFleetExpanded ? 'Hide Fleet' : `Fleet (${fleetCountLabel})`}
                  </Text>
                  {isFleetExpanded ? (
                    <ChevronDown size={14} color={colors.textPrimary} />
                  ) : (
                    <ChevronUp size={14} color={colors.textPrimary} />
                  )}
                </Pressable>

                <Pressable
                  onPress={toggleSheetExpand}
                  accessibilityRole="button"
                  accessibilityLabel="Collapse card"
                  style={({ pressed }) => [styles.collapseBtn, pressed && styles.pressed]}
                >
                  <ChevronDown size={16} color={colors.foregroundStrong} />
                </Pressable>
              </View>
            </View>

            {/* Second row: Job ID + switcher when multiple active jobs exist */}
            <View style={styles.expandedJobCodeRow}>
              <Text variant="headline" display="bold" color={colors.textPrimary} numberOfLines={1} style={styles.jobCode}>
                {displayCode(activeJob.jobNo)}
              </Text>
              {shownJobs.length > 1 ? (
                <View style={styles.jobSwitcher}>
                  <Pressable
                    onPress={() => stepActiveJob(-1)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('Previous job')}
                    style={({ pressed }) => [styles.jobSwitcherBtn, pressed && styles.pressed]}
                  >
                    <ChevronLeft size={14} color={colors.textPrimary} />
                  </Pressable>
                  <Text mono color="textSecondary" style={styles.jobSwitcherCount}>
                    {`${activeJobIndex + 1}/${shownJobs.length}`}
                  </Text>
                  <Pressable
                    onPress={() => stepActiveJob(1)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('Next job')}
                    style={({ pressed }) => [styles.jobSwitcherBtn, pressed && styles.pressed]}
                  >
                    <ChevronRight size={14} color={colors.textPrimary} />
                  </Pressable>
                </View>
              ) : null}
            </View>

            {/* Task Details Inset Grouped Card */}
            <View style={styles.insetBox}>
              <View style={styles.detailRow}>
                <Text variant="caption" color={colors.textSecondary} style={styles.detailLabel}>Target</Text>
                <Text variant="bodyMedium" color={colors.textPrimary} style={[styles.detailValue, styles.targetValue]}>
                  {activeTargetLabel}
                </Text>
              </View>

              <View style={styles.insetDivider} />

              <View style={styles.cargoRow}>
                <Text variant="caption" color={colors.textSecondary} style={styles.detailLabel}>Cargo</Text>
                <ContainerRoutes key={activeJob.id} containers={activeJob.containers} />
              </View>

              <View style={styles.insetDivider} />

              <View style={styles.detailRow}>
                <Text variant="caption" color={colors.textSecondary} style={styles.detailLabel}>Assigned</Text>
                <Text variant="body" color={colors.textSecondary} numberOfLines={1} style={styles.detailValue}>
                  <Text style={styles.boldMono}>{activeJob.robot || 'Unassigned'}</Text> · {activePositionLabel}
                </Text>
              </View>

              {!isQueuedOrCreated || (activeJob.progressPercent ?? 0) > 0 ? (
                <View style={styles.meterRow}>
                  <ProgressMeter
                    value={activeJob.progressPercent ?? 0}
                    tone="warning"
                    style={styles.meter}
                    accessibilityLabel={`Job progress ${activeJob.progressPercent ?? 0} percent`}
                  />
                </View>
              ) : null}
            </View>

            {/* Primary Action Button */}
            <Button
              title={expandedBtnTitle}
              variant="primary"
              size="md"
              onPress={handleStartHandover}
              icon={CurvedArrowRight}
              iconPosition="right"
              style={styles.actionBtn}
            />

            {/* Optional Expanded Fleet Details */}
            {isFleetExpanded && (
              <AnimatedReveal key="peek-fleet" offsetY={8} reducedMotion={reducedMotion}>
              <View style={styles.expandedFleetSection}>
                {(operating.isPending || operating.error || !fleetStatusCurrent) ? (
                  <Text variant="caption" color={colors.textSecondary}>
                    {operating.isPending
                      ? 'Loading Fleet Context…'
                      : operating.error
                      ? 'Fleet context could not be refreshed.'
                      : `${robots.length} Registered · ${fleetUpdateMode === 'paused' ? 'Updates Paused' : 'Live Status Unavailable'}`}
                  </Text>
                ) : null}
                {!operating.isPending && !operating.error && !robots.length ? (
                  <Text variant="caption">No robots are registered on this map.</Text>
                ) : null}
                <View style={styles.fleetRow}>
                  {robots.map((r) => {
                    const isSelected = selectedRobotId === r.id;
                    return (
                      <Pressable
                        key={r.id}
                        onPress={() => {
                          triggerHaptic('tap');
                          handleSelectRobot(selectedRobotId === r.id ? '' : r.id);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected: isSelected }}
                        accessibilityLabel={`Select robot ${r.id}`}
                        style={({ pressed }) => [
                          styles.fleetItemCard,
                          isSelected && styles.fleetItemCardSelected,
                          pressed && styles.pressed,
                        ]}
                      >
                        <View style={styles.fleetCardTop}>
                          <Text variant="label" color={colors.textPrimary} style={styles.fleetRobotName} numberOfLines={1}>
                            {r.id}
                          </Text>
                          <View style={styles.batteryRow}>
                            <BatteryMedium
                              size={13}
                              color={r.battery != null && r.battery < 20 ? colors.dangerText : colors.successText}
                            />
                            <Text variant="caption" color={colors.textSecondary} style={styles.fleetSpeedText}>
                              {r.battery == null ? '--' : `${r.battery}%`}
                            </Text>
                          </View>
                        </View>
                        <View style={styles.fleetCardBottom}>
                          <View style={styles.statusDotRow}>
                            <View
                              style={[
                                styles.statusDot,
                                { backgroundColor: r.tone === 'danger' ? colors.dangerText : r.tone === 'warning' ? colors.warningText
                                  : r.tone === 'success' ? colors.successText : r.tone === 'info' ? colors.primaryText : colors.textMuted },
                              ]}
                            />
                            <Text variant="caption" color={colors.textSecondary} style={styles.statusLabel} numberOfLines={1}>
                              {r.statusLabel}
                            </Text>
                          </View>
                          <Text variant="caption" color={colors.textMuted} style={styles.fleetSpeedText} numberOfLines={1}>
                            {r.speed}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    navigate('fleet_recall');
                  }}
                  style={({ pressed }) => [
                    styles.fleetRecallLink,
                    pressed && styles.fleetRecallLinkPressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Fleet emergency stop"
                >
                  <ShieldAlert size={14} color={destructiveColor} />
                  <Text color={destructiveColor} style={styles.fleetRecallLinkText}>
                    Emergency Stop
                  </Text>
                </Pressable>
              </View>
              </AnimatedReveal>
            )}
          </ScrollView>
          </AnimatedReveal>
        )}
      </Animated.View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.background,
    position: 'relative',
  },
  mapCanvas: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  peekSheetContainer: {
    position: 'absolute',
    left: 14,
    right: 14,
    backgroundColor:
      Platform.OS === 'web'
        ? isDark
          ? 'rgba(21, 23, 28, 0.92)'
          : 'rgba(255, 255, 255, 0.92)'
        : colors.surface,
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.08)',
    paddingHorizontal: 16,
    paddingTop: 7,
    paddingBottom: 12,
    gap: 8,
    zIndex: 70,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: isDark ? 0.42 : 0.12,
    shadowRadius: 24,
    elevation: 10,
  },
  cardHeaderHandle: {
    alignItems: 'center',
    paddingVertical: 4,
  },
  dragPill: {
    width: 34,
    height: 3.5,
    borderRadius: 2,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(18, 19, 23, 0.16)',
  },
  peekSheetCompact: {
    paddingTop: 12,
    paddingBottom: 12,
  },
  expandedScroll: {
    maxHeight: 380,
  },
  expandedScrollContent: {
    gap: 8,
  },
  collapsedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  collapsedInfo: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  collapsedTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
  },
  collapsedCodePress: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 1,
    minWidth: 0,
  },
  jobSwitcher: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(18, 19, 23, 0.10)',
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(18, 19, 23, 0.04)',
    paddingHorizontal: 2,
    height: 24,
    flexShrink: 0,
  },
  jobSwitcherBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  jobSwitcherCount: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    paddingHorizontal: 3,
  },
  expandedJobCodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  collapsedStatusDot: {
    width: 6.5,
    height: 6.5,
    borderRadius: 3.25,
    flexShrink: 0,
  },
  collapsedJobCode: {
    fontSize: 15,
    lineHeight: 19,
    letterSpacing: -0.35,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  collapsedTarget: {
    fontSize: 12,
    lineHeight: 16,
  },
  collapsedRobotMono: {
    fontSize: 12,
    lineHeight: 16,
    fontFamily: typography.fontMono,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  compactStartBtn: {
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexShrink: 0,
  },
  expandedHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  collapseBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(18, 19, 23, 0.05)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(18, 19, 23, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  expandedTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  jobCode: {
    fontSize: 17,
    lineHeight: 22,
    letterSpacing: -0.35,
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
    minWidth: 0,
  },
  fleetToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 36,
    paddingHorizontal: 10,
    borderRadius: 18,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(18, 19, 23, 0.05)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(18, 19, 23, 0.08)',
  },
  fleetToggleText: {
    fontWeight: '600',
  },
  focusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10,
  },
  insetBox: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(18, 19, 23, 0.035)',
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.07)',
    overflow: 'hidden',
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9.5,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 12,
    backgroundColor: colors.rowSeparator,
  },
  detailLabel: {
    width: 62,
    paddingTop: 1,
    flexShrink: 0,
  },
  detailValue: {
    flex: 1,
    textAlign: 'right',
  },
  cargoRow: {
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9.5,
  },
  targetValue: {
    fontWeight: '700',
  },
  boldMono: {
    fontWeight: '700',
    color: colors.textPrimary,
    fontFamily: typography.fontMono,
  },
  meterRow: {
    paddingHorizontal: 12,
    paddingBottom: 10,
    paddingTop: 2,
  },
  meter: {
    marginTop: 2,
  },
  actionBtn: {
    minHeight: 46,
  },
  expandedFleetSection: {
    marginTop: 4,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
    gap: 8,
  },
  fleetRecallLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderCurve: 'continuous',
    backgroundColor: 'transparent',
  },
  fleetRecallLinkPressed: {
    backgroundColor: isDark ? 'rgba(255, 69, 58, 0.14)' : 'rgba(220, 38, 38, 0.08)',
  },
  fleetRecallLinkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  fleetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  fleetItemCard: {
    flexGrow: 1,
    flexBasis: '45%',
    minWidth: 0,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(18, 19, 23, 0.035)',
    borderRadius: 11,
    borderCurve: 'continuous',
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
    minHeight: 56,
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.07)',
  },
  fleetItemCardSelected: {
    borderWidth: 1,
    borderColor: colors.textPrimary,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.09)' : colors.surface,
  },
  fleetCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  fleetCardBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  fleetRobotName: {
    flexShrink: 1,
    fontWeight: '700',
    fontFamily: typography.fontMono,
    fontVariant: ['tabular-nums'],
    fontSize: 13,
  },
  statusDotRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusLabel: {
    fontSize: 11.5,
    flexShrink: 1,
    fontWeight: '600',
  },
  fleetSpeedText: {
    fontSize: 11,
    fontFamily: typography.fontMono,
    fontVariant: ['tabular-nums'],
  },
  batteryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  pressed: {
    opacity: 0.7,
  },
});
