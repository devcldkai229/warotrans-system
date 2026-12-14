import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertTriangle,
  Bot,
  Box,
  CheckCircle2,
  Clock,
  LifeBuoy,
  MapPin,
  RefreshCw,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import {
  armRecoveryTransferButton,
  assessJobRecovery,
  carryRecoverySource,
  claimJobRecovery,
  confirmRecoveryManualDelivery,
  confirmRecoveryOperatorHandover,
  confirmRecoveryTransfer,
  getJobDetail,
  getJobRecovery,
  getMapVersionDetail,
  getRecoveryAction,
  getUserErrorMessage,
  isRecoveryActionAllowed,
  listJobSummaries,
  listRecoveryEndpointCandidates,
  listRobots,
  RECOVERY_BROKEN_PARTS,
  releaseJobRecovery,
  reportRecoveryDiscrepancy,
  reportRecoveryRobotRecovered,
  resolveRecoveryManually,
  unloadRecoveryCargo,
  type MapVersionDetailDto,
} from '../../shared/api';
import { canAccessRobot, ROLES, sessionIs } from '../../shared/auth/roles';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { t } from '../../shared/i18n';
import { useRealtimeEvents } from '../../shared/realtime';
import { Scanner, type ScanFeedback } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import type {
  JobDetailResponse,
  JobRecoveryResponse,
  RecoveryEndpointCandidateResponse,
  RobotResponse,
} from '../../shared/types/contracts';
import {
  Button,
  BarcodeScanField,
  Card,
  EmptyState,
  StatusPill,
  Text,
  TextField,
} from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { humanizeEndpointCode, formatJobFailureReason, JOB_STATUS_PRESENTATION } from '../jobs/jobData';
import {
  allowedManualDisposition,
  recoveryDecisionLabel,
  recoveryExceptionLabel,
  recoveryWaitingLabel,
  recoveryPhaseLabel,
  recoveryReasonLabel,
  waitsForTechnician,
  recoveryActionReasonLabel,
  recoveryPhaseFromCase,
  recoveryScanProgress,
  recoveryScanTargets,
  recordRecoveryScan,
  type RecoveryScanMode,
} from './payloadRecoveryData';

type BusyAction =
  | 'assess'
  | 'carry'
  | 'unload'
  | 'resolve'
  | 'load'
  | 'claim'
  | 'release'
  | 'report'
  | 'recovered'
  | 'takeover'
  | 'deliver'
  | 'arm_button'
  | 'confirm'
  | 'same_robot'
  | null;

interface CompletedRecoveryReceipt {
  mode: 'transfer' | 'same_robot';
  job: JobDetailResponse;
  carrierCode: string;
  endpointCode: string;
  count: number;
}

export function PayloadRecoveryScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const { goBack, replace, switchTab, params } = useNavigation();
  const { lastJobUpdate } = useRealtimeEvents();

  // The cargo steps are the floor's (staff); the robot steps (1 and 4) the technician's; the rescue robot the system's.
  const canOperate = sessionIs(session, ROLES.staff);
  const isTechnician = sessionIs(session, ROLES.technician);
  const requestedJobId = typeof params?.jobId === 'string' ? params.jobId : '';

  const [appActive, setAppActive] = useState(
    AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
  );
  const [resolvedJobId, setResolvedJobId] = useState(requestedJobId);
  const [job, setJob] = useState<JobDetailResponse | null>(null);
  const [recovery, setRecovery] = useState<JobRecoveryResponse | null>(null);
  const [robots, setRobots] = useState<RobotResponse[]>([]);
  const [map, setMap] = useState<MapVersionDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);

  const [note, setNote] = useState('');
  // The shelf (return to storage) or destination (delivery by hand) label scanned where the cargo was set down.
  const [placeCode, setPlaceCode] = useState('');
  const [placeLevel, setPlaceLevel] = useState('');

  const [scannedByContainerId, setScannedByContainerId] = useState<Record<string, string>>({});
  const scansRef = useRef<Record<string, string>>({});
  const [manualCode, setManualCode] = useState('');
  const [scanError, setScanError] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerMode, setScannerMode] = useState<RecoveryScanMode | null>(null);
  const [placeScannerMode, setPlaceScannerMode] = useState<'storage' | 'delivery' | null>(null);

  const [completed, setCompleted] = useState<CompletedRecoveryReceipt | null>(null);

  // Step 1 (technician) and step 4 (failed robot carried to a parking place).
  const [brokenParts, setBrokenParts] = useState<string[]>([]);
  const [assessNote, setAssessNote] = useState('');
  const [sourcePoints, setSourcePoints] = useState<RecoveryEndpointCandidateResponse[]>([]);
  const [sourcePointsLoading, setSourcePointsLoading] = useState(false);
  const [sourcePointsError, setSourcePointsError] = useState<string | null>(null);
  const [sourcePointsReloadTick, setSourcePointsReloadTick] = useState(0);
  const [sourcePointId, setSourcePointId] = useState('');
  const [reportingContainerId, setReportingContainerId] = useState<string | null>(null);

  const lastCaseKeyRef = useRef<string>('');
  const lastRecoveryIdRef = useRef<string>('');
  const loadRequestRef = useRef(0);

  const invalidateRecoveryQueries = useCallback((jobId?: string | null) => {
    void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['handover-stops-mine'] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request'] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['transport-history'] });
    void queryClient.invalidateQueries({ queryKey: ['recent-dispatches'] });
    void queryClient.invalidateQueries({ queryKey: ['job-robot'] });
    void queryClient.invalidateQueries({ queryKey: ['robot-stop-state'] });
    if (jobId) {
      void queryClient.invalidateQueries({ queryKey: ['job-detail', jobId] });
    }
  }, [queryClient]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => subscription.remove();
  }, []);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || !busy) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [busy]);

  const loadRecoveryData = useCallback(async (options: { quiet?: boolean } = {}) => {
    const reqId = ++loadRequestRef.current;
    if (!options.quiet) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      let targetJobId = requestedJobId;
      let loadedJob: JobDetailResponse | null = null;
      if (targetJobId) {
        loadedJob = await getJobDetail(targetJobId);
      } else {
        const summary = await listJobSummaries({ status: 'RECOVERY_REQUIRED', take: 1 });
        const firstId = summary.items[0]?.id ?? '';
        loadedJob = firstId ? await getJobDetail(firstId) : null;
        targetJobId = loadedJob?.id ?? '';
      }

      if (loadRequestRef.current !== reqId) return;
      setResolvedJobId(targetJobId);
      setJob(loadedJob);

      if (!loadedJob) {
        setRecovery(null);
        setMap(null);
        return;
      }

      const [recoveryResult, robotsResult, mapResult] = await Promise.allSettled([
        getJobRecovery(loadedJob.id),
        listRobots(),
        getMapVersionDetail(loadedJob.mapVersionId),
      ]);

      if (loadRequestRef.current !== reqId) return;
      if (recoveryResult.status === 'rejected') {
        throw recoveryResult.reason;
      }

      const loadedRecovery = recoveryResult.value;
      const loadedRobots = robotsResult.status === 'fulfilled' ? robotsResult.value.items : [];
      const loadedMap = mapResult.status === 'fulfilled' ? mapResult.value : null;

      setRecovery(loadedRecovery);
      setRobots(loadedRobots);
      setMap(loadedMap);
      setLoadError(null);
      setActionError(null);

      const nextCaseKey = loadedRecovery
        ? `${loadedRecovery.id}:${loadedRecovery.status}:${loadedRecovery.toRobotId || ''}`
        : '';
      const nextRecoveryId = loadedRecovery?.id ?? '';
      if (lastRecoveryIdRef.current && lastRecoveryIdRef.current !== nextRecoveryId) {
        setBrokenParts([]);
        setAssessNote('');
        setSourcePointId('');
        setNote('');
        setPlaceCode('');
        setPlaceLevel('');
        setPlaceScannerMode(null);
      }
      lastRecoveryIdRef.current = nextRecoveryId;
      if (lastCaseKeyRef.current && lastCaseKeyRef.current !== nextCaseKey) {
        scansRef.current = {};
        setScannedByContainerId({});
        setScanError(null);
        setManualCode('');
        setScannerOpen(false);
        setScannerMode(null);
      }
      lastCaseKeyRef.current = nextCaseKey;

    } catch (failure) {
      if (loadRequestRef.current !== reqId) return;
      const msg = getUserErrorMessage(failure, 'Recovery context could not be loaded.');
      if (options.quiet) {
        setActionError(msg);
      } else {
        setLoadError(msg);
      }
    } finally {
      if (loadRequestRef.current === reqId && !options.quiet) {
        setLoading(false);
      }
    }
  }, [requestedJobId]);

  useEffect(() => {
    scansRef.current = {};
    setScannedByContainerId({});
    setManualCode('');
    setScanError(null);
    setActionError(null);
    setCompleted(null);
    setScannerOpen(false);
    setScannerMode(null);
    setPlaceScannerMode(null);
    setBrokenParts([]);
    setAssessNote('');
    setSourcePointId('');
    setNote('');
    setPlaceCode('');
    setPlaceLevel('');
    void loadRecoveryData();
  }, [loadRecoveryData]);

  useEffect(() => {
    if (!lastJobUpdate || !resolvedJobId || lastJobUpdate.jobId !== resolvedJobId) return;
    void loadRecoveryData({ quiet: true });
  }, [lastJobUpdate, resolvedJobId, loadRecoveryData]);

  useEffect(() => {
    if (
      !appActive
      || !resolvedJobId
      || !recovery
      || Boolean(recovery.resolvedAt)
      || job?.status !== 'RECOVERY_REQUIRED'
    ) {
      return;
    }
    const fastPoll = Boolean(
      recovery.buttonArmed || (recovery.status === 'TARGET_ASSIGNED' && !recovery.robotArrived),
    );
    const timer = setInterval(() => {
      void loadRecoveryData({ quiet: true });
    }, fastPoll ? 3_000 : 5_000);
    return () => clearInterval(timer);
  }, [
    appActive,
    resolvedJobId,
    recovery?.resolvedAt,
    recovery?.status,
    recovery?.robotArrived,
    recovery?.buttonArmed,
    job?.status,
    loadRecoveryData,
  ]);

  const inRobotScope = !recovery?.fromRobotId || canAccessRobot(session, recovery.fromRobotId);
  const canCarry = inRobotScope && isRecoveryActionAllowed(recovery, 'SOURCE_CARRY');
  useEffect(() => {
    if (!canCarry || !resolvedJobId) {
      setSourcePoints([]);
      setSourcePointsLoading(false);
      setSourcePointsError(null);
      return;
    }
    let live = true;
    setSourcePointsLoading(true);
    setSourcePointsError(null);
    listRecoveryEndpointCandidates(resolvedJobId, 'SOURCE')
      .then((items) => {
        if (live) {
          setSourcePoints(items);
          setSourcePointsError(null);
        }
      })
      .catch((failure) => {
        if (live) {
          setSourcePoints([]);
          setSourcePointsError(getUserErrorMessage(failure, 'Could not load parking places.'));
        }
      })
      .finally(() => {
        if (live) setSourcePointsLoading(false);
      });
    return () => { live = false; };
  }, [canCarry, resolvedJobId, recovery?.version, sourcePointsReloadTick]);

  const technicianFirst = waitsForTechnician(recovery);
  const phaseText = recoveryPhaseLabel(recovery?.phase);
  const robotCodeFor = useCallback(
    (id: string | null | undefined, fallback = '—') => {
      if (!id) return fallback;
      return robots.find(r => r.id === id)?.code || fallback;
    },
    [robots],
  );
  const endpointLabelFor = useCallback(
    (id: string | null | undefined, fallback = '—') => {
      if (!id) return fallback;
      const ep = map?.endpoints.find(item => item.id === id);
      if (!ep) return fallback;
      const cleanCode = humanizeEndpointCode(ep.code, ep.code);
      return ep.name && ep.name !== ep.code && ep.name !== cleanCode
        ? ep.name
        : cleanCode;
    },
    [map],
  );

  const phase = recoveryPhaseFromCase(recovery, session?.id);
  const transferProgress = recoveryScanProgress(recovery, scannedByContainerId, 'transfer');
  const unloadProgress = recoveryScanProgress(recovery, scannedByContainerId, 'unload');
  const takeoverProgress = recoveryScanProgress(recovery, scannedByContainerId, 'takeover');
  const deliverProgress = recoveryScanProgress(recovery, scannedByContainerId, 'deliver');
  const resolveProgress = recoveryScanProgress(recovery, scannedByContainerId, 'resolve');
  const manualDisposition = allowedManualDisposition(recovery);

  const canClaim = canOperate && isRecoveryActionAllowed(recovery, 'CLAIM');
  const canRelease = canOperate && isRecoveryActionAllowed(recovery, 'RELEASE');
  const canReport = canOperate && isRecoveryActionAllowed(recovery, 'REPORT_DISCREPANCY');
  const canTakeOver = canOperate && isRecoveryActionAllowed(recovery, 'TAKE_OVER');
  const canDeliverByHand = canOperate && isRecoveryActionAllowed(recovery, 'MANUAL_DELIVERY');
  const canConfirm = canOperate && isRecoveryActionAllowed(recovery, 'CONFIRM');
  const canArmButton = canOperate && isRecoveryActionAllowed(recovery, 'ARM_BUTTON');
  const canUnloadCargo = canOperate && isRecoveryActionAllowed(recovery, 'UNLOAD');
  const canResolveManually = canOperate && isRecoveryActionAllowed(recovery, 'RESOLVE_MANUALLY');
  // The server decides who may assess (a technician in robot scope): its availableActions + robotScope.
  const canAssess = inRobotScope && isRecoveryActionAllowed(recovery, 'ASSESS');
  const assessReason =
    isTechnician && !inRobotScope
      ? t('This robot is outside your assigned robot scope.')
      : recoveryActionReasonLabel(getRecoveryAction(recovery, 'ASSESS')?.reason);
  const carryReason =
    isTechnician && !inRobotScope
      ? t('This robot is outside your assigned robot scope.')
      : recoveryActionReasonLabel(getRecoveryAction(recovery, 'SOURCE_CARRY')?.reason);
  const failedCode = robotCodeFor(recovery?.fromRobotId, t('the failed robot'));
  // A place the failed robot may be carried to: free, or where it already stands, or one the map has no way to.
  const carryPlaces = sourcePoints.filter(p => !p.unsuitable || p.unsuitable === 'failed_robot_there' || p.unsuitable === 'no_path');

  const requestInactiveReason = [
    getRecoveryAction(recovery, 'CONFIRM')?.reason,
    getRecoveryAction(recovery, 'RESUME_SAME_ROBOT')?.reason,
  ].find(reason => reason === 'recovery_request_inactive');

  const blockingReasonText =
    recoveryActionReasonLabel(requestInactiveReason)
    || (phase === 'claim' ? recoveryActionReasonLabel(getRecoveryAction(recovery, 'CLAIM')?.reason) : null)
    || (phase === 'en_route' ? recoveryActionReasonLabel(getRecoveryAction(recovery, 'CONFIRM')?.reason) : null);

  // Step 1: a technician confirms the failed robot cannot move (the server holds it with a STOP)
  const renderAssessCard = () => (!job || !recovery ? null : (
    <>
      {recovery.phase && !recovery.assessment ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">{t('Step 1 · Robot Cannot Move')}</Text>
                    {canAssess ? (
                      <>
                        <Text variant="body" color="textSecondary">
                          {t('Tick what is broken on {robot}. Confirming holds it with a STOP.', { robot: failedCode })}
                        </Text>
                        <View style={styles.endpointGrid}>
                          {RECOVERY_BROKEN_PARTS.map((part) => {
                            const selected = brokenParts.includes(part);
                            return (
                              <Pressable
                                key={part}
                                disabled={!!busy}
                                onPress={() => {
                                  triggerHaptic('tap');
                                  setBrokenParts(all => (all.includes(part) ? all.filter(p => p !== part) : [...all, part]));
                                }}
                                accessibilityRole="checkbox"
                                accessibilityState={{ checked: selected }}
                                style={({ pressed }) => [styles.endpointChip, selected && styles.pickerOptionSelected, pressed && styles.pressed]}
                              >
                                <Text variant="bodyMedium" fontWeight="600" color={selected ? 'primaryText' : 'textPrimary'} numberOfLines={2}>
                                  {t(part)}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                        <TextField
                          label={t('Note')}
                          value={assessNote}
                          onChangeText={setAssessNote}
                          placeholder={t('What was seen, what was done')}
                          maxLength={500}
                        />
                        <Button
                          title={t('{robot} Cannot Move — Confirm', { robot: failedCode })}
                          variant="danger"
                          size="lg"
                          fullWidth
                          loading={busy === 'assess'}
                          disabled={!!busy}
                          onPress={() => {
                            const parts = brokenParts.map(p => t(p)).join(', ');
                            const text = [parts, assessNote.trim()].filter(Boolean).join(' — ');
                            void runRecoveryMutation('assess', () =>
                              assessJobRecovery(job.id, recovery.id, recovery.version, brokenParts, text.slice(0, 500)),
                            );
                          }}
                        />
                      </>
                    ) : (
                      <Text variant="caption" color="warningText">
                        {isTechnician ? assessReason : t('Waiting for the technician to check the robot.')}
                      </Text>
                    )}
                  </Card>
                ) : null}
    </>
  ));
  // Technician: the robot works again before its cargo was taken off; an administrator decides whether it carries on.
  const canReportRecovered = inRobotScope && isRecoveryActionAllowed(recovery, 'REPORT_RECOVERED');
  const renderRecoveredCard = () => (!job || !recovery || !canReportRecovered ? null : (
    <Card padding="md" gap={10}>
      <Text variant="headline">{t('Robot Works Again?')}</Text>
      <Text variant="body" color="textSecondary">
        {t('If {robot} was restarted and localized and its cargo is still on it, report it: the administrator decides whether it carries on.', { robot: failedCode })}
      </Text>
      <Button
        title={t('It Works Again — Report')}
        variant="secondary"
        size="md"
        fullWidth
        loading={busy === 'recovered'}
        disabled={!!busy}
        onPress={() => void runRecoveryMutation('recovered', () =>
          reportRecoveryRobotRecovered(job.id, recovery.id, recovery.version, ''))}
      />
    </Card>
  ));

  // Step 4: the failed robot (cargo off) carried to a parking place: it localizes there
  const renderCarryCard = () => (!job || !recovery ? null : (
    <>
      {recovery.phase && !recovery.sourceSecuredAt && recovery.status === 'OPEN' ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">{t('Step 4 · Carry the Robot Away')}</Text>
                    {canCarry ? (
                      <>
                        <Text variant="body" color="textSecondary">
                          {t('Carry {robot} to a parking place, choose it here and confirm: the robot localizes there.', { robot: failedCode })}
                        </Text>
                        {sourcePointsLoading ? (
                          <View style={styles.inlineLoadingRow}>
                            <ActivityIndicator size="small" color={colors.textSecondary} />
                            <Text variant="caption" color="textSecondary">{t('Loading parking places…')}</Text>
                          </View>
                        ) : sourcePointsError ? (
                          <View style={styles.noticeDanger}>
                            <Text variant="caption" color="dangerText">{sourcePointsError}</Text>
                            <Button
                              title="Retry"
                              variant="secondary"
                              size="sm"
                              onPress={() => setSourcePointsReloadTick((v) => v + 1)}
                            />
                          </View>
                        ) : carryPlaces.length === 0 ? (
                          <View style={styles.noticeWarn}>
                            <Text variant="caption" color="warningText">{t('No free parking place on this map.')}</Text>
                          </View>
                        ) : (
                          <View style={styles.endpointGrid}>
                            {carryPlaces.map((p) => {
                              const selected = p.endpointId === sourcePointId;
                              return (
                                <Pressable
                                  key={p.endpointId}
                                  disabled={!!busy}
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    setSourcePointId(p.endpointId);
                                  }}
                                  accessibilityRole="button"
                                  accessibilityState={{ selected }}
                                  style={({ pressed }) => [styles.endpointChip, selected && styles.pickerOptionSelected, pressed && styles.pressed]}
                                >
                                  <Text variant="bodyMedium" fontWeight="600" color={selected ? 'primaryText' : 'textPrimary'} numberOfLines={1}>
                                    {p.name || p.code}
                                  </Text>
                                  <Text variant="code" color="textSecondary" numberOfLines={1}>{p.code}</Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        )}
                        <Button
                          title={sourcePointId
                            ? t('{robot} Now Stands There — Confirm', { robot: failedCode })
                            : t('Choose the Parking Place First')}
                          variant="primary"
                          size="lg"
                          fullWidth
                          loading={busy === 'carry'}
                          disabled={!!busy || !sourcePointId}
                          onPress={() => {
                            void runRecoveryMutation('carry', () =>
                              carryRecoverySource(job.id, recovery.id, recovery.version, sourcePointId),
                            );
                          }}
                        />
                      </>
                    ) : (
                      <Text variant="caption" color="warningText">
                        {isTechnician
                          ? carryReason || t('Take the cargo off first, then carry the robot away.')
                          : t('Waiting for the technician to carry the robot away.')}
                      </Text>
                    )}
                  </Card>
                ) : null}
    </>
  ));

  const runRecoveryMutation = async (
    kind: BusyAction,
    fn: () => Promise<JobRecoveryResponse>,
  ) => {
    if (busy) return;
    triggerHaptic('tap');
    setBusy(kind);
    setActionError(null);
    try {
      const updated = await fn();
      if (!mountedRef.current) return;
      triggerHaptic('success');
      setRecovery(updated);
      if (kind === 'takeover' || kind === 'deliver' || kind === 'unload' || kind === 'resolve') {
        scansRef.current = {};
        setScannedByContainerId({});
        setScanError(null);
        setManualCode('');
        setScannerOpen(false);
        setScannerMode(null);
        if (kind === 'deliver' || kind === 'resolve') {
          setPlaceCode('');
          setPlaceLevel('');
          setPlaceScannerMode(null);
        }
      }
      invalidateRecoveryQueries(job?.id);
      void loadRecoveryData({ quiet: true });
    } catch (failure) {
      if (!mountedRef.current) return;
      setActionError(getUserErrorMessage(failure, 'The recovery action failed. Refresh and try again.'));
      void loadRecoveryData({ quiet: true });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const activeScanMode: RecoveryScanMode = canTakeOver
    ? 'takeover'
    : phase === 'confirm'
      ? 'transfer'
      : canDeliverByHand
        ? 'deliver'
        : canUnloadCargo && !canResolveManually
          ? 'unload'
          : 'resolve';
  const step3ScanMode: RecoveryScanMode = canResolveManually ? 'resolve' : 'unload';
  const currentScannerMode = scannerMode ?? activeScanMode;
  const progressForMode = (mode: RecoveryScanMode) =>
    mode === 'takeover'
      ? takeoverProgress
      : mode === 'transfer'
        ? transferProgress
        : mode === 'deliver'
          ? deliverProgress
          : mode === 'unload'
            ? unloadProgress
            : resolveProgress;
  const currentScannerProgress = progressForMode(currentScannerMode);

  const openContainerScanner = (mode: RecoveryScanMode) => {
    triggerHaptic('tap');
    setScannerMode(mode);
    setScannerOpen(true);
  };

  const applyRecoveryScan = (rawCode: string, mode: RecoveryScanMode = activeScanMode): ScanFeedback => {
    const outcome = recordRecoveryScan(recovery, scansRef.current, rawCode);
    if (!outcome.ok || !outcome.containerId) {
      const msg = outcome.message || 'This barcode is not part of the recovery manifest.';
      setScanError(msg);
      return { ok: false, message: msg };
    }
    if (mode === 'unload' || mode === 'takeover' || mode === 'deliver') {
      const eligible = recoveryScanTargets(recovery, mode);
      if (!eligible.some(item => item.containerId === outcome.containerId)) {
        const msg =
          mode === 'unload'
            ? t('This container was already unloaded from the failed robot.')
            : mode === 'takeover'
              ? t('This container is not held by the current operator.')
              : t('Unload this container off the failed robot before delivering by hand.');
        setScanError(msg);
        return { ok: false, message: msg };
      }
    }
    scansRef.current = outcome.nextScanned;
    setScannedByContainerId(outcome.nextScanned);
    setManualCode('');
    setScanError(null);
    const nextProgress = recoveryScanProgress(recovery, outcome.nextScanned, mode);
    if (nextProgress.complete) {
      setScannerOpen(false);
      setScannerMode(null);
    }
    triggerHaptic('success');
    const codeLabel = outcome.barcode || outcome.containerId;
    return {
      ok: true,
      message: outcome.alreadyScanned
        ? t('Already scanned: {code}', { code: codeLabel })
        : t('Verified: {code}', { code: codeLabel }),
    };
  };

  const handleConfirmTransfer = async () => {
    if (!recovery || !job || busy || !canConfirm || !transferProgress.complete || !recovery.toRobotId) return;
    triggerHaptic('tap');
    setBusy('confirm');
    setActionError(null);
    try {
      const updatedJob = await confirmRecoveryTransfer(
        job.id,
        recovery.id,
        recovery.version,
        recovery.toRobotId,
        transferProgress.scans,
        note,
      );
      if (!mountedRef.current) return;
      triggerHaptic('success');
      invalidateRecoveryQueries(updatedJob.id);
      setCompleted({
        mode: 'transfer',
        job: updatedJob,
        carrierCode: robotCodeFor(recovery.toRobotId, 'Rescue Robot'),
        endpointCode: endpointLabelFor(recovery.recoveryEndpointId, 'Transfer Point'),
        count: transferProgress.total,
      });
    } catch (failure) {
      if (!mountedRef.current) return;
      setActionError(getUserErrorMessage(failure, 'Payload transfer confirmation failed. Refresh and try again.'));
      void loadRecoveryData({ quiet: true });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handlePullRefresh = useCallback(async () => {
    triggerHaptic('tap');
    setIsPullRefreshing(true);
    try {
      await loadRecoveryData({ quiet: true });
    } finally {
      setIsPullRefreshing(false);
    }
  }, [loadRecoveryData]);

  const faultedRobotCode = robotCodeFor(
    recovery?.fromRobotId || (typeof job?.contextValues?.assignedRobotId === 'string' ? job.contextValues.assignedRobotId : null),
    typeof params?.robot === 'string' ? params.robot : 'Unknown Robot',
  );
  const rescueRobotCode = robotCodeFor(recovery?.toRobotId, 'Not Assigned');
  const rawDestination =
    (typeof job?.contextValues?.destinationEndpointCode === 'string' && job.contextValues.destinationEndpointCode)
    || '';
  const destinationLabel = humanizeEndpointCode(rawDestination, '—');
  const containerMeta = Array.isArray(job?.contextValues?.containerMeta)
    ? (job.contextValues.containerMeta as { containerId: string; code?: string; product?: string; location?: string }[])
    : [];

  return (
    <View style={styles.container}>
      <SubScreenHeader
        label={job ? `${job.jobNo} · Payload Recovery` : 'Payload Recovery'}
        title="Emergency Cargo Rescue"
        onBack={() => {
          if (busy) return;
          goBack();
        }}
        rightAction={
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              void loadRecoveryData();
            }}
            style={({ pressed }) => [styles.refreshBtn, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={t('Refresh')}
          >
            <RefreshCw size={18} color={colors.textPrimary} />
          </Pressable>
        }
      />

      <KeyboardAvoidingView
        style={styles.keyboardBody}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: Math.max(insets.bottom, 20) + 24 },
          ]}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={isPullRefreshing}
              onRefresh={() => { void handlePullRefresh(); }}
              tintColor={colors.textPrimary}
              colors={[colors.textPrimary]}
            />
          }
        >
        {loading ? (
          <View style={styles.loadingState}>
            <ActivityIndicator size="small" color={colors.textPrimary} />
            <Text variant="caption" color="textSecondary">
              Loading recovery details…
            </Text>
          </View>
        ) : loadError ? (
          <EmptyState
            icon={AlertTriangle}
            tone="danger"
            title="Recovery Context Unavailable"
            message={loadError}
            actionTitle="Retry"
            onAction={() => {
              void loadRecoveryData();
            }}
          />
        ) : completed ? (
          <Card padding="md" gap={14}>
            <View style={styles.completedHeader}>
              <View style={styles.completedBadge}>
                <CheckCircle2 size={24} color={colors.successText} />
              </View>
              <View style={styles.flexText}>
                <Text variant="title">
                  {completed.mode === 'transfer'
                    ? 'Payload Transferred to Rescue Robot'
                    : 'Job Resumed on Original Robot'}
                </Text>
                <Text variant="body" color="textSecondary">
                  {completed.mode === 'transfer'
                    ? t('Ownership of {count} container(s) moved to {robot}. The Job is currently PAUSED for a final safety check before resuming.', {
                      count: completed.count,
                      robot: completed.carrierCode,
                    })
                    : t('{robot} has retained cargo custody and the Job was updated.', {
                      robot: completed.carrierCode,
                    })}
                </Text>
              </View>
            </View>

            <View style={styles.receiptBox}>
              <View style={styles.receiptRow}>
                <Text variant="caption" color="textSecondary">Job</Text>
                <Text variant="bodyMedium" style={styles.monoText}>{completed.job.jobNo}</Text>
              </View>
              <View style={styles.receiptRow}>
                <Text variant="caption" color="textSecondary">Job Status</Text>
                <StatusPill status={completed.job.status} size="sm" />
              </View>
              <View style={styles.receiptRow}>
                <Text variant="caption" color="textSecondary">Active Carrier</Text>
                <Text variant="bodyMedium" color="successText" style={styles.monoText}>
                  {completed.carrierCode}
                </Text>
              </View>
              {completed.mode === 'transfer' ? (
                <View style={styles.receiptRow}>
                  <Text variant="caption" color="textSecondary">Transfer Point</Text>
                  <Text variant="bodyMedium">{completed.endpointCode}</Text>
                </View>
              ) : null}
              <View style={styles.receiptRow}>
                <Text variant="caption" color="textSecondary">Containers</Text>
                <Text variant="bodyMedium">{t('{count} Container(s)', { count: completed.count })}</Text>
              </View>
            </View>

            {completed.job.status === 'PAUSED' ? (
              <View style={styles.noticeInfo}>
                <Text variant="caption" color="infoText">
                  Transfer completed. Open Job Details to verify readiness and tap Resume Job explicitly when ready.
                </Text>
              </View>
            ) : null}

            <View style={styles.actionStack}>
              <Button
                title="Open Job Details"
                variant="primary"
                size="lg"
                fullWidth
                onPress={() => replace('job_detail', { jobId: completed.job.id })}
              />
              <Button
                title="Back to Jobs"
                variant="secondary"
                size="md"
                fullWidth
                onPress={() => switchTab('jobs')}
              />
            </View>
          </Card>
        ) : !job || !recovery ? (
          <EmptyState
            icon={LifeBuoy}
            tone="neutral"
            title="No Recovery Job To Display"
            message="No active recovery case was found for this job. Open Jobs to inspect active missions."
            actionTitle="Back to Jobs"
            onAction={() => switchTab('jobs')}
          />
        ) : (
          <View style={styles.stack}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.stepperRow}
            >
              {(() => {
                const isResolved = phase === 'resolved' || job.status !== 'RECOVERY_REQUIRED';
                const activeStepIndex = isResolved
                  ? 7
                  : recovery.phase && !recovery.assessment
                    ? 1
                    : phase === 'claim'
                      ? 2
                      : canUnloadCargo
                        ? 3
                        : technicianFirst
                          ? 4
                          : phase === 'confirm'
                            ? 6
                            : 5;
                return [
                  { index: 1, label: t('1. Assess') },
                  { index: 2, label: t('2. Claim') },
                  { index: 3, label: t('3. Unload') },
                  { index: 4, label: t('4. Carry') },
                  { index: 5, label: t('5. Rescue') },
                  { index: 6, label: t('6. Transfer') },
                ].map((stepItem) => {
                  const done = stepItem.index < activeStepIndex;
                  const active = stepItem.index === activeStepIndex;
                  return (
                    <View
                      key={stepItem.index}
                      style={[
                        styles.stepperPill,
                        done && styles.stepperPillDone,
                        active && styles.stepperPillActive,
                      ]}
                    >
                      <Text
                        variant="caption"
                        fontWeight={active || done ? '600' : '500'}
                        color={active ? colors.darkActionText : done ? colors.successText : colors.textSecondary}
                        numberOfLines={1}
                      >
                        {stepItem.label}
                      </Text>
                    </View>
                  );
                });
              })()}
            </ScrollView>

            {/* Incident Banner */}
            <Card padding="md" gap={10}>
              <View style={styles.rowBetween}>
                <View style={styles.iconRow}>
                  <LifeBuoy size={20} color={phase === 'resolved' ? colors.textSecondary : colors.dangerText} />
                  <Text variant="headline" style={styles.flexText} numberOfLines={2}>
                    {phase === 'resolved'
                      ? t('{robot} · Recovery Closed', { robot: faultedRobotCode })
                      : t('{robot} · Needs Recovery', { robot: faultedRobotCode })}
                  </Text>
                </View>
                <StatusPill
                  status={recovery.status}
                  tone={
                    recovery.status === 'TRANSFERRED' || recovery.status === 'RESUMED_SAME_ROBOT' || recovery.status === 'DELIVERED_BY_HAND'
                      ? 'success'
                      : recovery.status === 'TARGET_ASSIGNED'
                        ? 'info'
                        : recovery.resolvedAt || recovery.status === 'RESOLVED_MANUALLY' || recovery.status === 'RETURNED_TO_STORAGE' || recovery.status === 'QUARANTINED' || recovery.status === 'CANCELLED'
                          ? 'neutral'
                          : 'warning'
                  }
                  size="sm"
                />
              </View>

              <Text variant="body" color="textSecondary">
                {job.jobNo} · {t(
                  recoveryReasonLabel(recovery.reason)
                  || formatJobFailureReason(job.failureCode, job.failureMessage)
                  || 'Recovery requested',
                )}
              </Text>

              <View style={styles.diagRow}>
                <View style={styles.diagCard}>
                  <Text variant="caption" color="textSecondary">Faulted Robot</Text>
                  <Text variant="bodyMedium" style={styles.monoText}>{faultedRobotCode}</Text>
                </View>
                <View style={styles.diagCard}>
                  <Text variant="caption" color="textSecondary">Rescue Robot</Text>
                  <Text
                    variant="bodyMedium"
                    color={recovery.toRobotId ? 'successText' : 'textSecondary'}
                    style={styles.monoText}
                  >
                    {rescueRobotCode}
                  </Text>
                </View>
              </View>

              {recovery.recoveryEndpointId ? (
                <View style={styles.endpointSummary}>
                  <MapPin size={15} color={colors.primaryText} />
                  <Text variant="caption" color="textPrimary">
                    {t('Transfer Point: {point}', { point: endpointLabelFor(recovery.recoveryEndpointId) })}
                  </Text>
                </View>
              ) : null}
            </Card>

            {actionError ? (
              <View style={styles.noticeDanger}>
                <Text variant="caption" color="dangerText">{actionError}</Text>
              </View>
            ) : null}

            {requestInactiveReason && blockingReasonText ? (
              <View style={styles.noticeDanger}>
                <Text variant="caption" color="dangerText">{blockingReasonText}</Text>
              </View>
            ) : !canOperate ? (
              <View style={styles.noticeWarn}>
                <Text variant="caption" color="warningText">
                  {isTechnician
                    ? t('You handle the robot (steps 1 and 4). Staff handle the cargo; the system chooses the rescue robot.')
                    : t('Staff handle the cargo steps on this screen.')}
                </Text>
              </View>
            ) : null}

            {recovery.exceptionKind && !recovery.resolvedAt ? (
              <View style={styles.noticeDanger}>
                <Text variant="caption" color="dangerText">
                  {t('Waiting for the administrator: {what}', { what: t(recoveryExceptionLabel(recovery.exceptionKind) ?? '') })}
                  {recovery.escalationReason ? ` — ${recovery.escalationReason}` : ''}
                </Text>
              </View>
            ) : recovery.decision && !recovery.resolvedAt ? (
              <View style={styles.noticeInfo}>
                <Text variant="caption" color="infoText">
                  {t('The administrator decided: {what}', { what: t(recoveryDecisionLabel(recovery.decision.decision) ?? '') })}
                  {recovery.decision.note ? ` — ${recovery.decision.note}` : ''}
                </Text>
              </View>
            ) : null}

            {canTakeOver ? (
              <Card padding="md" gap={10}>
                <Text variant="headline">{t('Take Over the Cargo')}</Text>
                <Text variant="body" color="textSecondary">
                  {t('The administrator gave you this recovery. Scan every container {who} holds, then take over.', {
                    who: (recovery.claimedBy && recovery.names?.[recovery.claimedBy]) || t('the current operator'),
                  })}
                </Text>
                <BarcodeScanField
                  value={manualCode}
                  onChangeText={(text) => { setManualCode(text); if (scanError) setScanError(null); }}
                  onSubmit={() => { triggerHaptic('tap'); applyRecoveryScan(manualCode, 'takeover'); }}
                  onOpenScanner={() => openContainerScanner('takeover')}
                  error={scanError}
                  disabled={!!busy}
                />
                <Text variant="caption" color="textSecondary">
                  {t('{done} of {total} scanned', { done: takeoverProgress.done, total: takeoverProgress.total })}
                </Text>
                <Button
                  title={t('Scanned — I Take Over')}
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={busy === 'takeover'}
                  disabled={!!busy || (takeoverProgress.total > 0 && !takeoverProgress.complete)}
                  onPress={() => {
                    void runRecoveryMutation('takeover', () =>
                      confirmRecoveryOperatorHandover(job.id, recovery.id, recovery.version, takeoverProgress.scans),
                    );
                  }}
                />
              </Card>
            ) : null}

            {/* Onboard Manifest */}
            <Card padding="md" gap={10}>
              <View style={styles.rowBetween}>
                <Text variant="headline">
                  {t('Onboard Cargo Manifest ({count})', { count: recovery.containers.length })}
                </Text>
                <Text variant="caption" color="textSecondary">
                  {t('Target: {dest}', { dest: destinationLabel })}
                </Text>
              </View>

              {(() => {
                const scanTargetIds = new Set(
                  recoveryScanTargets(recovery, activeScanMode).map(item => item.containerId),
                );
                const showScanBadges =
                  phase !== 'resolved' &&
                  job.status === 'RECOVERY_REQUIRED' &&
                  (recovery.status === 'TARGET_ASSIGNED' || canTakeOver || canUnloadCargo || canResolveManually || canDeliverByHand);
                return recovery.containers.map((item) => {
                  const meta = containerMeta.find(m => m.containerId === item.containerId);
                  const barcode = item.barcode || meta?.code || item.containerId;
                  const scanned = Boolean(scannedByContainerId[item.containerId]);
                  const isScanTarget = scanTargetIds.has(item.containerId);
                  return (
                    <View key={item.containerId} style={styles.manifestRow}>
                      <View style={styles.manifestLeft}>
                        <Box size={16} color={colors.textSecondary} />
                        <View style={styles.flexText}>
                          <Text variant="bodyMedium" style={styles.monoText}>{barcode}</Text>
                          {meta?.product ? (
                            <Text variant="caption" color="textSecondary">{meta.product}</Text>
                          ) : null}
                        </View>
                      </View>
                      {showScanBadges && isScanTarget ? (
                        <StatusPill
                          status={scanned ? 'CONFIRMED' : 'WAITING'}
                          label={scanned ? t('Scanned') : t('To Scan')}
                          tone={scanned ? 'success' : 'neutral'}
                          size="sm"
                          dot
                        />
                      ) : null}
                    </View>
                  );
                });
              })()}
            </Card>

            {/* Step 1: Claim / Ownership */}
            {phase === 'resolved' || job.status !== 'RECOVERY_REQUIRED' ? (
              <Card padding="md" gap={10}>
                <Text variant="headline">Recovery Case Closed</Text>
                <Text variant="body" color="textSecondary">
                  {t('This job is currently {status}. Open Job Details to inspect or continue execution.', {
                    status: t(JOB_STATUS_PRESENTATION[job.status]?.label ?? job.status),
                  })}
                </Text>
                {recovery.confirmedByRobotId ? (
                  <Text variant="caption" color="successText">
                    Confirmed via rescue robot button.
                  </Text>
                ) : null}
                <Button
                  title="Open Job Details"
                  variant="primary"
                  size="md"
                  fullWidth
                  onPress={() => replace('job_detail', { jobId: job.id })}
                />
              </Card>
            ) : phase === 'claimed_other' ? (
              <>
                {!canTakeOver ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">Held by Another Operator</Text>
                    <Text variant="body" color="textSecondary">
                      {t('Another staff member handles this cargo. An administrator can give the case to you; you then scan the cargo from them.')}
                    </Text>
                  </Card>
                ) : null}
                {/* The robot side needs no claim: a technician confirms it cannot move and where it was carried. */}
                {renderAssessCard()}
                {renderRecoveredCard()}
                {renderCarryCard()}
              </>
            ) : (
              <>
                {renderAssessCard()}
                {renderRecoveredCard()}

                <Card padding="md" gap={10}>
                  <View style={styles.rowBetween}>
                    <Text variant="headline">{t('Step 2 · Case Ownership')}</Text>
                    <StatusPill
                      status={recovery.claimedBy === session?.id ? 'ACTIVE' : 'PENDING'}
                      label={recovery.claimedBy === session?.id ? t('Yours') : t('Unclaimed')}
                      tone={recovery.claimedBy === session?.id ? 'success' : 'neutral'}
                      size="sm"
                      dot
                    />
                  </View>

                  {phase === 'claim' ? (
                    <>
                      <Text variant="body" color="textSecondary">
                        {t('Claim this recovery case: you then handle its cargo (unload, load, resume).')}
                      </Text>
                      {canClaim ? (
                        <Button
                          title="Claim Recovery Case"
                          variant="primary"
                          size="lg"
                          loading={busy === 'claim'}
                          disabled={!!busy || !canClaim}
                          fullWidth
                          onPress={() => {
                            void runRecoveryMutation('claim', () =>
                              claimJobRecovery(job.id, recovery.id, recovery.version),
                            );
                          }}
                        />
                      ) : blockingReasonText ? (
                        <Text variant="caption" color="warningText">{blockingReasonText}</Text>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <Text variant="caption" color="textSecondary">
                        Claimed by you
                      </Text>
                      {canRelease ? (
                        <Button
                          title="Release Case"
                          variant="secondary"
                          size="sm"
                          loading={busy === 'release'}
                          disabled={!!busy}
                          onPress={() => {
                            void runRecoveryMutation('release', () =>
                              releaseJobRecovery(job.id, recovery.id, recovery.version),
                            );
                          }}
                        />
                      ) : null}
                    </>
                  )}
                </Card>

                {phaseText && !recovery?.resolvedAt ? (
                  <Card padding="md" gap={6}>
                    <Text variant="label" color="textSecondary">Recovery stage</Text>
                    <Text variant="headline">{phaseText}</Text>
                    {technicianFirst ? (
                      <Text variant="body" color="textSecondary">
                        A technician first assesses the failed robot and confirms it stands safely. The rescue robot can be sent after that.
                      </Text>
                    ) : null}
                  </Card>
                ) : null}

                {/* Take the cargo off the failed robot (unload, or a manual disposition) */}
                {(phase === 'assign' || technicianFirst) && recovery && (canUnloadCargo || canResolveManually) ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">{t('Step 3 · Take Cargo Off the Failed Robot')}</Text>
                    <Text variant="body" color="textSecondary">
                      Scan each container you take off. Keep it for the rescue robot, or take it off the Job: back to storage or quarantined.
                    </Text>
                    <BarcodeScanField
                      value={manualCode}
                      onChangeText={(text) => {
                        setManualCode(text);
                        if (scanError) setScanError(null);
                      }}
                      onSubmit={() => {
                        triggerHaptic('tap');
                        applyRecoveryScan(manualCode, step3ScanMode);
                      }}
                      onOpenScanner={() => openContainerScanner(step3ScanMode)}
                      error={scanError}
                      disabled={!!busy}
                    />
                    <Text variant="caption" color="textSecondary">
                      {t('{done} of {total} scanned', {
                        done: canUnloadCargo && !canResolveManually ? unloadProgress.done : resolveProgress.done,
                        total: canUnloadCargo && !canResolveManually ? unloadProgress.total : resolveProgress.total,
                      })}
                    </Text>
                    {canUnloadCargo ? (
                      <Button
                        title={t('Taken Off — I Hold It')}
                        variant="primary"
                        size="md"
                        fullWidth
                        loading={busy === 'unload'}
                        disabled={!!busy || unloadProgress.scans.length === 0}
                        onPress={() =>
                          void runRecoveryMutation('unload', () =>
                            unloadRecoveryCargo(job.id, recovery.id, recovery.version, unloadProgress.scans, 'STAFF', note),
                          )
                        }
                      />
                    ) : null}
                    {canResolveManually && manualDisposition ? (
                      <View style={styles.secondaryDispositionGroup}>
                        <Text variant="caption" color="textSecondary">
                          {t('The administrator decided: take the scanned cargo off this job')}
                        </Text>
                        {manualDisposition === 'RETURN_TO_STORAGE' ? (
                          <>
                            <BarcodeScanField
                              label={t('Shelf Label (Return to Storage)')}
                              value={placeCode}
                              onChangeText={setPlaceCode}
                              onSubmit={() => {}}
                              onOpenScanner={() => {
                                triggerHaptic('tap');
                                setPlaceScannerMode('storage');
                              }}
                              showVerifyButton={false}
                              placeholder={t('Scan the label of the shelf you put it on (any shelf of this warehouse)')}
                              disabled={!!busy}
                              accessibilityLabel={t('Shelf Label (Return to Storage)')}
                            />
                            <TextField
                              label={t('Shelf Level (Optional)')}
                              value={placeLevel}
                              onChangeText={(text) => setPlaceLevel(text.replace(/[^0-9]/g, '').replace(/^0+/, ''))}
                              placeholder={t('Empty: its own level on its own shelf, else 1')}
                              keyboardType="number-pad"
                              maxLength={2}
                              editable={!busy}
                            />
                            <Button
                              title={t('Return to Storage')}
                              variant="secondary"
                              size="md"
                              fullWidth
                              loading={busy === 'resolve'}
                              disabled={!!busy || resolveProgress.scans.length === 0 || !placeCode.trim()}
                              onPress={() => {
                                const parsedLevel = Number.parseInt(placeLevel, 10);
                                const safeLevel = Number.isFinite(parsedLevel) && parsedLevel >= 1 ? parsedLevel : null;
                                void runRecoveryMutation('resolve', () =>
                                  resolveRecoveryManually(
                                    job.id,
                                    recovery.id,
                                    recovery.version,
                                    'RETURN_TO_STORAGE',
                                    resolveProgress.scans,
                                    null,
                                    note,
                                    placeCode.trim(),
                                    safeLevel,
                                  ),
                                );
                              }}
                            />
                          </>
                        ) : (
                          <>
                            <Button
                              title={t('Quarantine')}
                              variant="danger"
                              size="md"
                              fullWidth
                              loading={busy === 'resolve'}
                              disabled={!!busy || resolveProgress.scans.length === 0}
                              onPress={() =>
                                void runRecoveryMutation('resolve', () =>
                                  resolveRecoveryManually(job.id, recovery.id, recovery.version, 'QUARANTINE_CARGO', resolveProgress.scans, 'OTHER', note),
                                )
                              }
                            />
                            <Text variant="caption" color="textSecondary">
                              Containers taken off the Job are held under a container issue; resolving it says which shelf they go back to.
                            </Text>
                          </>
                        )}
                      </View>
                    ) : null}
                  </Card>
                ) : null}

                {renderCarryCard()}

                {/* Step 5: the system chooses the rescue robot and the transfer point (an administrator may name another). */}
                {phase === 'assign' && !technicianFirst && !canDeliverByHand && !canResolveManually ? (
                  <Card padding="md" gap={10}>
                    <View style={styles.iconRow}>
                      <Bot size={18} color={colors.foregroundStrong} />
                      <Text variant="headline">{t('Step 5 · The System Sends a Robot')}</Text>
                    </View>
                    <Text variant="body" color="textSecondary">
                      {recovery.rescue?.mode === 'ROBOT'
                        ? t('An administrator named {robot}: it comes once it has finished its own work. Keep the cargo at hand.', {
                          robot: robotCodeFor(recovery.rescue.robotId),
                        })
                        : t('The system is choosing a rescue robot and a transfer point. Keep the cargo at hand; you will be told when it arrives.')}
                    </Text>
                    {recovery.waitingReason ? (
                      <View style={styles.iconRow}>
                        <Clock size={14} color={colors.warningText} />
                        <Text variant="caption" color="warningText" style={styles.flexText}>
                          {t(recoveryWaitingLabel(recovery.waitingReason) ?? '')}
                        </Text>
                      </View>
                    ) : null}
                    <Text variant="caption" color="textSecondary">
                      {t('A payload recovery goes before every queued job; the case opened first goes first.')}
                    </Text>
                  </Card>
                ) : null}

                {canReport ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">{t('Container Missing or Damaged?')}</Text>
                    <Text variant="body" color="textSecondary">
                      {t('Report it here. The container stays on the request; the administrator decides what becomes of it.')}
                    </Text>
                    {recovery.containers.map((item) => {
                      const reported = recovery.discrepancies?.find(d => d.containerId === item.containerId);
                      const codeLabel = item.barcode || item.containerId.slice(0, 8);
                      const confirmReport = (kind: 'MISSING' | 'DAMAGED') => {
                        if (busy) return;
                        const label = kind === 'MISSING' ? t('Missing') : t('Damaged');
                        const msg = t('Report container {code} as {status}? The administrator will decide the next step.', {
                          code: codeLabel,
                          status: label,
                        });
                        const send = () => {
                          setReportingContainerId(item.containerId);
                          void runRecoveryMutation('report', () =>
                            reportRecoveryDiscrepancy(job.id, recovery.id, recovery.version, [{ containerId: item.containerId, kind }]),
                          ).finally(() => setReportingContainerId(null));
                        };
                        if (Platform.OS === 'web') {
                          if (typeof window !== 'undefined' && window.confirm(msg)) send();
                          return;
                        }
                        Alert.alert(t('Report {status}', { status: label }), msg, [
                          { text: t('Cancel'), style: 'cancel' },
                          { text: label, style: 'destructive', onPress: send },
                        ]);
                      };
                      const isReportingThis = busy === 'report' && reportingContainerId === item.containerId;
                      return (
                        <View key={item.containerId} style={styles.rowBetweenWrap}>
                          <Text variant="bodyMedium" style={styles.monoText}>{codeLabel}</Text>
                          {reported ? (
                            <StatusPill
                              status="PENDING"
                              label={reported.kind === 'MISSING' ? t('Reported Missing') : t('Reported Damaged')}
                              tone="warning"
                              size="sm"
                            />
                          ) : (
                            <View style={styles.actionRow}>
                              <Button
                                title={t('Missing')}
                                variant="secondary"
                                size="sm"
                                loading={isReportingThis}
                                disabled={!!busy}
                                onPress={() => confirmReport('MISSING')}
                              />
                              <Button
                                title={t('Damaged')}
                                variant="secondary"
                                size="sm"
                                loading={isReportingThis}
                                disabled={!!busy}
                                onPress={() => confirmReport('DAMAGED')}
                              />
                            </View>
                          )}
                        </View>
                      );
                    })}
                  </Card>
                ) : null}

                {canDeliverByHand ? (
                  <Card padding="md" gap={10}>
                    <Text variant="headline">{t('Deliver by Hand')}</Text>
                    <Text variant="body" color="textSecondary">
                      {t('The administrator approved delivery by hand. Carry the cargo to {dest}, scan each container there and confirm.', { dest: destinationLabel })}
                    </Text>
                    <BarcodeScanField
                      value={manualCode}
                      onChangeText={(text) => { setManualCode(text); if (scanError) setScanError(null); }}
                      onSubmit={() => { triggerHaptic('tap'); applyRecoveryScan(manualCode, 'deliver'); }}
                      onOpenScanner={() => openContainerScanner('deliver')}
                      error={scanError}
                      disabled={!!busy}
                    />
                    <BarcodeScanField
                      label={t('Destination Label')}
                      value={placeCode}
                      onChangeText={setPlaceCode}
                      onSubmit={() => {}}
                      onOpenScanner={() => {
                        triggerHaptic('tap');
                        setPlaceScannerMode('delivery');
                      }}
                      showVerifyButton={false}
                      placeholder={t('Scan the shelf or point label where you set it down')}
                      disabled={!!busy}
                      accessibilityLabel={t('Destination Label')}
                    />
                    <Button
                      title={t('Delivered at the Destination — Confirm ({done}/{total})', { done: deliverProgress.done, total: deliverProgress.total })}
                      variant="primary"
                      size="lg"
                      fullWidth
                      loading={busy === 'deliver'}
                      disabled={!!busy || deliverProgress.scans.length === 0 || !placeCode.trim()}
                      onPress={() => void runRecoveryMutation('deliver', () =>
                        confirmRecoveryManualDelivery(job.id, recovery.id, recovery.version, deliverProgress.scans, note, placeCode.trim()))}
                    />
                  </Card>
                ) : null}

                {/* Step 2B/3: En route or Confirm Transfer */}
                {(phase === 'en_route' || phase === 'confirm') ? (
                  <Card padding="md" gap={12}>
                    <View style={styles.rowBetween}>
                      <Text variant="headline">
                        {phase === 'confirm'
                          ? t('Step 6 · Verify & Confirm Transfer')
                          : t('Step 5 · Rescue Robot En Route')}
                      </Text>
                      <StatusPill
                        status={recovery.robotArrived ? 'READY' : 'EN_ROUTE'}
                        label={recovery.robotArrived ? t('Arrived') : t('En Route')}
                        tone={recovery.robotArrived ? 'success' : 'info'}
                        size="sm"
                      />
                    </View>

                    <Text variant="body" color="textSecondary">
                      {recovery.robotArrived
                        ? t('{robot} waits at {point}. Bring all {count} container(s) there, move them onto it, scan every container barcode below, then confirm the transfer.', {
                          count: recovery.containers.length,
                          robot: rescueRobotCode,
                          point: endpointLabelFor(recovery.recoveryEndpointId, t('the transfer point')),
                        })
                        : t('{robot} is moving to {point}. Wait for arrival before transferring and confirming the payload.', {
                          robot: rescueRobotCode,
                          point: endpointLabelFor(recovery.recoveryEndpointId),
                        })}
                    </Text>

                    {recovery.robotArrived ? (
                      <>
                        <BarcodeScanField
                          value={manualCode}
                          onChangeText={(text) => {
                            setManualCode(text);
                            if (scanError) setScanError(null);
                          }}
                          onSubmit={() => {
                            triggerHaptic('tap');
                            applyRecoveryScan(manualCode, 'transfer');
                          }}
                          onOpenScanner={() => openContainerScanner('transfer')}
                          error={scanError}
                          disabled={!!busy}
                        />

                        <TextField
                          label="Transfer Note (Optional)"
                          value={note}
                          onChangeText={setNote}
                          placeholder="Record physical transfer details if needed"
                          maxLength={500}
                          editable={!busy}
                        />

                        {recovery.buttonArmed ? (
                          <View style={styles.noticeInfo}>
                            <Text variant="caption" color="infoText">
                              {t('Rescue robot button armed — press the button on {robot} to finalize transfer (custody stays on source robot until confirmed).', {
                                robot: rescueRobotCode,
                              })}
                            </Text>
                          </View>
                        ) : null}

                        <View style={styles.actionRow}>
                          {canArmButton ? (
                            <Button
                              title={t('Arm Rescue Robot Button ({done}/{total})', {
                                done: transferProgress.done,
                                total: transferProgress.total,
                              })}
                              variant="secondary"
                              size="md"
                              loading={busy === 'arm_button'}
                              disabled={!!busy || !transferProgress.complete || !recovery.toRobotId}
                              onPress={() => {
                                if (!recovery.toRobotId) return;
                                const targetId = recovery.toRobotId;
                                void runRecoveryMutation('arm_button', () =>
                                  armRecoveryTransferButton(
                                    job.id,
                                    recovery.id,
                                    recovery.version,
                                    targetId,
                                    transferProgress.scans,
                                    note,
                                  ),
                                );
                              }}
                              style={styles.flexBtn}
                            />
                          ) : null}
                          <Button
                            title={t('Confirm Payload Transfer ({done}/{total})', {
                              done: transferProgress.done,
                              total: transferProgress.total,
                            })}
                            variant="primary"
                            size="md"
                            loading={busy === 'confirm'}
                            disabled={!!busy || !canConfirm || !transferProgress.complete}
                            onPress={() => {
                              void handleConfirmTransfer();
                            }}
                            style={styles.flexBtn}
                          />
                        </View>
                      </>
                    ) : null}

                  </Card>
                ) : null}
              </>
            )}
          </View>
        )}
        </ScrollView>
      </KeyboardAvoidingView>

      <Scanner
        visible={scannerOpen && placeScannerMode === null}
        onClose={() => {
          setScannerOpen(false);
          setScannerMode(null);
        }}
        expect={['CONTAINER']}
        continuous={!currentScannerProgress.complete}
        title="Scan Recovery Containers"
        manualLabel="Container Barcode"
        onScanResult={(barcode) => applyRecoveryScan(barcode, currentScannerMode)}
      />

      <Scanner
        visible={placeScannerMode !== null && !scannerOpen}
        onClose={() => setPlaceScannerMode(null)}
        expect={['LOCATION']}
        title={placeScannerMode === 'storage' ? 'Scan Shelf Label' : 'Scan Destination Label'}
        manualLabel={placeScannerMode === 'storage' ? 'Shelf Label' : 'Destination Label'}
        onScanResult={(barcode) => {
          const clean = barcode.trim();
          if (clean) {
            triggerHaptic('success');
            setPlaceCode(clean);
            setPlaceScannerMode(null);
          }
        }}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    keyboardBody: {
      flex: 1,
    },
    refreshBtn: {
      width: 44,
      height: 44,
      borderRadius: radii.sm,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pressed: {
      opacity: 0.72,
    },
    scrollContent: {
      padding: 16,
      gap: 14,
    },
    loadingState: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 48,
      gap: 10,
    },
    stack: {
      gap: 14,
    },
    stepperRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingRight: 16,
    },
    stepperPill: {
      minHeight: 32,
      paddingHorizontal: 10,
      borderRadius: radii.pill,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    stepperPillActive: {
      borderColor: colors.darkAction,
      backgroundColor: colors.darkAction,
    },
    stepperPillDone: {
      borderColor: colors.successBorder,
      backgroundColor: colors.successBg,
    },
    secondaryDispositionGroup: {
      gap: 8,
      paddingTop: 10,
      marginTop: 4,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
    },
    rowBetween: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    rowBetweenWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
    },
    inlineLoadingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 8,
    },
    iconRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexShrink: 1,
    },
    flexText: {
      flex: 1,
      minWidth: 0,
    },
    monoText: {
      fontFamily: typography.fontMono,
      fontWeight: '700',
    },
    diagRow: {
      flexDirection: 'row',
      gap: 10,
    },
    diagCard: {
      flex: 1,
      padding: 10,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      gap: 4,
    },
    endpointSummary: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingTop: 4,
    },
    noticeDanger: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    noticeWarn: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.warningBorder,
      backgroundColor: colors.warningBg,
    },
    noticeInfo: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.infoBorder,
      backgroundColor: colors.infoBg,
    },
    manifestRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingVertical: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
    },
    manifestLeft: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    pickerList: {
      gap: 8,
    },
    pickerOption: {
      minHeight: 48,
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      gap: 4,
    },
    pickerOptionSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primaryLight,
    },
    pickerOptionDisabled: {
      opacity: 0.65,
    },
    endpointGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    endpointChip: {
      minHeight: 44,
      minWidth: 108,
      flexGrow: 1,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      justifyContent: 'center',
      gap: 2,
    },
    scanRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 8,
    },
    actionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    flexBtn: {
      flexGrow: 1,
      minWidth: 132,
    },
    actionStack: {
      gap: 10,
    },
    completedHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 12,
    },
    completedBadge: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: colors.successBg,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    receiptBox: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      gap: 8,
    },
    receiptRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
  });
