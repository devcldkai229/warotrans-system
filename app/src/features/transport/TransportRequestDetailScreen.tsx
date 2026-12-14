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
  CheckCircle2,
  CircleAlert,
  Clock,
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
import { t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import { SPRING_POP, useReducedMotionPreference } from '../../shared/motion';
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
  ReceiptSeam,
  ScreenHeader,
  StatusPill,
  Text,
} from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from '../auth/authContext';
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

function DispatchStampBadge({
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
  const scale = useSharedValue(isCompleted && !reducedMotion ? 0.82 : 1);

  useEffect(() => {
    if (!isCompleted || reducedMotion) {
      scale.value = 1;
      return;
    }
    scale.value = 0.82;
    scale.value = withSpring(1, SPRING_POP);
  }, [isCompleted, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  const tone =
    status === 'COMPLETED'
      ? { bg: colors.successBg, border: colors.successBorder, fg: colors.successText, Icon: CheckCircle2 }
      : status === 'PARTIALLY_COMPLETED' || status === 'CANCELLING'
        ? { bg: colors.warningBg, border: colors.warningBorder, fg: colors.warningText, Icon: CircleAlert }
        : status === 'CANCELLED' || status === 'FAILED' || status === 'REJECTED'
          ? { bg: colors.dangerBg, border: colors.dangerBorder, fg: colors.dangerText, Icon: XCircle }
          : status === 'IN_PROGRESS'
            ? { bg: colors.primaryLight, border: colors.primaryBorder, fg: colors.primaryText, Icon: Truck }
            : { bg: colors.surfaceSubtle, border: colors.borderStrong, fg: colors.textSecondary, Icon: Clock };

  const IconCmp = tone.Icon;

  return (
    <Animated.View
      style={[
        dispatchStampStyles.badge,
        { backgroundColor: tone.bg, borderColor: tone.border },
        animStyle,
      ]}
    >
      <IconCmp size={12.5} color={tone.fg} strokeWidth={2.4} />
      <Text variant="caption" style={[dispatchStampStyles.label, { color: tone.fg }]}>
        {label}
      </Text>
    </Animated.View>
  );
}

const dispatchStampStyles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: radii.sm,
    borderCurve: 'continuous',
    borderWidth: 1.25,
    flexShrink: 0,
  },
  label: {
    fontSize: 10.5,
    lineHeight: 13,
    fontWeight: '700',
    letterSpacing: 0.65,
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

  const slipTypeLabel =
    data?.status === 'COMPLETED'
      ? 'Dispatch Completion Slip'
      : isTerminalDisplay
        ? 'Dispatch Summary Slip'
        : 'Active Dispatch Slip';

  const durationDisplay = data
    ? formatJobDuration(data.submittedAt, data.completedAt ?? data.rejectedAt ?? undefined, language) ?? '—'
    : '—';

  const distinctRobots = useMemo(() => {
    const set = new Set<string>();
    for (const job of jobs.data?.items ?? []) {
      const code = job.robotCode || (job.assignedRobotId ? robotById.get(job.assignedRobotId)?.code : undefined);
      if (code) set.add(code);
    }
    return [...set];
  }, [jobs.data?.items, robotById]);

  const robotKpiValue =
    distinctRobots.length === 1
      ? distinctRobots[0]
      : distinctRobots.length > 1
        ? t('{count} robots', { count: distinctRobots.length })
        : String(jobs.data?.total ?? 0);
  const robotKpiLabel = distinctRobots.length > 0 ? 'Robot' : 'Jobs';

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

          {/* Block 1: Electronic Dispatch Slip (Progress / Completion Summary & Metadata Ledger) */}
          <View style={styles.groupedSurface}>
            <View style={[styles.slipAccentBar, { backgroundColor: slipAccentColor }]} />

            <View style={styles.heroBody}>
              {/* 2-Tier Electronic Slip Masthead */}
              <View style={styles.slipMasthead}>
                <View style={styles.slipTopRow}>
                  <View style={styles.slipTypeCluster}>
                    <View
                      style={[
                        styles.slipDirIcon,
                        data.status === 'COMPLETED'
                          ? { backgroundColor: colors.successBg, borderColor: colors.successBorder }
                          : data.status === 'PARTIALLY_COMPLETED' || data.status === 'CANCELLING'
                            ? { backgroundColor: colors.warningBg, borderColor: colors.warningBorder }
                            : data.status === 'CANCELLED' || data.status === 'FAILED' || data.status === 'REJECTED'
                              ? { backgroundColor: colors.dangerBg, borderColor: colors.dangerBorder }
                              : { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder },
                      ]}
                    >
                      {data.status === 'COMPLETED' ? (
                        <CheckCircle2 size={15} color={colors.successText} strokeWidth={2.3} />
                      ) : data.status === 'PARTIALLY_COMPLETED' || data.status === 'CANCELLING' ? (
                        <CircleAlert size={15} color={colors.warningText} strokeWidth={2.3} />
                      ) : data.status === 'CANCELLED' || data.status === 'FAILED' || data.status === 'REJECTED' ? (
                        <XCircle size={15} color={colors.dangerText} strokeWidth={2.3} />
                      ) : (
                        <Truck size={15} color={colors.primaryText} strokeWidth={2.2} />
                      )}
                    </View>
                    <Text variant="caption" color="textMuted" numberOfLines={1} style={styles.slipTypeEyebrow}>
                      {slipTypeLabel}
                    </Text>
                  </View>
                  <DispatchStampBadge
                    status={data.status}
                    label={requestStatusLabel(data.status)}
                    colors={colors}
                  />
                </View>

                <View style={styles.slipCodeBlock}>
                  <Text
                    display="bold"
                    selectable
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.82}
                    style={[styles.slipCodeDisplay, styles.tabularNums]}
                  >
                    {data.requestCode}
                  </Text>
                  {workflowTitle ? (
                    <Text variant="caption" color="textSecondary" numberOfLines={1}>
                      {workflowTitle}
                    </Text>
                  ) : null}
                </View>
              </View>

              {isTerminalDisplay ? (
                <>
                  {/* 3-Column Completion / Summary KPI Ledger */}
                  <View style={styles.kpiStrip}>
                    <View style={styles.kpiCell}>
                      <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                        Movements
                      </Text>
                      <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                        {`${progress.completed}/${progress.total}`}
                      </Text>
                    </View>
                    <View style={styles.kpiDivider} />
                    <View style={styles.kpiCell}>
                      <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                        Duration
                      </Text>
                      <Text variant="bodyMedium" display="bold" numberOfLines={1} style={styles.tabularNums}>
                        {durationDisplay}
                      </Text>
                    </View>
                    <View style={styles.kpiDivider} />
                    <View style={styles.kpiCell}>
                      <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                        {robotKpiLabel}
                      </Text>
                      <Text
                        variant={distinctRobots.length === 1 ? 'code' : 'bodyMedium'}
                        display={distinctRobots.length === 1 ? undefined : 'bold'}
                        fontWeight="700"
                        numberOfLines={1}
                        style={styles.tabularNums}
                      >
                        {robotKpiValue}
                      </Text>
                    </View>
                  </View>

                  {data.status === 'COMPLETED' ? (
                    <View style={styles.completedRibbon}>
                      <CheckCircle2 size={15} color={colors.successText} strokeWidth={2.2} />
                      <Text variant="caption" fontWeight="600" color="successText" style={styles.flexOne}>
                        {progress.total === 1
                          ? t('1 movement completed')
                          : t('All {count} movements completed', { count: progress.completed })}
                      </Text>
                      {hasAnySyncEntries && syncSummary.retrying === 0 && syncSummary.pending === 0 ? (
                        <Text variant="caption" fontWeight="600" color="successText">
                          {t('Synced')}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </>
              ) : (
                <>
                  <View style={styles.heroProgressRow}>
                    <View style={styles.heroCountWrap}>
                      <Text variant="title" fontWeight="700" style={styles.tabularNums}>
                        {progress.completed} / {progress.total}
                      </Text>
                      <Text variant="body" color="textSecondary">
                        {t('completed')}
                      </Text>
                    </View>
                    <View style={styles.percentPill}>
                      <Text mono color="textSecondary" style={[styles.percentPillText, styles.tabularNums]}>
                        {progress.percent}%
                      </Text>
                    </View>
                  </View>

                  {progress.total > 0 ? (
                    <ProgressMeter
                      value={progress.percent}
                      tone={meterTone}
                      height={5}
                      accessibilityLabel="Transport request movement completion"
                    />
                  ) : null}
                </>
              )}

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
                      {data.rejectReason}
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
                <ReceiptSeam />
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
                  const sourceFull =
                    detail.sourceLevelNo != null
                      ? `${sourceName} · ${t('Level {level}', { level: detail.sourceLevelNo })}`
                      : sourceName;
                  const destFull =
                    detail.destinationLevelNo != null
                      ? `${destName} · ${t('Level {level}', { level: detail.destinationLevelNo })}`
                      : destName;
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
                              <CurvedChevronRight size={15} color={colors.textSecondary} />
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
      minWidth: 40,
      height: 24,
      paddingHorizontal: 8,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    percentPillText: {
      fontSize: 11.5,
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
    slipAccentBar: {
      height: 3,
      width: '100%',
    },
    heroBody: {
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 12,
      gap: 12,
    },
    slipMasthead: {
      gap: 10,
    },
    slipTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    slipTypeCluster: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flex: 1,
      minWidth: 0,
    },
    slipDirIcon: {
      width: 28,
      height: 28,
      borderRadius: radii.sm,
      borderCurve: 'continuous',
      borderWidth: 1,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    slipTypeEyebrow: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
      flexShrink: 1,
    },
    slipCodeBlock: {
      gap: 2,
    },
    slipCodeDisplay: {
      fontSize: 21,
      lineHeight: 26,
      letterSpacing: -0.35,
    },
    kpiStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingVertical: 10,
    },
    kpiCell: {
      flex: 1,
      alignItems: 'center',
      gap: 3,
      paddingHorizontal: 6,
    },
    kpiDivider: {
      width: StyleSheet.hairlineWidth,
      height: 26,
      backgroundColor: colors.rowSeparator,
    },
    kpiLabel: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.6,
      textTransform: 'uppercase',
    },
    completedRibbon: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.successBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.successBorder,
    },
    heroProgressRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    heroCountWrap: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: 6,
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
      paddingHorizontal: 16,
      paddingVertical: 13,
      gap: 4,
      backgroundColor: colors.surface,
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
