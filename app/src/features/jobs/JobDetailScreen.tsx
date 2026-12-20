import { useAuth } from '../auth/authContext';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  Clock,
  Lock,
  Maximize2,
  MoreVertical,
  PauseCircle,
  RefreshCw,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { dockReservedSpace, useTopInset } from '../../shared/theme/layout';
import { toast } from '../../shared/context/ToastContext';
import { triggerHaptic } from '../../shared/utils/haptics';
import { Button, Card, CurvedArrowLeft, CurvedArrowRight, EmptyState, ReasonSheet, StatusPill, Text } from '../../shared/ui';
import { JobContainersCard, JobOverviewCard, JobStepsAccordion, ReportProblemCard } from './JobDetailParts';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AppJobItem,
  EMPTY_JOB,
  extractJobCancelReason,
  formatDispatchErrorMessage,
  formatHistoryDateHeader,
  formatJobClockTime,
  formatJobFailureReason,
  formatPlaceDisplayName,
  humanizeProblemCode,
  isStopStateInFlight,
  isTerminalJobStatus,
  isUncertainCommandError,
  mapJobDetailToAppJobItem,
  stopStatePresentation,
  submitIssueAndOptionalPause,
} from './jobData';
import { VerifyModal } from './VerifyModal';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { HandoverActionsCard } from './HandoverActionsCard';
import { HandoverStopCard } from './HandoverStopCard';
import { isWaitingForHandoverOffer, shouldUseLegacyStepHandover } from './handoverData';
import { JobIssuesCard } from './JobIssuesCard';
import { formatWorkflowDisplayName } from '../transport/dispatchData';
import { canAccessRobot, ROLES, sessionIs } from '../../shared/auth/roles';
import { IncidentCategory, IssueReportingModal, type IssueSubmitInput } from '../monitoring/IssueReportingModal';
import {
  getJobAction,
  getJobDetail,
  getRobot,
  getRobotStopState,
  getUserErrorMessage,
  isJobActionAllowed,
  listHandoverStops,
  listIssues,
  mobileCapabilities,
  pauseJob,
  reportTaskProblem,
  resumeJob,
  startJob,
  requestPayloadRecovery,
} from '../../shared/api';
import { localizeServerMessage, t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import type { JobDetailResponse } from '../../shared/types/contracts';
import { useRealtime } from '../../shared/realtime/RealtimeContext';
import { useRobotLive } from '../../shared/realtime/telemetryStore';
import { InspectionSheet } from '../scan/ScanScreen';
import { createJobRefresh } from './jobRefresh';
import { displayCode } from '../../shared/displayCode';

export function JobDetailScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { navigate, replace, goBack, params } = useNavigation();
  const queryClient = useQueryClient();
  const topInset = useTopInset();
  const insets = useSafeAreaInsets();
  const { language } = useLanguage();
  const { session } = useAuth();
  const [isLoadingJob, setIsLoadingJob] = useState(true);
  const [jobError, setJobError] = useState<string | null>(null);
  const [jobRefreshError, setJobRefreshError] = useState<string | null>(null);
  const { lastJobUpdate, lastHandoverStopsChange, lastTrafficUpdate, robotConnectivity } = useRealtime();
  const places = usePlaceDirectory();

  const initialModal = params?.modal;
  const isInitialVerify =
    initialModal === 'verify' || initialModal === 'handover' || initialModal === 'mismatch';
  const isInitialMismatch = initialModal === 'mismatch';
  const isInitialIssue = initialModal === 'issue' || initialModal === 'exception';

  const [isVerifyOpen, setIsVerifyOpen] = useState(isInitialVerify);
  const [verificationStepId, setVerificationStepId] = useState<string | null>(null);
  const [isMismatch, setIsMismatch] = useState(isInitialMismatch);
  const [isIssueOpen, setIsIssueOpen] = useState(isInitialIssue);
  const [isRequestingRecovery, setIsRequestingRecovery] = useState(false);
  const initialCategoryParam =
    typeof params?.category === 'string' ? (params.category as IncidentCategory) : undefined;
  const initialContainerParam =
    typeof params?.containerId === 'string' ? params.containerId : undefined;
  const [issueModalCategory, setIssueModalCategory] = useState<IncidentCategory | undefined>(initialCategoryParam);
  const [issueModalContainerId, setIssueModalContainerId] = useState<string | undefined>(initialContainerParam);
  const [showMenu, setShowMenu] = useState(false);

  useEffect(() => {
    if (!showMenu || Platform.OS === 'web') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      setShowMenu(false);
      return true;
    });
    return () => back.remove();
  }, [showMenu]);
  const [showFullJobNo, setShowFullJobNo] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [showOtherContainers, setShowOtherContainers] = useState(false);
  const [isStartingJob, setIsStartingJob] = useState(false);
  const [pauseSheetOpen, setPauseSheetOpen] = useState(false);
  const [pauseNotice, setPauseNotice] = useState<string | null>(null);
  const [bottomConsoleHeight, setBottomConsoleHeight] = useState(110);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);

  const jobId = params?.jobId || '';
  const [job, setJob] = useState<AppJobItem>(EMPTY_JOB);
  const [jobReader] = useState(() => createJobRefresh<JobDetailResponse>());
  const activeJobId = useRef(jobId);
  activeJobId.current = jobId;
  const refreshJob = useCallback(() => jobReader.read(jobId, () => getJobDetail(jobId), detail => {
      if (activeJobId.current === jobId) {
        setJob(mapJobDetailToAppJobItem(detail, session?.id));
        setJobError(null); setJobRefreshError(null);
      }
    }, error => {
      if (activeJobId.current === jobId) {
        setJobRefreshError(error instanceof Error ? error.message : 'Job could not be refreshed.');
      }
    }), [jobId, session?.id, jobReader]);

  useEffect(() => {
    if (!isInitialVerify && !isInitialIssue) return;
    if (isInitialVerify) {
      setIsVerifyOpen(true);
      setIsMismatch(isInitialMismatch);
    }
    if (isInitialIssue) {
      setIsIssueOpen(true);
      setIssueModalCategory(initialCategoryParam);
      setIssueModalContainerId(initialContainerParam);
    }
    // Consume one-shot modal params so returning from child screens (e.g. Live Map) does not reopen the modal.
    if (jobId) {
      replace('job_detail', { jobId });
    }
  }, [jobId, isInitialVerify, isInitialMismatch, isInitialIssue, initialCategoryParam, initialContainerParam, replace]);

  useEffect(() => {
    let isMounted = true;
    setIsLoadingJob(true); setJobError(null); setJobRefreshError(null); setJob(EMPTY_JOB);
    setShowFullJobNo(false); setVerificationStepId(null);
    setPauseSheetOpen(false); setPauseNotice(null);
    setInspecting(null); setShowMenu(false); setShowOtherContainers(false);
    if (!jobId) { setJobError('No job was selected.'); setIsLoadingJob(false); return; }
    const initialRequestVersion = jobReader.version + 1;
    refreshJob()
      .catch((err) => {
        if (isMounted && initialRequestVersion === jobReader.version) {
          setJobError(getUserErrorMessage(err, 'Job could not be loaded.'));
        }
      })
    .finally(() => { if (isMounted) setIsLoadingJob(false); });
    return () => { isMounted = false; jobReader.invalidate(); };
  }, [jobId, refreshJob]);

  const isTerminalPollStop = Boolean(job.id && isTerminalJobStatus(job.status));
  useEffect(() => {
    if (!jobId || isTerminalPollStop) return;
    const poll = setInterval(() => {
      if (AppState.currentState !== 'background') void refreshJob().catch(() => {});
    }, 5000);
    return () => clearInterval(poll);
  }, [jobId, isTerminalPollStop, refreshJob]);

  const canOperate = sessionIs(session, ROLES.adminOrStaff);
  const canReadIssues = sessionIs(session, ROLES.everyone);
  const canCreateIssues = sessionIs(session, ROLES.everyone);
  const canManageIssues = sessionIs(session, ROLES.adminOrTechnician);
  const stopsQuery = useQuery({
    queryKey: ['handover-stops', session?.id],
    queryFn: ({ signal }) => listHandoverStops({ signal }),
    enabled: Boolean(session?.id && canOperate && job.id && job.status === 'RUNNING'),
    refetchInterval: 5_000,
  });
  const { refetch: refetchStops } = stopsQuery;
  const activeStop = stopsQuery.data?.find(item => item.jobId === job.id);
  const allowLegacyStepHandover = shouldUseLegacyStepHandover(job, activeStop);
  const waitingForHandoverOffer = isWaitingForHandoverOffer(job, activeStop);
  const modalSlot = useModalSlot<'verify' | 'issue'>(
    isIssueOpen ? 'issue' : isVerifyOpen && allowLegacyStepHandover ? 'verify' : null,
  );
  const issuesQuery = useQuery({
    queryKey: ['job-issues', session?.id, job.id],
    queryFn: ({ signal }) => listIssues({ jobId: job.id }, signal),
    enabled: Boolean(session?.id && canReadIssues && job.id),
    refetchInterval: 10_000,
  });
  const { refetch: refetchIssues } = issuesQuery;

  useEffect(() => {
    if (
      lastJobUpdate &&
      (lastJobUpdate.jobId === jobId ||
        lastJobUpdate.jobNo === jobId ||
        lastJobUpdate.jobId === job.id ||
        lastJobUpdate.jobNo === job.jobNo)
    ) {
      refreshJob()
        .catch((err) => {
          console.warn('Failed to refetch job detail on realtime jobUpdated:', err);
        });
      if (canOperate) void refetchStops();
      if (canReadIssues) void refetchIssues();
    }
  }, [lastJobUpdate, jobId, job.id, job.jobNo, canOperate, canReadIssues, refreshJob, refetchStops, refetchIssues]);

  // A traffic grant / wait / release for this job (trafficUpdated): its waiting reason and progress changed.
  useEffect(() => {
    if (lastTrafficUpdate?.jobId && (lastTrafficUpdate.jobId === jobId || lastTrafficUpdate.jobId === job.id)) {
      refreshJob().catch(() => {});
    }
  }, [lastTrafficUpdate, jobId, job.id, refreshJob]);

  useEffect(() => {
    if (
      canOperate
      && lastHandoverStopsChange?.jobId
      && (lastHandoverStopsChange.jobId === jobId || lastHandoverStopsChange.jobId === job.id)
    ) {
      void refetchStops();
      void refreshJob().catch(() => {});
    }
  }, [lastHandoverStopsChange, canOperate, jobId, job.id, refetchStops, refreshJob]);

  useEffect(() => {
    if (isVerifyOpen && !verificationStepId && job.activeStepId) setVerificationStepId(job.activeStepId);
  }, [isVerifyOpen, verificationStepId, job.activeStepId]);

  const targetContainers =
    job.containers?.filter((c) => c.action === 'UNLOAD' || c.action === 'PICKUP') || [];
  const otherContainers =
    job.containers?.filter((c) => c.action !== 'UNLOAD' && c.action !== 'PICKUP') || [];
  const primaryTarget = job.containers?.find((c) => c.isTarget) || targetContainers[0] || job.containers?.[0];

  const [targetContainer, setTargetContainer] = useState(primaryTarget?.code || '');

  const isWaiting = Boolean(job.hasWaitingHandover);
  const isCreated = job.status === 'CREATED';
  const isQueued = job.status === 'QUEUED';
  const isQueuedOrCreated = isCreated || isQueued;
  const isEnRoute = job.status === 'RUNNING' && !isWaiting;
  const isTerminal = isTerminalJobStatus(job.status);
  const hasAssignedRobot = Boolean(job.assignedRobotId || (job.robot && job.robot !== 'Unassigned'));
  const canShowMap = job.status !== 'CANCELLED' || hasAssignedRobot;
  const cancelReason = job.status === 'CANCELLED' ? extractJobCancelReason(job) : null;
  const verificationTask = job.tasks.find(task => task.steps.some(step => step.id === verificationStepId));
  const verificationStep = verificationTask?.steps.find(step => step.id === verificationStepId);
  const verificationContainerId = verificationStep?.resolvedInputs?.containerId || verificationTask?.contextValues?.containerId;
  const verificationContainer = job.containers.find(container => container.containerId === verificationContainerId);
  const activeTask = job.tasks.find(task => task.steps.some(step => step.id === job.activeStepId));
  const activeStep = activeTask?.steps.find(step => step.id === job.activeStepId);
  const activeContainerRaw = activeStep?.resolvedInputs?.containerId || activeTask?.contextValues?.containerId;
  const activeContainerId = typeof activeContainerRaw === 'string' ? activeContainerRaw : undefined;
  // Quality inspection is its own step (Passed / Failed with what is wrong), not a handover: it never opens Verify.
  const inspectionStep = activeStep?.operationCode === 'INSPECTION_CONFIRM' && activeStep.status === 'WAITING' ? activeStep : null;
  const passedIds = new Set(
    (Array.isArray(inspectionStep?.outputValues?.inspectionPassed) ? inspectionStep!.outputValues!.inspectionPassed as { containerId?: string }[] : [])
      .map(entry => entry?.containerId).filter((id): id is string => typeof id === 'string'),
  );
  const inspectable = inspectionStep
    ? (job.containers ?? []).filter(container => container.containerId && container.status === 'ONBOARD' && !passedIds.has(container.containerId))
    : [];
  const [inspecting, setInspecting] = useState<{ id: string; barcode: string } | null>(null);
  const activeContainer = job.containers.find(container => container.containerId === activeContainerId);
  const issueModalContainers = useMemo(
    () => job.containers
      .filter((c): c is typeof c & { containerId: string } => Boolean(c.containerId))
      .map(c => ({ containerId: c.containerId, code: c.code })),
    [job.containers],
  );

  useEffect(() => {
    setTargetContainer(primaryTarget?.code || '');
  }, [job.id, primaryTarget?.code]);

  const invalidateJobLists = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['handover-stops', session?.id] });
    void queryClient.invalidateQueries({ queryKey: ['handover-stops-mine'] });
  }, [queryClient, session?.id]);

  const handleStartJob = async () => {
    if (isStartingJob) return;
    setIsStartingJob(true);
    try {
      const updated = await startJob(job.id);
      if (!updated) throw new Error('Job could not be started');
      if (activeJobId.current !== job.id) return;
      jobReader.invalidate();
      const started = mapJobDetailToAppJobItem(updated, session?.id);
      setJob(started);
      invalidateJobLists();
      const assigned = started.robot && started.robot !== 'Unassigned' ? started.robot : undefined;
      toast.success(
        assigned
          ? t('{job} started on {robot}.', { job: displayCode(started.jobNo), robot: assigned })
          : t('{job} is waiting for a free robot.', { job: displayCode(started.jobNo) }),
      );
    } catch (err: unknown) {
      if (activeJobId.current === job.id) {
        const msg = getUserErrorMessage(err, 'Failed to start job');
        toast.error(formatDispatchErrorMessage(msg, t));
      }
    } finally {
      setIsStartingJob(false);
    }
  };

  const canReadAssignedRobot = canAccessRobot(session, job.assignedRobotId);

  // The robot: name and last known state from the API, speed / battery / online from the live hub when it reports.
  const robotQuery = useQuery({
    queryKey: ['job-robot', job.assignedRobotId],
    queryFn: () => getRobot(job.assignedRobotId!),
    enabled: Boolean(job.assignedRobotId && canReadAssignedRobot),
    refetchInterval: 15_000,
  });
  const stopStateQuery = useQuery({
    queryKey: ['robot-stop-state', job.assignedRobotId],
    queryFn: ({ signal }) => getRobotStopState(job.assignedRobotId!, signal),
    enabled: Boolean(job.assignedRobotId && canReadAssignedRobot && (job.status === 'PAUSED' || pauseNotice)),
    refetchInterval: q => isStopStateInFlight(q.state.data?.state) ? 2_000 : job.status === 'PAUSED' ? 5_000 : false,
    retry: false,
  });
  const refetchStopState = useCallback(() => {
    if (job.assignedRobotId && canReadAssignedRobot) {
      void stopStateQuery.refetch();
    }
  }, [job.assignedRobotId, canReadAssignedRobot, stopStateQuery]);
  const handlePullRefresh = useCallback(async () => {
    triggerHaptic('tap');
    setIsPullRefreshing(true);
    try {
      const tasks: Promise<unknown>[] = [refreshJob().catch(() => {})];
      if (job.assignedRobotId && canReadAssignedRobot) tasks.push(robotQuery.refetch());
      if (canOperate && job.id && job.status === 'RUNNING') tasks.push(refetchStops());
      if (canReadIssues && job.id) tasks.push(refetchIssues());
      if (job.assignedRobotId && canReadAssignedRobot && (job.status === 'PAUSED' || Boolean(pauseNotice))) {
        tasks.push(stopStateQuery.refetch());
      }
      await Promise.all(tasks);
    } finally {
      setIsPullRefreshing(false);
    }
  }, [
    canOperate,
    canReadAssignedRobot,
    canReadIssues,
    job.assignedRobotId,
    job.id,
    job.status,
    pauseNotice,
    refetchIssues,
    refetchStops,
    refreshJob,
    robotQuery,
    stopStateQuery,
  ]);
  const startAction = getJobAction(job, 'START');
  const resumeAction = getJobAction(job, 'RESUME');
  const canStart = canOperate && isJobActionAllowed(job, 'START', true);
  const canPause = mobileCapabilities.pauseJob && sessionIs(session, ROLES.everyone) && isJobActionAllowed(job, 'PAUSE', job.status === 'RUNNING');
  const canResume = canOperate && isJobActionAllowed(job, 'RESUME', true);
  // The robot failed: only an Administrator lets the Job go on; Staff report the fault instead (server rule).
  const robotFault = resumeAction?.reason === 'resume_robot_fault_admin_only';
  const reportRobotFault = () => {
    setIssueModalCategory('ROBOT_FAULT');
    setIsIssueOpen(true);
  };
  const ACTION_REASON_FALLBACK: Record<string, string> = {
    forbidden: 'You do not have permission for this action.',
    job_pause_owner_required: 'Only the person who paused this job or an Administrator can resume it.',
    payload_recovery_required: 'Payload recovery is required before this job can continue.',
    job_not_startable: 'This job cannot be started in its current state.',
    job_not_resumable: 'This job cannot be resumed in its current state.',
    job_outside_staff_warehouse: 'This job belongs to another warehouse.',
    staff_warehouse_unavailable: 'No published map is active for your warehouse.',
    robot_offline: 'The assigned robot is offline.',
    robot_motion_held: 'Robot motion is held. Resume robot motion first.',
  };
  const actionReasonText = (code?: string | null) => {
    if (!code) return null;
    const fallback = ACTION_REASON_FALLBACK[code] ?? humanizeProblemCode(code);
    return localizeServerMessage(code, fallback);
  };
  const robotCode = robotQuery.data?.code ?? (job.robot !== 'Unassigned' ? job.robot : undefined);
  const live = useRobotLive(robotCode);
  const connectivity = robotCode ? robotConnectivity[robotCode] : undefined;
  const liveOnline = connectivity ? connectivity.isOnline : robotQuery.data ? robotQuery.data.isOnline : null;
  const liveSpeed = typeof live?.linearVelocity === 'number' ? live.linearVelocity
    : typeof robotQuery.data?.linearVelocity === 'number' ? robotQuery.data.linearVelocity : null;
  const liveBattery = typeof live?.batteryPercent === 'number' ? live.batteryPercent : robotQuery.data?.batteryPercent ?? null;

  const prevJobStatusRef = useRef<{ id: string; status: string } | null>(null);
  useEffect(() => {
    if (!job.id) return;
    const prev = prevJobStatusRef.current;
    if (prev && prev.id === job.id && !isTerminalJobStatus(prev.status as typeof job.status) && job.status === 'COMPLETED') {
      triggerHaptic('success');
    }
    prevJobStatusRef.current = { id: job.id, status: job.status };
  }, [job.id, job.status]);

  const handlePauseJob = async (reason: string) => {
    try {
      const updated = await pauseJob(job.id, reason);
      if (activeJobId.current !== job.id) return;
      jobReader.invalidate();
      setJob(mapJobDetailToAppJobItem(updated, session?.id));
      invalidateJobLists();
      setPauseSheetOpen(false);
      setPauseNotice(null);
      refetchStopState();
      toast.success('Job paused. Checking robot stop state.');
    } catch (error: unknown) {
      if (activeJobId.current === job.id && isUncertainCommandError(error)) {
        setPauseNotice(t('The pause result could not be confirmed. Refresh the job and robot stop state before retrying.'));
        void refreshJob().catch(() => {});
        refetchStopState();
      }
      throw new Error(getUserErrorMessage(error, 'Job could not be paused.'));
    }
  };
  const canOperateRecovery =
    sessionIs(session, ROLES.staffOrTechnician) &&
    (session?.role !== 'TECHNICIAN' || !job.assignedRobotId || canReadAssignedRobot);
  /** The robot cannot go on with its cargo: open a payload recovery (a technician assesses it first), then go there. */
  const handleRequestRecovery = async () => {
    if (!job || isRequestingRecovery) return;
    setIsRequestingRecovery(true);
    try {
      await requestPayloadRecovery(job.id, 'Requested from the mobile app');
      invalidateJobLists();
      if (activeJobId.current === job.id) {
        navigate('payload_recovery', { jobId: job.id });
      }
    } catch (failure) {
      if (activeJobId.current === job.id) {
        toast.error(getUserErrorMessage(failure, t('The payload recovery could not be requested.')));
      }
    } finally {
      setIsRequestingRecovery(false);
    }
  };

  const handleResumeJob = async () => {
    if (isStartingJob) return;
    setIsStartingJob(true);
    try {
      const updated = await resumeJob(job.id);
      if (activeJobId.current !== job.id) return;
      jobReader.invalidate();
      setJob(mapJobDetailToAppJobItem(updated, session?.id));
      invalidateJobLists();
      setPauseNotice(null);
      refetchStopState();
      toast.success('Job resumed.');
    } catch (error: unknown) {
      if (activeJobId.current === job.id) toast.error(getUserErrorMessage(error, 'Job could not be resumed.'));
    } finally { setIsStartingJob(false); }
  };

  const handleOpenVerify = (containerCode?: string) => {
    triggerHaptic('tap');
    if (!job.activeStepId || !isWaiting || !allowLegacyStepHandover) return;
    setVerificationStepId(job.activeStepId);
    if (containerCode) setTargetContainer(containerCode);
    setIsVerifyOpen(true);
  };

  const handleVerifySuccess = (
    _scannedCode: string,
    updatedJob?: JobDetailResponse | null,
    _outcome: 'verified' | 'failed' = 'verified',
  ) => {
    setIsVerifyOpen(false);
    if (updatedJob) { jobReader.invalidate(); setJob(mapJobDetailToAppJobItem(updatedJob, session?.id)); }
    invalidateJobLists();
    void refreshJob().catch(() => {});
  };

  const handleIssueSubmit = async (input: IssueSubmitInput) => {
    const description = input.notes.trim() || humanizeProblemCode(input.category);
    const targetContainerId = input.containerId ?? activeContainerId;
    const stepIdForIssue = targetContainerId === activeContainerId ? job.activeStepId : undefined;
    const outcome = await submitIssueAndOptionalPause({
      existingIssue: input.existingIssue,
      createIssue: () => reportTaskProblem(
        job.activeTaskId,
        { reason: input.category, note: description },
        stepIdForIssue,
        {
          jobId: job.id,
          containerId: targetContainerId,
          robotId: canReadAssignedRobot ? job.assignedRobotId : undefined,
        },
      ),
      pauseJob: input.pauseJob ? () => pauseJob(job.id, description.slice(0, 500)) : undefined,
    });
    if (canReadIssues) void refetchIssues();
    if (canOperate) void refetchStops();
    if (outcome.pausedJob && activeJobId.current === job.id) {
      jobReader.invalidate();
      setJob(mapJobDetailToAppJobItem(outcome.pausedJob, session?.id));
      invalidateJobLists();
      setPauseNotice(null);
      refetchStopState();
      toast.success(t('Issue {code} recorded and job paused.', { code: outcome.issue.code }));
    } else if (outcome.pauseError && outcome.pauseUncertain && activeJobId.current === job.id) {
      setPauseNotice(t('The pause result could not be confirmed. Refresh the job and robot stop state before retrying.'));
      void refreshJob().catch(() => {});
      refetchStopState();
    } else if (!outcome.pauseError) {
      toast.success(t('Issue {code} recorded. Robot state has not been changed.', { code: outcome.issue.code }));
    }
    return outcome;
  };

  if (isLoadingJob || jobError || !job.id) {
    return (
      <View style={styles.root}>
        <SubScreenHeader title="Job Details" onBack={goBack} />
        <View style={styles.emptyCenter}>
          <EmptyState
            tone={jobError ? 'danger' : 'neutral'}
            icon={jobError ? AlertTriangle : undefined}
            title={isLoadingJob ? 'Loading Job…' : 'Job Unavailable'}
            message={jobError ?? undefined}
            actionTitle={isLoadingJob ? undefined : jobId ? 'Retry' : 'Back'}
            actionVariant={jobId ? 'primary' : 'secondary'}
            onAction={
              isLoadingJob
                ? undefined
                : jobId
                  ? () => {
                      setIsLoadingJob(true);
                      setJobError(null);
                      refreshJob()
                        .catch((err) => {
                          if (activeJobId.current === jobId) {
                            setJobError(getUserErrorMessage(err, 'Job could not be loaded.'));
                          }
                        })
                        .finally(() => {
                          if (activeJobId.current === jobId) setIsLoadingJob(false);
                        });
                    }
                  : goBack
            }
          />
        </View>
      </View>
    );
  }

  const isActivelyScanningHandover = Boolean(
    job.status === 'RUNNING' && activeStop && activeStop.beganAt && activeStop.claimedBy === session?.id,
  );
  const hasMenuItems = canShowMap || canPause || !isTerminal;
  const hasInspectionInline = Boolean(inspectionStep && canOperate && !isQueuedOrCreated && job.status === 'RUNNING');
  const showBottomConsole =
    !isTerminal &&
    !isActivelyScanningHandover &&
    !hasInspectionInline &&
    Boolean(
      job.status === 'RECOVERY_REQUIRED' ||
      robotFault ||
      canOperate ||
      (isQueuedOrCreated && canStart) ||
      ((job.status === 'PAUSED' || job.status === 'REASSIGNING') && canResume),
    );
  const hasOnboardCargo = (job.containers ?? []).some(container => container.status === 'ONBOARD');
  const liveMapRobotParam = hasAssignedRobot && job.robot && job.robot !== 'Unassigned' ? job.robot : undefined;
  const activeStopEndpointCode = activeStop
    ? job.tasks.find((task) => task.id === activeStop.id)?.endpointCode
    : undefined;
  const activeStopPlaceName = activeStop
    ? places.name(activeStop.endpointId, '') ||
      (activeStopEndpointCode ? formatPlaceDisplayName(places, activeStopEndpointCode, t('Handover Stop')) : t('Handover Stop'))
    : t('Handover Stop');

  return (
    <View style={styles.root}>
      {/* Top Navigation Bar */}
      <View style={[styles.header, { paddingTop: topInset + 8 }]} onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}>
        <Pressable
          onPress={goBack}
          hitSlop={6}
          style={({ pressed }) => [styles.backBtn, pressed && styles.backBtnPressed]}
          accessibilityRole="button"
          accessibilityLabel="Back to jobs"
        >
          <CurvedArrowLeft size={20} color={colors.textPrimary} />
        </Pressable>

        <View style={styles.headerTitleCol}>
          <Pressable
            onPress={() => setShowFullJobNo(value => !value)}
            accessibilityRole="button"
            accessibilityLabel={`Job ${displayCode(job.jobNo)}`}
            accessibilityHint="Tap to show or collapse the full job number"
            accessibilityState={{ expanded: showFullJobNo }}
            style={styles.headerTitleTarget}
          >
            <Text variant="headline" display="bold" style={styles.jobIdText} numberOfLines={showFullJobNo ? undefined : 1} ellipsizeMode="middle">
              {displayCode(job.jobNo)}
            </Text>
            <Text variant="caption" color={colors.textSecondary} numberOfLines={1}>
              {t(formatWorkflowDisplayName(job.workflowName, job.workflowCode))}
            </Text>
          </Pressable>
        </View>

        {hasMenuItems ? (
          <Pressable
            onPress={() => setShowMenu((prev) => !prev)}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.btnPressed]}
            accessibilityRole="button"
            accessibilityLabel={t('More options')}
          >
            <MoreVertical size={18} color={colors.foregroundStrong} />
          </Pressable>
        ) : (
          <View style={styles.headerSpacer} />
        )}
      </View>

      {/* Context Menu Dropdown */}
      {showMenu && (
        <>
          <Pressable style={styles.menuDismiss} onPress={() => setShowMenu(false)} />
          <View style={[styles.menuDropdown, { top: headerHeight + 4 }]}>
            {canShowMap ? (
              <Pressable
                style={styles.menuItem}
                onPress={() => {
                  setShowMenu(false);
                  navigate('live_map', { jobId: job.id, robotId: liveMapRobotParam });
                }}
              >
                <Maximize2 size={16} color={colors.primaryText} />
                <Text variant="body" style={styles.menuItemText}>
                  View on map
                </Text>
              </Pressable>
            ) : null}

            {canPause ? (
              <Pressable
                style={styles.menuItem}
                onPress={() => {
                  setShowMenu(false);
                  setPauseSheetOpen(true);
                }}
              >
                <PauseCircle size={16} color={colors.warningText} />
                <Text variant="body" color={colors.warningText} style={styles.menuItemText}>
                  Pause Job
                </Text>
              </Pressable>
            ) : null}

            {!isTerminal ? (
              <Pressable
                style={styles.menuItem}
                onPress={() => {
                  setShowMenu(false);
                  setIsIssueOpen(true);
                }}
              >
                <AlertTriangle size={16} color={colors.dangerText} />
                <Text variant="body" color={colors.dangerText} style={styles.menuItemText}>
                  Report an Issue
                </Text>
              </Pressable>
            ) : null}
          </View>
        </>
      )}

      {/* Main Content Body */}
      <KeyboardAvoidingView
        style={styles.scrollArea}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
      <ScrollView
        style={styles.scrollArea}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: showBottomConsole ? dockReservedSpace(bottomConsoleHeight) : Math.max(insets.bottom, 24) },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isPullRefreshing}
            onRefresh={() => { void handlePullRefresh(); }}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {jobRefreshError ? <View style={styles.refreshWarning} accessibilityLiveRegion="polite">
          <Text variant="body" color={colors.warningText}>Could not refresh this job. Showing the last loaded status.</Text>
          <Text variant="caption" color={colors.warningText}>{jobRefreshError}</Text>
          <Button title="Retry Refresh" variant="secondary" size="sm" onPress={() => { void refreshJob().catch(() => {}); }} />
        </View> : null}
        <JobOverviewCard
          job={job}
          places={places}
          robotName={robotQuery.data?.name ?? null}
          online={liveOnline}
          speed={liveSpeed}
          battery={liveBattery}
          charging={robotQuery.data?.status === 'CHARGING'}
          language={language}
          cancelReason={cancelReason}
          onOpenMap={() => navigate('live_map', { jobId: job.id, robotId: liveMapRobotParam })}
        />

        {(job.status === 'PAUSED' || Boolean(pauseNotice)) && (() => {
          const stopState = stopStateQuery.data;
          const stopMeta = stopStatePresentation(stopState?.state);
          const pauseDate = job.operatorPause?.pausedAt
            ? formatHistoryDateHeader(job.operatorPause.pausedAt, new Date(), language)
            : null;
          const pauseClock = formatJobClockTime(job.operatorPause?.pausedAt ?? undefined);
          const pauseTime = pauseDate && pauseClock ? `${pauseDate} · ${pauseClock}` : pauseClock;
          return (
            <Card padding="md" gap={12}>
              <Text variant="headline">
                {job.operatorPause
                  ? t('Paused By Operator')
                  : job.status === 'PAUSED'
                    ? t('Job Paused')
                    : t('Pause Status Unverified')}
              </Text>
              {job.operatorPause ? (
                <View style={{ gap: 4 }}>
                  <Text variant="body" color={colors.textPrimary}>
                    {job.operatorPause.reason ? localizeServerMessage(null, job.operatorPause.reason) : '—'}
                  </Text>
                  <Text variant="caption" color={colors.textSecondary} style={styles.tabularNums}>
                    {job.operatorPause.pausedBy === session?.id ? t('Paused by you') : t('Paused by another operator')}
                    {pauseTime ? ` · ${pauseTime}` : ''}
                  </Text>
                </View>
              ) : job.status === 'PAUSED' ? (
                <Text variant="body" color={colors.textSecondary}>
                  {formatJobFailureReason(job.failureCode, job.failureMessage) || t('Execution paused by system or workflow policy.')}
                </Text>
              ) : null}
              {pauseNotice ? (
                <View style={styles.refreshWarning}>
                  <Text variant="caption" color={colors.warningText}>{pauseNotice}</Text>
                  <Button
                    title="Refresh Job & Stop State"
                    variant="secondary"
                    size="sm"
                    onPress={() => {
                      setPauseNotice(null);
                      void refreshJob().catch(() => {});
                      refetchStopState();
                    }}
                  />
                </View>
              ) : null}
              {job.assignedRobotId && canReadAssignedRobot ? (
                <View style={styles.stopSection}>
                  <View style={styles.cardHeaderRow}>
                    <Text variant="caption" fontWeight="600" color={colors.textSecondary}>
                      Robot Motion
                    </Text>
                    <View style={styles.stopHeaderActions}>
                      {stopStateQuery.data ? (
                        <StatusPill
                          status={stopState!.state}
                          label={t(stopMeta.label)}
                          tone={stopMeta.tone}
                          size="sm"
                        />
                      ) : null}
                      {stopState && (isStopStateInFlight(stopState.state) || stopState.state === 'UNKNOWN' || stopState.state === 'REJECTED') ? (
                        <Pressable
                          onPress={() => {
                            triggerHaptic('tap');
                            void stopStateQuery.refetch();
                          }}
                          disabled={stopStateQuery.isFetching}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel="Refresh Stop State"
                          style={({ pressed }) => [styles.inlineRefreshBtn, pressed && { opacity: 0.65 }]}
                        >
                          <RefreshCw size={15} color={colors.textSecondary} />
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                  {stopStateQuery.isError ? (
                    <View style={{ gap: 8 }}>
                      <Text variant="caption" color={colors.dangerText}>Could not load robot stop state.</Text>
                      <Button title="Retry" variant="secondary" size="sm" onPress={() => { void stopStateQuery.refetch(); }} />
                    </View>
                  ) : stopState ? (
                    <>
                      {stopState.state !== 'STOPPED_VERIFIED' ? (
                        <Text variant="caption" color={colors.warningText}>
                          Robot motion stop is not yet verified. Keep clear until verified.
                        </Text>
                      ) : null}
                      {stopState.errorCode ? (
                        <Text variant="caption" color={colors.dangerText}>
                          {humanizeProblemCode(stopState.errorCode)}
                        </Text>
                      ) : null}
                    </>
                  ) : (
                    <Text variant="caption" color={colors.textSecondary}>Loading…</Text>
                  )}
                </View>
              ) : null}

              {job.status === 'PAUSED' && canOperateRecovery && hasOnboardCargo ? (
                <View style={styles.recoveryDivider}>
                  <Button
                    title="Request Payload Recovery"
                    variant="secondary"
                    size="md"
                    fullWidth
                    icon={AlertTriangle}
                    iconPosition="right"
                    loading={isRequestingRecovery}
                    disabled={isRequestingRecovery}
                    onPress={handleRequestRecovery}
                    accessibilityLabel="Request payload recovery: the robot cannot go on with its cargo"
                  />
                </View>
              ) : null}
            </Card>
          );
        })()}

        {job.status === 'RUNNING' && activeStop ? (
          <HandoverStopCard
            stop={activeStop}
            placeName={activeStopPlaceName}
            jobMeta={{
              productSummary: primaryTarget?.product && primaryTarget.product !== 'Unknown Product' ? primaryTarget.product : undefined,
              otherContainers,
            }}
            accountId={session?.id}
            canOperate={canOperate}
            onUpdated={(updated) => {
              queryClient.setQueryData<typeof stopsQuery.data>(
                ['handover-stops', session?.id],
                (prev) => (prev ? prev.map((item) => (item.id === updated.id ? updated : item)) : prev),
              );
              void refetchStops();
              void refreshJob().catch(() => {});
            }}
            onConfirmedJob={(detail) => {
              if (activeJobId.current !== job.id) return;
              jobReader.invalidate();
              setJob(mapJobDetailToAppJobItem(detail, session?.id));
              invalidateJobLists();
              void refetchStops();
              if (canReadIssues) void refetchIssues();
              void refreshJob().catch(() => {});
              toast.success('Handover stop confirmed.');
            }}
            onReportContainerProblem={(category, containerId) => {
              setIssueModalCategory(category);
              setIssueModalContainerId(containerId);
              setIsIssueOpen(true);
            }}
            onRefresh={refetchStops}
          />
        ) : null}

        {/* Legacy Focus Card only when grouped HandoverStopCard is absent */}
        {isWaiting && primaryTarget && !activeStop && allowLegacyStepHandover && (
          <Card padding="md" gap={12} style={styles.focusCard}>
            <View style={styles.focusHeader}>
              <View style={styles.focusTargetPill}>
                <Text variant="caption" style={styles.focusTargetPillText}>
                  Action Required · Handover
                </Text>
              </View>
              <Text variant="caption" color={colors.textSecondary} style={{ fontWeight: '600' }}>
                1 Container
              </Text>
            </View>

            <View style={styles.focusBody}>
              <Text variant="caption" color="foregroundStrong" style={styles.focusLabel}>
                {inspectionStep ? t('Container to Inspect')
                  : job.activeStepOperation === 'PICKUP_CONFIRM' || primaryTarget.action === 'PICKUP'
                  ? 'Container to Load (Pickup)' : 'Container to Unload (Dropoff)'}
              </Text>
              <Text variant="title" style={styles.focusBarcode}>
                {primaryTarget.code}
              </Text>
              <Text variant="bodyMedium" color={colors.textSecondary} style={{ marginTop: 2 }}>
                <Text style={styles.boldQty}>{primaryTarget.qty} Container</Text> · {primaryTarget.product}
              </Text>
              <View style={styles.focusDestinationRow}>
                <Text variant="caption" color={colors.textSecondary}>
                  At:
                </Text>
                <Text variant="caption" color={colors.textPrimary} style={{ fontWeight: '700' }}>
                  {formatPlaceDisplayName(places, activeTask?.endpointCode, formatPlaceDisplayName(places, job.destinationEndpointCode))}
                </Text>
              </View>
            </View>

            {otherContainers.length > 0 && (
              <View style={styles.otherContainersSection}>
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    setShowOtherContainers((prev) => !prev);
                  }}
                  style={styles.otherContainersHeader}
                  accessibilityRole="button"
                  accessibilityLabel="Toggle other containers"
                >
                  <View style={styles.otherContainersLeft}>
                    <Lock size={13} color={colors.textMuted} />
                    <Text variant="caption" color={colors.textSecondary} style={{ fontWeight: '600' }}>
                      {otherContainers.length === 1
                        ? t('1 other container remaining onboard')
                        : t('{count} other containers remaining onboard', { count: otherContainers.length })}
                    </Text>
                  </View>
                  <Text variant="caption" color={colors.primary} style={{ fontWeight: '600' }}>
                    {showOtherContainers ? t('Hide') : t('Show')}
                  </Text>
                </Pressable>

                {showOtherContainers && (
                  <View style={styles.otherContainersList}>
                    {otherContainers.map((item) => (
                      <View key={item.code} style={styles.otherContainerItem}>
                        <View style={{ flex: 1 }}>
                          <Text variant="caption" color={colors.textPrimary} style={styles.otherContainerCode}>
                            {item.code}
                          </Text>
                          <Text variant="caption" color={colors.textSecondary}>
                            <Text style={styles.boldQty}>{item.qty} Container</Text> · {item.product}
                          </Text>
                        </View>
                        <View style={styles.keepTag}>
                          <Lock size={10} color={colors.foregroundStrong} style={{ marginRight: 3 }} />
                          <Text variant="caption" color="foregroundStrong" style={{ fontWeight: '600' }}>
                            Keep
                          </Text>
                        </View>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            )}
          </Card>
        )}

        {waitingForHandoverOffer ? (
          <Card padding="md" gap={8}>
            <View style={styles.cardHeaderRow}>
              <Text variant="headline">{canOperate ? t('Waiting for Handover') : t('Waiting for Staff Handover')}</Text>
              <StatusPill status="WAITING" size="sm" />
            </View>
            <Text variant="body" color={colors.textSecondary}>
              {canOperate
                ? t('Waiting for this stop to open for handover. Refresh to check again.')
                : t('Warehouse staff handle cargo handover at this stop.')}
            </Text>
            {canOperate ? (
              <Button
                title="Refresh Queue"
                variant="secondary"
                size="sm"
                icon={RefreshCw}
                loading={stopsQuery.isFetching}
                onPress={() => {
                  void refetchStops();
                  void refreshJob().catch(() => {});
                }}
              />
            ) : null}
          </Card>
        ) : null}

        {/* Fallback per-step handover card only for non-grouped workflows (no activeHandoverStopId and no activeStop). */}
        {isWaiting && activeStep && allowLegacyStepHandover ? (
          <HandoverActionsCard
            key={activeStep.id}
            jobId={job.id}
            step={activeStep}
            tasks={job.tasks}
            containerId={activeContainerId}
            containerCode={displayCode(activeContainer?.code, primaryTarget?.code)}
            containerLabel={id => displayCode(job.containers.find(container => container.containerId === id)?.code)}
            accountId={session?.id}
            canOperate={canOperate}
            canTakeOver={sessionIs(session, ROLES.admin)}
            onUpdated={detail => {
              if (activeJobId.current !== job.id) return;
              jobReader.invalidate();
              setJob(mapJobDetailToAppJobItem(detail, session?.id));
              void refetchStops();
              void refreshJob().catch(() => {});
            }}
          />
        ) : null}

        {hasInspectionInline ? (
          <Card padding="md" gap={10}>
            <Text variant="headline">{t('Quality Inspection')}</Text>
            {inspectable.length ? inspectable.map((container) => (
              <Button
                key={container.containerId}
                title={t('Inspect {code}', { code: container.code })}
                variant="primary"
                size="md"
                fullWidth
                onPress={() => {
                  triggerHaptic('tap');
                  setInspecting({ id: container.containerId!, barcode: container.code });
                }}
              />
            )) : (
              <Text variant="caption" color="textSecondary">
                {t('Every container on board has been inspected.')}
              </Text>
            )}
          </Card>
        ) : null}

        {issuesQuery.data?.items?.length ? (
          <JobIssuesCard
            issues={issuesQuery.data.items}
            containerLabel={id => displayCode(job.containers.find(container => container.containerId === id)?.code)}
            canCreateIssue={canCreateIssues}
            canManageIssues={canManageIssues}
            onIssueUpdated={async () => {
              await Promise.all([
                refetchIssues(),
                ...(canOperate ? [refetchStops()] : []),
                refreshJob().catch(() => null),
              ]);
            }}
          />
        ) : null}

        <JobContainersCard
          containers={job.containers}
          places={places}
          from={formatPlaceDisplayName(places, job.sourceEndpointCode, 'Pick-up')}
          to={formatPlaceDisplayName(places, job.destinationEndpointCode, 'Drop-off')}
          tasks={job.tasks}
          jobStatus={job.status}
        />

        <JobStepsAccordion
          key={job.id}
          tasks={job.tasks}
          places={places}
          activeStepId={job.activeStepId}
          suppressedErrorMessage={cancelReason}
        />

        {!isTerminal ? <ReportProblemCard onPress={() => setIsIssueOpen(true)} /> : null}
      </ScrollView>
      </KeyboardAvoidingView>

      {/* Sticky Bottom Action Console (hidden on terminal states & active handover scan) */}
      {showBottomConsole ? (
        <View
          style={[styles.bottomConsole, { paddingBottom: Math.max(insets.bottom, 16) }]}
          onLayout={(event) => setBottomConsoleHeight(event.nativeEvent.layout.height)}
        >
          {isCreated ? (
            <Text variant="caption" color={!canStart && startAction?.reason ? colors.warningText : colors.textSecondary}>
              {!canStart && startAction?.reason
                ? actionReasonText(startAction.reason)
                : t('The system assigns an available robot when you start this Job.')}
            </Text>
          ) : null}
          {(job.status === 'PAUSED' || job.status === 'REASSIGNING') && !canResume && resumeAction?.reason ? (
            <Text variant="caption" color={colors.warningText}>
              {robotFault
                ? t('The robot stopped with an error ({code}). Only an Administrator can let this Job go on: report it.', {
                    code: t(formatJobFailureReason(job.failureCode, null) ?? humanizeProblemCode(job.failureCode ?? job.status)),
                  })
                : actionReasonText(resumeAction.reason)}
            </Text>
          ) : null}

          <View style={styles.consoleCtaRow}>
            {isQueued ? (
              <View style={styles.autoQueueBar} accessibilityLiveRegion="polite">
                <View style={styles.autoQueueIconWell}>
                  <Clock size={16} color={colors.primaryText} strokeWidth={2.1} />
                </View>
                <View style={styles.autoQueueTextCol}>
                  <Text variant="bodyMedium" display="semibold" color="textPrimary" style={styles.autoQueueTitle}>
                    Queued for Auto-Dispatch
                  </Text>
                  <Text variant="caption" color="textSecondary">
                    Starts automatically as soon as an eligible robot is free.
                  </Text>
                </View>
              </View>
            ) : isCreated ? (
              <Button
                title="Start Job"
                variant="primary"
                size="lg"
                fullWidth
                loading={isStartingJob}
                disabled={!canStart || isStartingJob}
                onPress={handleStartJob}
              />
            ) : (job.status === 'PAUSED' || job.status === 'REASSIGNING') && robotFault ? (
              <Button
                title="Report To Admin"
                variant="danger"
                size="lg"
                fullWidth
                icon={AlertTriangle}
                onPress={reportRobotFault}
              />
            ) : job.status === 'PAUSED' || job.status === 'REASSIGNING' ? (
              <Button
                title="Resume Job"
                variant="primary"
                size="lg"
                fullWidth
                loading={isStartingJob}
                disabled={!canResume || isStartingJob}
                onPress={handleResumeJob}
                icon={RefreshCw}
              />
            ) : job.status === 'RECOVERY_REQUIRED' ? (
              <Button
                title={t('Open Payload Recovery')}
                variant="danger"
                size="lg"
                fullWidth
                icon={AlertTriangle}
                iconPosition="right"
                onPress={() =>
                  navigate('payload_recovery', {
                    jobId: job.id,
                    robot: job.robot,
                    container: targetContainer,
                  })
                }
                accessibilityLabel="Initiate emergency cargo rescue"
              />
            ) : isWaiting && allowLegacyStepHandover && canOperate ? (
              <View style={styles.consoleSplitRow}>
                {canPause ? (
                  <Button
                    title="Pause"
                    variant="secondary"
                    size="md"
                    icon={PauseCircle}
                    onPress={() => setPauseSheetOpen(true)}
                  />
                ) : null}
                <Button
                  title="Verify Handover"
                  variant="primary"
                  size="md"
                  icon={CurvedArrowRight}
                  iconPosition="right"
                  onPress={() => handleOpenVerify(targetContainer)}
                  accessibilityLabel="Verify handover payload"
                  style={styles.consolePrimaryFlex}
                />
              </View>
            ) : (
              <View style={styles.consoleSplitRow}>
                {canPause && (isWaiting || isEnRoute) ? (
                  <Button
                    title="Pause"
                    variant="secondary"
                    size="md"
                    icon={PauseCircle}
                    onPress={() => setPauseSheetOpen(true)}
                  />
                ) : null}
                <Button
                  title="Track on Map"
                  variant="primary"
                  size="md"
                  icon={Maximize2}
                  iconPosition="right"
                  onPress={() => navigate('live_map', { jobId: job.id, robotId: liveMapRobotParam })}
                  accessibilityLabel="View live AMR tracking"
                  style={styles.consolePrimaryFlex}
                />
              </View>
            )}
          </View>
        </View>
      ) : null}

      {inspecting && inspectionStep ? <InspectionSheet task={{ stepId: inspectionStep.id, jobNo: displayCode(job.jobNo) }} container={inspecting}
        onClose={() => setInspecting(null)} onDone={() => { setInspecting(null); jobReader.invalidate(); invalidateJobLists(); void refreshJob().catch(() => {}); }} /> : null}

      {/* Verification Modal Sheet */}
      <VerifyModal
        visible={modalSlot.active === 'verify'}
        onDismiss={modalSlot.notifyDismissed}
        targetContainer={verificationContainer?.code || targetContainer}
        targetContainerId={verificationContainer?.containerId}
        jobStepId={verificationStepId || undefined}
        step={verificationStep}
        jobStatus={job.status}
        robotCode={job.robot}
        location={formatPlaceDisplayName(places, verificationTask?.endpointCode, 'Unknown Location')}
        targetShelf={formatPlaceDisplayName(places, verificationTask?.endpointCode, 'Unknown Destination')}
        initialMismatch={isMismatch}
        onClose={() => setIsVerifyOpen(false)}
        onSuccess={handleVerifySuccess}
        onRefreshJob={refreshJob}
        onReportIssue={(mismatch) => {
          setIsVerifyOpen(false);
          if (mismatch) {
            setIssueModalCategory('WRONG_CONTAINER');
            setIssueModalContainerId(verificationContainer?.containerId);
          }
          setIsIssueOpen(true);
        }}
      />

      {/* Issue Reporting Modal */}
      <IssueReportingModal
        visible={modalSlot.active === 'issue'}
        onDismiss={modalSlot.notifyDismissed}
        robotCode={job.robot}
        jobId={job.id}
        containerCode={activeContainer?.code}
        containers={issueModalContainers}
        initialCategory={issueModalCategory}
        initialContainerId={issueModalContainerId ?? activeContainerId}
        canPause={canPause}
        onClose={() => {
          setIsIssueOpen(false);
          setIssueModalCategory(undefined);
          setIssueModalContainerId(undefined);
        }}
        onSubmit={handleIssueSubmit}
        onRefreshJob={async () => {
          await refreshJob();
          refetchStopState();
          if (canOperate) void refetchStops();
          if (canReadIssues) void refetchIssues();
        }}
      />

      {pauseSheetOpen ? (
        <ReasonSheet
          title="Pause Job"
          message="The robot will be asked to stop and hold position."
          confirmTitle="Pause Job"
          quickReasons={['Path blocked', 'Container issue', 'Operator check', 'Safety hold']}
          required
          danger
          onClose={() => setPauseSheetOpen(false)}
          onSubmit={handlePauseJob}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) => StyleSheet.create({
  refreshWarning: { padding: 12, gap: 8, backgroundColor: colors.warningBg, borderRadius: radii.md },
  stopSection: {
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: 6,
  },
  stopHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  inlineRefreshBtn: {
    width: 32,
    height: 32,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recoveryDivider: {
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
  emptyCenter: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 40,
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 10,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    zIndex: 10,
  },
  backBtn: {
    width: 38,
    height: 38,
    flexShrink: 0,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backBtnPressed: {
    opacity: 0.72,
    transform: [{ scale: 0.94 }],
  },
  headerBtn: {
    width: 44,
    height: 44,
    flexShrink: 0,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerSpacer: {
    width: 44,
    height: 44,
    flexShrink: 0,
  },
  btnPressed: {
    opacity: 0.7,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    paddingLeft: 12,
    paddingRight: 8,
  },
  headerTitleTarget: {
    minHeight: 44,
    justifyContent: 'center',
    gap: 2,
  },
  jobIdText: {
    fontSize: 17,
    lineHeight: 22,
    letterSpacing: -0.35,
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
  menuDismiss: {
    ...StyleSheet.absoluteFill,
    zIndex: 40,
  },
  menuDropdown: {
    position: 'absolute',
    right: 16,
    width: 220,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 6,
    zIndex: 50,
    ...shadows.lg,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radii.sm,
  },
  menuItemText: {
    fontWeight: '600',
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 14,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  focusCard: {
    borderWidth: 1.5,
    borderColor: colors.darkAction,
  },
  focusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  focusTargetPill: {
    backgroundColor: colors.darkAction,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.pill,
  },
  focusTargetPillText: {
    color: colors.darkActionText,
    fontWeight: '700',
    fontSize: 12,
  },
  focusBody: {
    gap: 2,
  },
  focusLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  focusBarcode: {
    fontWeight: '800',
    fontSize: 22,
    fontFamily: typography.fontMono,
    letterSpacing: 0.4,
  },
  boldQty: {
    fontWeight: '700',
    color: colors.textPrimary,
  },
  otherContainerCode: {
    fontWeight: '700',
    fontFamily: typography.fontMono,
  },
  focusDestinationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  otherContainersSection: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: 10,
    gap: 8,
  },
  otherContainersHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  otherContainersLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  otherContainersList: {
    backgroundColor: colors.surfaceSubtle,
    borderRadius: radii.sm,
    padding: 8,
    gap: 8,
  },
  otherContainerItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  keepTag: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  bottomConsole: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
    ...shadows.lg,
  },
  consoleCtaRow: {
    width: '100%',
  },
  autoQueueBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  autoQueueIconWell: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: colors.primaryLight,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.primaryBorder,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  autoQueueTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  autoQueueTitle: {
    fontSize: 14.5,
    lineHeight: 19,
    letterSpacing: -0.25,
  },
  consoleSplitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  consolePrimaryFlex: {
    flex: 1,
  },
});
