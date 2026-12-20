import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  CircleAlert,
  Clock,
  Layers,
  Truck,
  XCircle,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import {
  getTransportRequest,
  getUserErrorMessage,
  getWorkflow,
  isActionAllowed,
  listJobSummaries,
  listRobots,
  queueTransportRequest,
  rejectTransportRequest,
} from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { toast } from '../../shared/context/ToastContext';
import { localizeServerMessage, t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import { LivePulseDot, SPRING_POP, useReducedMotionPreference } from '../../shared/motion';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { useRealtimeEvents } from '../../shared/realtime';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import {
  Button,
  CurvedChevronRight,
  EmptyState,
  ProgressMeter,
  ReasonSheet,
  ScreenHeader,
  StatusPill,
  Text,
} from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from '../auth/authContext';
import { CASE_STATUS } from '../inspection/inspectionData';
import { formatJobDuration, formatJobFailureReason, formatPlaceDisplayName, humanizeProblemCode } from '../jobs/jobData';
import { recoveryPhaseLabel } from '../safety/payloadRecoveryData';
import { CancelImpactSheet } from './CancelImpactSheet';
import { CancellationCard } from './CancellationCard';
import { formatWorkflowDisplayName, requestStatusLabel } from './dispatchData';
import { startQueuedJobs } from './startQueuedJobs';
import { invalidateTransportState } from './transportCache';
import {
  detailWarehouseSyncEntries,
  hasPendingWarehouseSync,
  summarizeWarehouseSync,
  transportDate,
  transportRequestProgress,
  warehouseSyncLabel,
  warehouseSyncTone,
} from './transportRequestData';

function MissionBadge({
  status,
  label,
  colors,
}: {
  status: string;
  label: string;
  colors: ThemeColors;
}) {
  const reducedMotion = useReducedMotionPreference();
  const isCompleted = status === 'COMPLETED';
  const scale = useSharedValue(isCompleted && !reducedMotion ? 0.86 : 1);

  useEffect(() => {
    if (!isCompleted || reducedMotion) {
      scale.value = 1;
      return;
    }
    scale.value = 0.86;
    scale.value = withSpring(1, SPRING_POP);
  }, [isCompleted, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  const tone =
    status === 'COMPLETED'
      ? { bg: colors.successBg, border: colors.successBorder, fg: colors.successText, dot: colors.success, Icon: CheckCircle2 }
      : status === 'PARTIALLY_COMPLETED' || status === 'CANCELLING'
        ? { bg: colors.warningBg, border: colors.warningBorder, fg: colors.warningText, dot: colors.warning, Icon: CircleAlert }
        : status === 'CANCELLED' || status === 'FAILED' || status === 'REJECTED'
          ? { bg: colors.dangerBg, border: colors.dangerBorder, fg: colors.dangerText, dot: colors.danger, Icon: XCircle }
          : status === 'IN_PROGRESS'
            ? { bg: colors.primaryLight, border: colors.primaryBorder, fg: colors.primaryText, dot: colors.primary, Icon: Truck }
            : { bg: colors.surfaceSubtle, border: colors.border, fg: colors.textSecondary, dot: colors.textMuted, Icon: Clock };

  const IconCmp = tone.Icon;

  return (
    <Animated.View
      style={[
        missionBadgeStyles.pill,
        { backgroundColor: tone.bg, borderColor: tone.border },
        animStyle,
      ]}
    >
      {status === 'IN_PROGRESS' ? (
        <LivePulseDot color={tone.dot} pulse size={6} />
      ) : (
        <IconCmp size={13} color={tone.fg} strokeWidth={2.3} />
      )}
      <Text variant="caption" style={[missionBadgeStyles.label, { color: tone.fg }]}>
        {label}
      </Text>
    </Animated.View>
  );
}

const missionBadgeStyles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4.5,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexShrink: 0,
  },
  label: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
});

export function TransportRequestDetailScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { language } = useLanguage();
  const { params, navigate, replace, goBack } = useNavigation();
  const requestId = typeof params?.requestId === 'string' ? params.requestId : '';
  const insets = useSafeAreaInsets();
  const { lastJobUpdate, lastTransportStatus, isConnected } = useRealtimeEvents();
  const places = usePlaceDirectory();
  const queryClient = useQueryClient();
  const requestKey = ['transport-request', requestId];
  const jobsKey = ['transport-request-jobs', requestId];

  const request = useQuery({
    queryKey: requestKey,
    queryFn: () => getTransportRequest(requestId),
    enabled: !!requestId,
    refetchInterval: (q) => {
      const current = q.state.data;
      if (!current) return 5_000;
      if (hasPendingWarehouseSync(current.details ?? [])) return 3_000;
      if (['COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(current.status)) return false;
      return 5_000;
    },
  });
  const isTerminalRequest = Boolean(
    request.data &&
      ['COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(request.data.status) &&
      !hasPendingWarehouseSync(request.data.details ?? []),
  );
  const jobs = useQuery({
    queryKey: jobsKey,
    queryFn: () => listJobSummaries({ transportRequestId: requestId, take: 200 }),
    enabled: !!request.data,
    refetchInterval: isTerminalRequest ? false : 5_000,
  });
  const workflow = useQuery({
    queryKey: ['workflow', request.data?.workflowId],
    queryFn: () => getWorkflow(request.data!.workflowId),
    enabled: !!request.data?.workflowId,
  });
  const fleet = useQuery({
    queryKey: ['request-fleet', request.data?.warehouseId],
    queryFn: () => listRobots({ warehouseId: request.data!.warehouseId }),
    enabled: !!request.data && !!jobs.data?.items.some((job) => job.assignedRobotId),
  });

  const knownJobIds = useMemo(
    () => new Set((jobs.data?.items ?? []).map((job) => job.id)),
    [jobs.data?.items],
  );
  const knownJobIdsRef = useRef(knownJobIds);
  knownJobIdsRef.current = knownJobIds;
  const hasJobsDataRef = useRef(Boolean(jobs.data));
  hasJobsDataRef.current = Boolean(jobs.data);
  const lastProcessedUpdateRef = useRef(lastJobUpdate);
  const lastProcessedTransportRef = useRef(lastTransportStatus);
  const robotById = useMemo(
    () => new Map((fleet.data?.items ?? []).map((robot) => [robot.id, robot])),
    [fleet.data?.items],
  );

  useEffect(() => {
    lastProcessedUpdateRef.current = lastJobUpdate;
    lastProcessedTransportRef.current = lastTransportStatus;
  }, [requestId]);

  useEffect(() => {
    if (!lastJobUpdate || !requestId || lastJobUpdate === lastProcessedUpdateRef.current) return;
    lastProcessedUpdateRef.current = lastJobUpdate;
    if (hasJobsDataRef.current && knownJobIdsRef.current.size > 0 && !knownJobIdsRef.current.has(lastJobUpdate.jobId)) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ['transport-request', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-jobs', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-cancellation', requestId] });
  }, [lastJobUpdate, requestId, queryClient]);

  // RTM-02: this request moved (detail delivered, cancelled, rejected …): refetch it from the API.
  useEffect(() => {
    if (
      !lastTransportStatus ||
      lastTransportStatus === lastProcessedTransportRef.current ||
      lastTransportStatus.transportRequestId !== requestId
    ) {
      return;
    }
    lastProcessedTransportRef.current = lastTransportStatus;
    void queryClient.invalidateQueries({ queryKey: ['transport-request', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-jobs', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-cancellation', requestId] });
  }, [lastTransportStatus, requestId, queryClient]);

  const data = request.data;
  const syncSummary = useMemo(() => summarizeWarehouseSync(data?.details ?? []), [data?.details]);
  const hasAnySyncEntries = useMemo(
    () => (data?.details ?? []).some((detail) => detailWarehouseSyncEntries(detail).length > 0),
    [data?.details],
  );
  const wasSyncPending = useRef(false);
  const previousConnected = useRef(isConnected);

  useEffect(() => {
    wasSyncPending.current = false;
  }, [requestId]);

  useEffect(() => {
    if (wasSyncPending.current && !syncSummary.needsRefresh) {
      void queryClient.invalidateQueries({ queryKey: ['inventory-stock'] });
      void queryClient.invalidateQueries({ queryKey: ['inventory-containers'] });
      void queryClient.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
    }
    wasSyncPending.current = syncSummary.needsRefresh;
  }, [syncSummary.needsRefresh, queryClient]);

  useEffect(() => {
    if (!requestId || !syncSummary.needsRefresh) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void request.refetch();
    });
    return () => subscription.remove();
  }, [requestId, syncSummary.needsRefresh, request.refetch]);

  useEffect(() => {
    const justReconnected = !previousConnected.current && isConnected;
    previousConnected.current = isConnected;
    if (justReconnected && requestId && syncSummary.needsRefresh) {
      void request.refetch();
    }
  }, [isConnected, requestId, syncSummary.needsRefresh, request.refetch]);

  const refresh = () => {
    void request.refetch();
    void jobs.refetch();
    void queryClient.invalidateQueries({ queryKey: ['transport-request-cancellation', requestId] });
  };
  const { session } = useAuth();
  const [sheet, setSheet] = useState<'cancel' | 'reject' | null>(null);
  const [busy, setBusy] = useState<'queue' | 'start' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const canStartJobs = sessionIs(session, ROLES.adminOrStaff);

  useEffect(() => {
    setSheet(null);
    setActionError(null);
  }, [requestId]);

  // Start puts the first planned trip in the robot queue; QUEUED trips already wait for a robot.
  const unstarted = (jobs.data?.items || []).filter((job) => job.status === 'CREATED');
  const hasActiveJob = (jobs.data?.items || []).some((job) =>
    ['QUEUED', 'RUNNING', 'PAUSED'].includes(job.status),
  );
  const afterAction = () => {
    invalidateTransportState(queryClient, requestId);
  };

  const queue = async () => {
    if (busy || !data) return;
    setBusy('queue');
    setActionError(null);
    try {
      await queueTransportRequest(data.id);
      toast.success(t('{code} queued.', { code: data.requestCode }));
      afterAction();
    } catch (failure) {
      setActionError(getUserErrorMessage(failure, 'The request could not be queued.'));
    } finally {
      setBusy(null);
    }
  };

  const startOnRobot = async () => {
    if (busy || !unstarted.length) return;
    setBusy('start');
    setActionError(null);
    try {
      const results = await startQueuedJobs(
        unstarted.map((job) => ({ jobId: job.id, jobNo: job.jobNo })),
      );
      const failed = results.filter((item) => item.error);
      results
        .filter((item) => !item.error)
        .forEach((item) =>
          toast.success(
            item.robot
              ? t('{job} started on {robot}.', { job: item.jobNo, robot: item.robot })
              : t('{job} is waiting for a free robot.', { job: item.jobNo }),
          ),
        );
      if (failed.length) {
        setActionError(failed.map((item) => `${item.jobNo}: ${item.error}`).join(' · '));
      }
      afterAction();
    } finally {
      setBusy(null);
    }
  };

  const progress = transportRequestProgress(data?.details || []);
  const workflowTitle = workflow.data
    ? formatWorkflowDisplayName(workflow.data.name, workflow.data.code)
    : undefined;

  const sortedDetails = useMemo(
    () => [...(data?.details ?? [])].sort((a, b) => a.sequenceNo - b.sequenceNo),
    [data?.details],
  );

  const metaRows = useMemo(() => {
    if (!data) return [];
    const rows: { key: string; label: string; value: string; tone?: 'success' | 'default'; tabular?: boolean }[] = [];
    if (data.requestedByName) {
      rows.push({ key: 'requester', label: 'Requested by', value: data.requestedByName });
    }
    const submittedText = transportDate(data.submittedAt);
    rows.push({ key: 'submitted', label: 'Submitted', value: submittedText, tabular: true });
    if (data.queuedAt) {
      const queuedText = transportDate(data.queuedAt);
      if (queuedText !== submittedText) {
        rows.push({ key: 'queued', label: 'Queued', value: queuedText, tabular: true });
      }
    }
    if (data.rejectedAt) {
      rows.push({ key: 'rejected', label: 'Rejected', value: transportDate(data.rejectedAt), tabular: true });
    }
    if (data.completedAt && (!data.rejectedAt || data.completedAt !== data.rejectedAt)) {
      const closedLabel =
        data.status === 'CANCELLED'
          ? 'Cancelled'
          : data.status === 'FAILED'
            ? 'Failed'
            : data.status === 'REJECTED'
              ? 'Rejected'
              : 'Completed';
      rows.push({ key: 'completed', label: closedLabel, value: transportDate(data.completedAt), tabular: true });
    }
    if (hasAnySyncEntries && syncSummary.retrying === 0 && syncSummary.pending === 0) {
      rows.push({ key: 'sync', label: 'Stock sync', value: t('Synced'), tone: 'success' });
    }
    if (data.cancelReason && !['CANCELLING', 'CANCELLED', 'PARTIALLY_COMPLETED'].includes(data.status)) {
      rows.push({ key: 'cancelReason', label: 'Cancel reason', value: t(data.cancelReason) });
    }
    if (data.note) {
      rows.push({ key: 'note', label: 'Note', value: data.note });
    }
    if (data.workflowInputs && typeof data.workflowInputs === 'object') {
      Object.entries(data.workflowInputs).forEach(([key, rawValue]) => {
        if (rawValue === null || rawValue === undefined || rawValue === '') return;
        const formattedValue =
          typeof rawValue === 'boolean'
            ? t(rawValue ? 'Yes' : 'No')
            : typeof rawValue === 'object'
              ? JSON.stringify(rawValue)
              : String(rawValue);
        const spacedKey = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
        rows.push({
          key: `input:${key}`,
          label: humanizeProblemCode(spacedKey),
          value: formattedValue,
        });
      });
    }
    return rows;
  }, [data, hasAnySyncEntries, syncSummary.retrying, syncSummary.pending]);

  const canQueue = Boolean(data && isActionAllowed(data, 'QUEUE'));
  const canDispatch = Boolean(
    data && data.status === 'QUEUED' && canStartJobs && unstarted.length > 0 && !hasActiveJob,
  );
  const canCancel = Boolean(data && isActionAllowed(data, 'CANCEL'));
  const canReject = Boolean(data && isActionAllowed(data, 'REJECT'));

  const meterTone =
    progress.total > 0 && progress.completed === progress.total
      ? 'success'
      : data?.status === 'FAILED'
        ? 'danger'
        : data?.status === 'IN_PROGRESS'
          ? 'info'
          : 'neutral';

  const isTerminalDisplay = Boolean(
    data && ['COMPLETED', 'PARTIALLY_COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'].includes(data.status),
  );

  const slipAccentColor =
    data?.status === 'COMPLETED'
      ? colors.success
      : data?.status === 'PARTIALLY_COMPLETED' || data?.status === 'CANCELLING'
        ? colors.warning
        : data?.status === 'CANCELLED' || data?.status === 'FAILED' || data?.status === 'REJECTED'
          ? colors.danger
          : data?.status === 'IN_PROGRESS'
            ? colors.primary
            : colors.borderStrong;

  const durationDisplay = data
    ? formatJobDuration(data.submittedAt, data.completedAt ?? data.rejectedAt ?? undefined, language)
    : null;

  const distinctRobots = useMemo(() => {
    const set = new Set<string>();
    for (const job of jobs.data?.items ?? []) {
      const code = job.robotCode || (job.assignedRobotId ? robotById.get(job.assignedRobotId)?.code : undefined);
      if (code) set.add(code);
    }
    return [...set];
  }, [jobs.data?.items, robotById]);

  const routeCorridor = useMemo(() => {
    if (!sortedDetails.length) return null;
    const origins: string[] = [];
    const destinations: string[] = [];
    for (const detail of sortedDetails) {
      const src = formatPlaceDisplayName(
        places,
        detail.sourceEndpointCode || detail.sourceEndpointName || detail.sourceEndpointId,
        t('Pick-up'),
      );
      const dst = formatPlaceDisplayName(
        places,
        detail.destinationEndpointCode || detail.destinationEndpointName || detail.destinationEndpointId,
        t('Drop-off'),
      );
      if (src && !origins.includes(src)) origins.push(src);
      if (dst && !destinations.includes(dst)) destinations.push(dst);
    }
    if (!origins.length && !destinations.length) return null;
    return {
      origin: origins[0] || t('Pick-up'),
      extraOrigins: Math.max(0, origins.length - 1),
      destination: destinations[0] || t('Drop-off'),
      extraDestinations: Math.max(0, destinations.length - 1),
    };
  }, [sortedDetails, places]);

  const robotChipText =
    distinctRobots.length === 1
      ? distinctRobots[0]
      : distinctRobots.length > 1
        ? t('{count} robots', { count: distinctRobots.length })
        : null;

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={workflowTitle || 'Transport Request'}
        subtitle={data?.requestCode || undefined}
        canGoBack
        onBack={goBack}
        rightAction={
          data ? (
            <StatusPill
              status={data.status}
              label={requestStatusLabel(data.status)}
              size="sm"
            />
          ) : undefined
        }
      />

      {!requestId || !data ? (
        <View style={styles.stateWrap}>
          {requestId && request.isPending ? (
            <ActivityIndicator color={colors.textSecondary} />
          ) : null}
          <EmptyState
            compact
            title={!requestId ? 'No Request Selected' : request.isPending ? 'Loading Request…' : 'Request Unavailable'}
            message={request.error?.message}
            actionTitle={
              requestId && request.isPending
                ? undefined
                : requestId && request.isError
                  ? 'Retry'
                  : 'Back To Transport History'
            }
            actionVariant={requestId && request.isError ? 'primary' : 'secondary'}
            onAction={
              requestId && request.isPending
                ? undefined
                : requestId && request.isError
                  ? () => {
                      void request.refetch();
                    }
                  : () => replace('transport_history')
            }
          />
        </View>
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 24) }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={request.isRefetching || jobs.isRefetching}
              onRefresh={() => {
                triggerHaptic('tap');
                refresh();
              }}
              tintColor={colors.textPrimary}
              colors={[colors.textPrimary]}
            />
          }
        >
          {request.isError ? (
            <View style={styles.dangerCallout}>
              <Text variant="caption" color="dangerText" style={styles.flexOne}>
                Could not refresh request. Showing cached data.
              </Text>
              <Pressable
                onPress={refresh}
                style={({ pressed }) => [styles.inlineChipBtn, pressed && styles.pressed]}
                accessibilityRole="button"
              >
                <Text variant="caption" fontWeight="600" color="textPrimary">
                  Retry
                </Text>
              </Pressable>
            </View>
          ) : null}

          {data.payloadRecovery ? (
            <View style={styles.dangerCallout}>
              <AlertTriangle size={16} color={colors.dangerText} strokeWidth={2} style={styles.calloutIcon} />
              <View style={styles.flexOne}>
                <Text variant="caption" fontWeight="700" color="dangerText">
                  {t('Payload Recovery Required · {job}', { job: data.payloadRecovery.jobNo })}
                </Text>
                {data.payloadRecovery.phase ? (
                  <Text variant="caption" color="dangerText">
                    {t(recoveryPhaseLabel(data.payloadRecovery.phase) ?? data.payloadRecovery.phase)}
                  </Text>
                ) : null}
              </View>
              <Pressable
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('payload_recovery', { jobId: data.payloadRecovery!.jobId });
                }}
                style={({ pressed }) => [styles.inlineChipBtn, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={t('Open Recovery')}
              >
                <Text variant="caption" fontWeight="600" color="textPrimary">
                  Open Recovery
                </Text>
              </Pressable>
            </View>
          ) : null}

          <CancellationCard
            requestId={data.id}
            requestStatus={data.status}
            warehouseId={data.warehouseId}
            hasCancelledDetails={data.details.some(
              (detail) => detail.status === 'CANCELLED' || detail.status === 'CANCEL_PENDING_RECOVERY',
            )}
            paused={sheet === 'cancel'}
            onChanged={afterAction}
          />

          {/* Block 1: AMR Fleet Mission Telemetry Report */}
          <View style={styles.groupedSurface}>
            <View style={[styles.missionAccentBar, { backgroundColor: slipAccentColor }]} />

            <View style={styles.heroBody}>
              {/* Top Mission Bar: Status Pill + Workflow Tag */}
              <View style={styles.missionTopRow}>
                <MissionBadge
                  status={data.status}
                  label={
                    data.status === 'COMPLETED'
                      ? 'Mission Complete'
                      : requestStatusLabel(data.status)
                  }
                  colors={colors}
                />
                {workflowTitle ? (
                  <View style={styles.workflowPill}>
                    <Text variant="caption" fontWeight="600" color="textSecondary" numberOfLines={1}>
                      {workflowTitle}
                    </Text>
                  </View>
                ) : null}
              </View>

              {/* Mission Request Code + Completion Percentage */}
              <View style={styles.missionCodeRow}>
                <Text
                  display="bold"
                  selectable
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.82}
                  style={[styles.missionCodeDisplay, styles.tabularNums]}
                >
                  {data.requestCode}
                </Text>
                <View
                  style={[
                    styles.percentPill,
                    data.status === 'COMPLETED' && styles.percentPillSuccess,
                  ]}
                >
                  <Text
                    mono
                    color={data.status === 'COMPLETED' ? 'successText' : 'textSecondary'}
                    style={[styles.percentPillText, styles.tabularNums]}
                  >
                    {progress.percent}%
                  </Text>
                </View>
              </View>

              {/* Signature Centerpiece: Visual Route Corridor (FROM ── 🤖 2/2 ──▶ TO) */}
              {routeCorridor ? (
                <View style={styles.corridorWell}>
                  <View style={styles.corridorStop}>
                    <Text variant="caption" color="textMuted" style={styles.corridorMicroLabel}>
                      From
                    </Text>
                    <Text variant="bodyMedium" display="bold" numberOfLines={2} style={styles.corridorPlace}>
                      {routeCorridor.origin}
                    </Text>
                    {routeCorridor.extraOrigins > 0 ? (
                      <Text variant="caption" color="textMuted" style={styles.tabularNums}>
                        {t('+{count} more', { count: routeCorridor.extraOrigins })}
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.corridorCenter}>
                    <View
                      style={[
                        styles.corridorLine,
                        {
                          backgroundColor:
                            data.status === 'COMPLETED'
                              ? colors.success
                              : data.status === 'IN_PROGRESS'
                                ? colors.primary
                                : colors.borderStrong,
                        },
                      ]}
                    />
                    <View
                      style={[
                        styles.corridorEmblem,
                        data.status === 'COMPLETED'
                          ? { backgroundColor: colors.successBg, borderColor: colors.successBorder }
                          : data.status === 'IN_PROGRESS'
                            ? { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }
                            : { backgroundColor: colors.surface, borderColor: colors.borderStrong },
                      ]}
                    >
                      {data.status === 'IN_PROGRESS' ? (
                        <LivePulseDot color={colors.primary} pulse size={5.5} />
                      ) : null}
                      <Bot
                        size={12.5}
                        color={
                          data.status === 'COMPLETED'
                            ? colors.successText
                            : data.status === 'IN_PROGRESS'
                              ? colors.primaryText
                              : colors.textSecondary
                        }
                        strokeWidth={2.2}
                      />
                      <Text
                        mono
                        color={
                          data.status === 'COMPLETED'
                            ? 'successText'
                            : data.status === 'IN_PROGRESS'
                              ? 'primaryText'
                              : 'textPrimary'
                        }
                        style={[styles.corridorEmblemText, styles.tabularNums]}
                      >
                        {`${progress.completed}/${progress.total}`}
                      </Text>
                    </View>
                    <ArrowRight
                      size={13}
                      color={
                        data.status === 'COMPLETED'
                          ? colors.success
                          : data.status === 'IN_PROGRESS'
                            ? colors.primary
                            : colors.textMuted
                      }
                      style={styles.corridorHead}
                    />
                  </View>

                  <View style={[styles.corridorStop, styles.corridorStopRight]}>
                    <Text variant="caption" color="textMuted" style={styles.corridorMicroLabel}>
                      To
                    </Text>
                    <Text
                      variant="bodyMedium"
                      display="bold"
                      numberOfLines={2}
                      textAlign="right"
                      style={styles.corridorPlace}
                    >
                      {routeCorridor.destination}
                    </Text>
                    {routeCorridor.extraDestinations > 0 ? (
                      <Text variant="caption" color="textMuted" style={styles.tabularNums}>
                        {t('+{count} more', { count: routeCorridor.extraDestinations })}
                      </Text>
                    ) : null}
                  </View>
                </View>
              ) : null}

              {/* Hardware Telemetry Chip Strip */}
              {(robotChipText || durationDisplay || jobs.data || (hasAnySyncEntries && syncSummary.retrying === 0 && syncSummary.pending === 0)) ? (
                <View style={styles.telemetryChipRow}>
                  {robotChipText ? (
                    <View style={styles.telemetryChip}>
                      <Bot size={13} color={colors.textSecondary} strokeWidth={2} />
                      <Text
                        variant={distinctRobots.length === 1 ? 'code' : 'caption'}
                        fontWeight="700"
                        color="textPrimary"
                        style={styles.tabularNums}
                      >
                        {robotChipText}
                      </Text>
                    </View>
                  ) : null}
                  {isTerminalDisplay && durationDisplay ? (
                    <View style={styles.telemetryChip}>
                      <Clock size={12.5} color={colors.textSecondary} strokeWidth={2} />
                      <Text variant="caption" fontWeight="600" color="textPrimary" style={styles.tabularNums}>
                        {durationDisplay}
                      </Text>
                    </View>
                  ) : null}
                  {jobs.data ? (
                    <View style={styles.telemetryChip}>
                      <Layers size={12.5} color={colors.textSecondary} strokeWidth={2} />
                      <Text variant="caption" fontWeight="600" color="textPrimary" style={styles.tabularNums}>
                        {jobs.data.total === 1
                          ? t('1 trip')
                          : t('{count} trips', { count: jobs.data.total })}
                      </Text>
                    </View>
                  ) : null}
                  {hasAnySyncEntries && syncSummary.retrying === 0 && syncSummary.pending === 0 ? (
                    <View style={[styles.telemetryChip, styles.telemetryChipSuccess]}>
                      <CheckCircle2 size={12.5} color={colors.successText} strokeWidth={2.3} />
                      <Text variant="caption" fontWeight="600" color="successText">
                        Stock synced
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {!isTerminalDisplay && progress.total > 0 ? (
                <ProgressMeter
                  value={progress.percent}
                  tone={meterTone}
                  height={5}
                  accessibilityLabel="Transport request movement completion"
                />
              ) : null}

              {canQueue ? (
                <Button
                  title="Queue Request"
                  onPress={queue}
                  loading={busy === 'queue'}
                  disabled={!!busy}
                  fullWidth
                />
              ) : null}

              {canDispatch ? (
                <Button
                  title="Start"
                  onPress={startOnRobot}
                  loading={busy === 'start'}
                  disabled={!!busy}
                  fullWidth
                />
              ) : null}

              {actionError ? (
                <View style={styles.dangerCallout}>
                  <Text variant="caption" color="dangerText" style={styles.flexOne}>
                    {actionError}
                  </Text>
                </View>
              ) : null}

              {data.rejectReason ? (
                <View style={styles.dangerCallout}>
                  <AlertTriangle size={15} color={colors.dangerText} strokeWidth={2} style={styles.calloutIcon} />
                  <View style={styles.flexOne}>
                    <Text variant="caption" fontWeight="700" color="dangerText">
                      Rejected
                    </Text>
                    <Text variant="caption" color="dangerText">
                      {localizeServerMessage(null, data.rejectReason)}
                    </Text>
                  </View>
                </View>
              ) : null}

              {data.failureCode || data.failureMessage ? (() => {
                const failureText = formatJobFailureReason(data.failureCode, data.failureMessage);
                return failureText ? (
                  <View style={styles.dangerCallout}>
                    <AlertTriangle size={15} color={colors.dangerText} strokeWidth={2} style={styles.calloutIcon} />
                    <Text variant="caption" color="dangerText" style={styles.flexOne}>
                      {t(failureText)}
                    </Text>
                  </View>
                ) : null;
              })() : null}

              {syncSummary.retrying > 0 ? (
                <View style={styles.dangerCallout}>
                  <View style={styles.flexOne}>
                    <Text variant="caption" fontWeight="700" color="dangerText">
                      Stock Sync Retrying
                    </Text>
                    <Text variant="caption" color="dangerText">
                      Stock update retrying — inventory will sync automatically.
                    </Text>
                  </View>
                  <Pressable
                    onPress={refresh}
                    disabled={request.isRefetching}
                    style={({ pressed }) => [styles.inlineChipBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                  >
                    <Text variant="caption" fontWeight="600" color="textPrimary">
                      Refresh
                    </Text>
                  </Pressable>
                </View>
              ) : syncSummary.pending > 0 ? (
                <View style={styles.warnCallout}>
                  <View style={styles.flexOne}>
                    <Text variant="caption" fontWeight="700" color="warningText">
                      Stock Sync Pending
                    </Text>
                    <Text variant="caption" color="warningText">
                      Stock update pending — inventory is syncing.
                    </Text>
                  </View>
                  <Pressable
                    onPress={refresh}
                    disabled={request.isRefetching}
                    style={({ pressed }) => [styles.inlineChipBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                  >
                    <Text variant="caption" fontWeight="600" color="textPrimary">
                      Refresh
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>

            {metaRows.length > 0 ? (
              <>
                <View style={styles.fullDivider} />
                <View style={styles.metaList}>
                  {metaRows.map((row, index) => (
                    <React.Fragment key={row.key}>
                      {index > 0 ? <View style={styles.insetDivider} /> : null}
                      <View style={styles.metaRow}>
                        <Text variant="caption" color="textSecondary" style={styles.metaLabel}>
                          {row.label}
                        </Text>
                        <Text
                          variant="caption"
                          fontWeight={row.tone === 'success' ? '600' : '500'}
                          color={row.tone === 'success' ? 'successText' : 'textPrimary'}
                          style={[styles.metaValue, row.tabular && styles.tabularNums]}
                        >
                          {row.value}
                        </Text>
                      </View>
                    </React.Fragment>
                  ))}
                </View>
              </>
            ) : null}
          </View>

          {/* Block 2: Movements (Flat Inset-Grouped List, Humanized Routes) */}
          <View style={styles.sectionBlock}>
            <View style={styles.sectionHeaderRow}>
              <Text variant="label" color="textMuted" style={styles.sectionEyebrow}>
                Movements
              </Text>
              <View style={styles.sectionCountPill}>
                <Text mono color="textSecondary" style={[styles.sectionCountText, styles.tabularNums]}>
                  {sortedDetails.length}
                </Text>
              </View>
            </View>

            {!sortedDetails.length ? (
              <View style={styles.groupedSurface}>
                <View style={styles.emptyRow}>
                  <Text variant="caption" color="textSecondary">
                    No movements in this request.
                  </Text>
                </View>
              </View>
            ) : (
              <View style={styles.groupedSurface}>
                {sortedDetails.map((detail, index) => {
                  const sourceName = formatPlaceDisplayName(
                    places,
                    detail.sourceEndpointCode || detail.sourceEndpointName || detail.sourceEndpointId,
                    t('Pick-up'),
                  );
                  const destName = formatPlaceDisplayName(
                    places,
                    detail.destinationEndpointCode || detail.destinationEndpointName || detail.destinationEndpointId,
                    t('Drop-off'),
                  );
                  const sourceFull = sourceName;
                  const destFull = destName;
                  const pendingSyncEntries = detailWarehouseSyncEntries(detail).filter(
                    ({ posting }) => posting.status !== 'POSTED',
                  );

                  return (
                    <React.Fragment key={detail.id}>
                      {index > 0 ? <View style={styles.manifestDivider} /> : null}
                      <View style={styles.movementRow}>
                        <View style={styles.rowTop}>
                          <Text mono color="textMuted" style={[styles.seqIndex, styles.tabularNums]}>
                            {String(index + 1).padStart(2, '0')}
                          </Text>
                          <Text
                            variant="code"
                            fontWeight="700"
                            color="textPrimary"
                            selectable
                            numberOfLines={1}
                            style={[styles.codeText, styles.tabularNums]}
                          >
                            {detail.containerBarcode || detail.containerId.slice(0, 8)}
                          </Text>
                          <StatusPill status={detail.status} size="sm" />
                        </View>

                        <View style={styles.routePill}>
                          <Text
                            variant="caption"
                            fontWeight="500"
                            color="textSecondary"
                            numberOfLines={1}
                            style={styles.routeStop}
                          >
                            {sourceFull}
                          </Text>
                          <ArrowRight size={12.5} color={colors.textMuted} style={styles.routeArrow} />
                          <Text
                            variant="caption"
                            fontWeight="600"
                            color="textPrimary"
                            numberOfLines={1}
                            style={styles.routeStop}
                          >
                            {destFull}
                          </Text>
                        </View>

                        {detail.inspectionCase ? (
                          <Button
                            title={t('Inspection: {state}', { state: t(CASE_STATUS[detail.inspectionCase.status].label) })}
                            variant="secondary"
                            size="sm"
                            onPress={() => navigate('inspection_case', { caseId: detail.inspectionCase!.id })}
                          />
                        ) : null}

                        {pendingSyncEntries.length > 0 ? (
                          <View style={styles.pendingSyncList}>
                            {pendingSyncEntries.map(({ stage, posting }) => {
                              const stageTitle = stage === 'pickup' ? t('Pick-up Sync') : t('Drop-off Sync');
                              return (
                                <View key={stage} style={styles.pendingSyncRow}>
                                  <Text variant="caption" color="textSecondary" style={styles.flexOne}>
                                    {stageTitle}
                                    {posting.nextAttemptAt
                                      ? ` · ${t('Next retry: {date}', { date: transportDate(posting.nextAttemptAt) })}`
                                      : ''}
                                  </Text>
                                  <StatusPill
                                    status={posting.status}
                                    label={warehouseSyncLabel(posting.status)}
                                    tone={warehouseSyncTone(posting.status)}
                                    size="sm"
                                  />
                                </View>
                              );
                            })}
                          </View>
                        ) : null}
                      </View>
                    </React.Fragment>
                  );
                })}
              </View>
            )}
          </View>

          {/* Block 3: Jobs (Clean Inset-Grouped Tappable Rows) */}
          <View style={styles.sectionBlock}>
            <View style={styles.sectionHeaderRow}>
              <Text variant="label" color="textMuted" style={styles.sectionEyebrow}>
                Jobs
              </Text>
              {jobs.data ? (
                <View style={styles.sectionCountPill}>
                  <Text mono color="textSecondary" style={[styles.sectionCountText, styles.tabularNums]}>
                    {jobs.data.total}
                  </Text>
                </View>
              ) : null}
            </View>

            {jobs.isPending ? (
              <View style={styles.loadingWrap}>
                <ActivityIndicator color={colors.textSecondary} />
              </View>
            ) : jobs.isError ? (
              <View style={styles.dangerCallout}>
                <Text variant="caption" color="dangerText" style={styles.flexOne}>
                  {t('Could not load jobs. {message}', { message: jobs.error.message })}
                </Text>
                <Pressable
                  onPress={() => {
                    void jobs.refetch();
                  }}
                  style={({ pressed }) => [styles.inlineChipBtn, pressed && styles.pressed]}
                  accessibilityRole="button"
                >
                  <Text variant="caption" fontWeight="600" color="textPrimary">
                    Retry
                  </Text>
                </Pressable>
              </View>
            ) : jobs.data ? (
              <>
                {jobs.data.total > jobs.data.items.length ? (
                  <Text variant="caption" color="warningText" style={styles.sectionNote}>
                    {t('Showing latest {shown} of {total} jobs.', {
                      shown: jobs.data.items.length,
                      total: jobs.data.total,
                    })}
                  </Text>
                ) : null}

                {!jobs.data.items.length ? (
                  <View style={styles.groupedSurface}>
                    <View style={styles.emptyRow}>
                      <Text variant="caption" color="textSecondary">
                        No jobs created yet.
                      </Text>
                    </View>
                  </View>
                ) : (
                  <View style={styles.groupedSurface}>
                    {jobs.data.items.map((job, index) => {
                      const robot = job.assignedRobotId ? robotById.get(job.assignedRobotId) : undefined;
                      const robotLabel = job.robotCode || robot?.code || (job.assignedRobotId ? t('Assigned Robot') : t('Unassigned'));
                      const jobFailureText = job.failureCode ? formatJobFailureReason(job.failureCode, null) : null;
                      const containerText =
                        job.containerCount === 1
                          ? t('1 Container')
                          : t('{count} Containers', { count: job.containerCount });
                      const stepsText = t('{done}/{total} steps', {
                        done: job.completedSteps,
                        total: job.totalSteps,
                      });

                      return (
                        <React.Fragment key={job.id}>
                          {index > 0 ? <View style={styles.insetDivider} /> : null}
                          <Pressable
                            onPress={() => {
                              triggerHaptic('tap');
                              navigate('job_detail', { jobId: job.id });
                            }}
                            accessibilityRole="button"
                            accessibilityLabel={`View job ${job.jobNo}`}
                            style={({ pressed }) => [styles.jobRow, pressed && styles.rowPressed]}
                          >
                            <View
                              style={[
                                styles.jobBotWell,
                                job.status === 'COMPLETED'
                                  ? { backgroundColor: colors.successBg, borderColor: colors.successBorder }
                                  : job.status === 'RUNNING'
                                    ? { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }
                                    : job.status === 'FAILED'
                                      ? { backgroundColor: colors.dangerBg, borderColor: colors.dangerBorder }
                                      : { backgroundColor: colors.surfaceSubtle, borderColor: colors.border },
                              ]}
                            >
                              <Bot
                                size={16}
                                color={
                                  job.status === 'COMPLETED'
                                    ? colors.successText
                                    : job.status === 'RUNNING'
                                      ? colors.primaryText
                                      : job.status === 'FAILED'
                                        ? colors.dangerText
                                        : colors.textSecondary
                                }
                                strokeWidth={2}
                              />
                            </View>
                            <View style={styles.jobRowBody}>
                              <View style={styles.rowTop}>
                                <Text
                                  variant="code"
                                  fontWeight="700"
                                  color="textPrimary"
                                  numberOfLines={1}
                                  style={[styles.codeText, styles.tabularNums]}
                                >
                                  {job.jobNo}
                                </Text>
                                <StatusPill status={job.status} size="sm" />
                              </View>
                              <Text
                                variant="caption"
                                color="textSecondary"
                                numberOfLines={1}
                                style={styles.tabularNums}
                              >
                                {`${robotLabel} · ${containerText} · ${stepsText}`}
                              </Text>
                              {jobFailureText ? (
                                <Text variant="caption" color="dangerText" numberOfLines={1}>
                                  {t(jobFailureText)}
                                </Text>
                              ) : null}
                            </View>
                            <CurvedChevronRight size={15} color={colors.textSecondary} />
                          </Pressable>
                        </React.Fragment>
                      );
                    })}
                  </View>
                )}
              </>
            ) : null}
          </View>

          {/* Block 4: Destructive Exception Actions at Bottom */}
          {canCancel || canReject ? (
            <View style={styles.bottomActions}>
              {canCancel ? (
                <Pressable
                  disabled={!!busy}
                  onPress={() => {
                    triggerHaptic('tap');
                    setSheet('cancel');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('Cancel Request')}
                  style={({ pressed }) => [
                    styles.dangerOutlineBtn,
                    !!busy && styles.disabled,
                    pressed && styles.dangerOutlinePressed,
                  ]}
                >
                  <Text variant="bodyMedium" fontWeight="600" color="dangerText">
                    Cancel Request
                  </Text>
                </Pressable>
              ) : null}

              {canReject ? (
                <Pressable
                  disabled={!!busy}
                  onPress={() => {
                    triggerHaptic('tap');
                    setSheet('reject');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('Reject Request')}
                  style={({ pressed }) => [
                    styles.dangerOutlineBtn,
                    !!busy && styles.disabled,
                    pressed && styles.dangerOutlinePressed,
                  ]}
                >
                  <Text variant="bodyMedium" fontWeight="600" color="dangerText">
                    Reject Request
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      )}

      {sheet === 'cancel' && data ? (
        <CancelImpactSheet
          requestId={data.id}
          requestCode={data.requestCode}
          onClose={() => setSheet(null)}
          onCancelled={() => {
            setSheet(null);
            toast.success(t('{code}: cancellation started.', { code: data.requestCode }));
            afterAction();
            void queryClient.invalidateQueries({
              queryKey: ['transport-request-cancellation', data.id],
            });
          }}
        />
      ) : null}

      {sheet === 'reject' && data ? (
        <ReasonSheet
          title="Reject Request"
          danger
          required
          confirmTitle="Reject Request"
          message="The requester will be notified with your reason."
          onClose={() => setSheet(null)}
          onSubmit={async (reason) => {
            await rejectTransportRequest(data.id, reason);
            setSheet(null);
            toast.success(`${data.requestCode} rejected.`);
            afterAction();
          }}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    flexOne: {
      flex: 1,
      minWidth: 0,
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    stateWrap: {
      padding: 24,
      gap: 12,
      alignItems: 'center',
    },
    scroll: {
      flex: 1,
    },
    content: {
      padding: 16,
      gap: 18,
    },
    sectionBlock: {
      gap: 8,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingLeft: 4,
    },
    sectionEyebrow: {
      fontSize: 11.5,
      lineHeight: 16,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    sectionCountPill: {
      minWidth: 22,
      height: 20,
      paddingHorizontal: 6,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sectionCountText: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
    },
    percentPill: {
      minWidth: 44,
      height: 26,
      paddingHorizontal: 9,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    percentPillSuccess: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    percentPillText: {
      fontSize: 12,
      lineHeight: 15,
      fontWeight: '700',
    },
    sectionNote: {
      paddingLeft: 4,
    },
    groupedSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    missionAccentBar: {
      height: 3,
      width: '100%',
    },
    heroBody: {
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 14,
      gap: 12,
    },
    missionTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    workflowPill: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      flexShrink: 1,
    },
    missionCodeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    missionCodeDisplay: {
      fontSize: 23,
      lineHeight: 28,
      letterSpacing: -0.45,
      flexShrink: 1,
    },
    corridorWell: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 13,
      paddingVertical: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    corridorStop: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    corridorStopRight: {
      alignItems: 'flex-end',
    },
    corridorMicroLabel: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    corridorPlace: {
      fontSize: 14.5,
      lineHeight: 19,
      letterSpacing: -0.15,
    },
    corridorCenter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
      minWidth: 74,
      flexShrink: 0,
    },
    corridorLine: {
      position: 'absolute',
      left: 0,
      right: 11,
      height: 1.5,
      opacity: 0.55,
    },
    corridorEmblem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 3.5,
      borderRadius: radii.pill,
      borderWidth: 1,
      marginRight: 8,
    },
    corridorEmblemText: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
    },
    corridorHead: {
      position: 'absolute',
      right: 0,
    },
    telemetryChipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 7,
    },
    telemetryChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: radii.sm,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    telemetryChipSuccess: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    fullDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    metaList: {
      paddingBottom: 4,
    },
    insetDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 16,
    },
    manifestDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 42,
    },
    seqIndex: {
      width: 20,
      fontSize: 11.5,
      fontWeight: '600',
      flexShrink: 0,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 16,
      paddingHorizontal: 16,
      paddingVertical: 11,
    },
    metaLabel: {
      flexShrink: 0,
    },
    metaValue: {
      flex: 1,
      textAlign: 'right',
    },
    movementRow: {
      paddingHorizontal: 16,
      paddingVertical: 13,
      gap: 6,
    },
    jobRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      paddingHorizontal: 14,
      paddingVertical: 13,
      backgroundColor: colors.surface,
    },
    jobBotWell: {
      width: 34,
      height: 34,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: 1,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    jobRowBody: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    rowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    codeText: {
      flex: 1,
      fontSize: 15,
    },
    routePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginLeft: 28,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: radii.sm,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
    },
    routeStop: {
      flexShrink: 1,
    },
    routeArrow: {
      flexShrink: 0,
    },
    pendingSyncList: {
      marginTop: 4,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
      gap: 6,
    },
    pendingSyncRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    emptyRow: {
      paddingHorizontal: 16,
      paddingVertical: 14,
    },
    loadingWrap: {
      paddingVertical: 16,
      alignItems: 'center',
    },
    dangerCallout: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.dangerBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder,
    },
    warnCallout: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.warningBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.warningBorder,
    },
    calloutIcon: {
      flexShrink: 0,
    },
    inlineChipBtn: {
      height: 30,
      paddingHorizontal: 12,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    bottomActions: {
      gap: 10,
      paddingTop: 4,
    },
    dangerOutlineBtn: {
      minHeight: 48,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dangerOutlinePressed: {
      backgroundColor: colors.dangerBg,
    },
    rowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    pressed: {
      opacity: 0.76,
    },
    disabled: {
      opacity: 0.45,
    },
  });
