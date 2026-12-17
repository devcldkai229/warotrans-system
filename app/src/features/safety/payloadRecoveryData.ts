import { classifyCode } from '../../shared/scan/scanCodes';
import type {
  HandoverStopScan,
  JobRecoveryResponse,
} from '../../shared/types/contracts';

export interface RecoveryEndpointOption {
  id: string;
  mapVersionId: string;
  code: string;
  name: string;
  isEnabled: boolean;
}

export type RecoveryWorkflowPhase =
  | 'resolved'
  | 'claimed_other'
  | 'claim'
  | 'assign'
  | 'en_route'
  | 'confirm';

export interface RecoveryScanOutcome {
  ok: boolean;
  containerId?: string;
  barcode?: string;
  alreadyScanned?: boolean;
  message?: string;
  nextScanned: Record<string, string>;
}

export interface RecoveryScanProgress {
  total: number;
  done: number;
  complete: boolean;
  missingIds: string[];
  scans: HandoverStopScan[];
}

/**
 * True while a technician still has to assess and secure the failed robot: the floor waits (the server refuses to send
 * a second robot before that). Cases opened before phases existed never wait.
 */
export function waitsForTechnician(
  recovery: Pick<JobRecoveryResponse, 'status' | 'phase' | 'sourceSecuredAt' | 'availableActions'> | null | undefined,
): boolean {
  return Boolean(recovery && recovery.phase && !recovery.sourceSecuredAt && recovery.status === 'OPEN');
}

const PHASE_LABELS: Record<string, string> = {
  ASSESSMENT_REQUIRED: 'Waiting for a technician to assess the robot',
  ASSESSED: 'Robot assessed, not yet secured',
  SOURCE_REPOSITIONING: 'The failed robot is driving to a recovery point',
  SOURCE_SECURED: 'The failed robot is secured',
  TARGET_EN_ROUTE: 'The rescue robot is on its way',
  AWAITING_TRANSFER: 'Ready for the cargo transfer',
  INTERVENTION_REQUIRED: 'A person has to decide what to do next',
};

export function recoveryPhaseLabel(phase: string | null | undefined): string | null {
  return phase ? PHASE_LABELS[phase] || phase : null;
}

export function recoveryPhaseFromCase(
  recovery: Pick<JobRecoveryResponse, 'status' | 'claimedBy' | 'robotArrived' | 'resolvedAt'> | null | undefined,
  accountId: string | null | undefined,
): RecoveryWorkflowPhase {
  if (!recovery) return 'claim';
  if (
    recovery.resolvedAt
    || recovery.status === 'TRANSFERRED'
    || recovery.status === 'RESUMED_SAME_ROBOT'
  ) {
    return 'resolved';
  }
  if (recovery.claimedBy && recovery.claimedBy !== accountId) {
    return 'claimed_other';
  }
  if (!recovery.claimedBy) {
    return 'claim';
  }
  if (recovery.status === 'TARGET_ASSIGNED') {
    return recovery.robotArrived ? 'confirm' : 'en_route';
  }
  return 'assign';
}

export function recordRecoveryScan(
  recovery: Pick<JobRecoveryResponse, 'containers'> | null | undefined,
  scanned: Record<string, string>,
  rawBarcode: string,
): RecoveryScanOutcome {
  const trimmed = rawBarcode.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: 'Enter or scan a container barcode.',
      nextScanned: scanned,
    };
  }
  const classified = classifyCode(trimmed);
  const candidate = (classified?.code ?? trimmed).trim();
  const normalized = candidate.toUpperCase();
  const match = recovery?.containers.find((item) => {
    const code = item.barcode?.trim();
    return Boolean(code && code.toUpperCase() === normalized) || item.containerId === candidate || item.containerId === trimmed;
  });
  if (!match) {
    return {
      ok: false,
      message: 'This barcode is not part of the recovery manifest.',
      nextScanned: scanned,
    };
  }
  const barcode = match.barcode?.trim() || trimmed;
  const alreadyScanned = Boolean(scanned[match.containerId]);
  const nextScanned = alreadyScanned
    ? scanned
    : { ...scanned, [match.containerId]: barcode };
  return {
    ok: true,
    containerId: match.containerId,
    barcode,
    alreadyScanned,
    nextScanned,
  };
}

export type RecoveryScanMode = 'transfer' | 'unload' | 'takeover' | 'deliver' | 'resolve';

export type RecoveryManualDisposition = 'RETURN_TO_STORAGE' | 'QUARANTINE_CARGO';

/**
 * Matches backend `ResolveRecoveryManuallyAsync`: only the disposition authorized by the administrator's decision
 * may be executed by floor staff.
 */
export function allowedManualDisposition(
  recovery: Pick<JobRecoveryResponse, 'decision'> | null | undefined,
): RecoveryManualDisposition | null {
  const decision = recovery?.decision?.decision;
  if (decision === 'QUARANTINE') return 'QUARANTINE_CARGO';
  if (decision === 'RETURN_TO_STORAGE' || decision === 'CANCEL_REMAINING') return 'RETURN_TO_STORAGE';
  return null;
}

/**
 * Containers eligible for scanning in each recovery phase (matching backend custody and split-trip rules):
 * - transfer: containers riding in this trip (`inTrip !== false`)
 * - unload: containers still physically on the failed robot (`holderType === 'ROBOT'`)
 * - takeover: all containers held by `claimedBy`, regardless of split-trip `inTrip`
 * - deliver: containers already off the robot (`STAFF` or `RECOVERY_STATION`), regardless of `inTrip`
 * - resolve: all containers still onboard the job in this recovery case
 */
export function recoveryScanTargets(
  recovery: (Pick<JobRecoveryResponse, 'containers'> & Partial<Pick<JobRecoveryResponse, 'fromRobotId' | 'claimedBy'>>) | null | undefined,
  mode: RecoveryScanMode = 'transfer',
) {
  const containers = recovery?.containers ?? [];
  switch (mode) {
    case 'unload':
      return containers.filter(
        item =>
          !item.holderType ||
          (item.holderType === 'ROBOT' &&
            (!recovery?.fromRobotId || !item.holderId || item.holderId === recovery.fromRobotId)),
      );
    case 'takeover':
      return containers.filter(
        item => item.holderType === 'STAFF' && (!recovery?.claimedBy || item.holderId === recovery.claimedBy),
      );
    case 'deliver':
      return containers.filter(
        item => item.holderType === 'STAFF' || item.holderType === 'RECOVERY_STATION',
      );
    case 'resolve':
      return containers;
    case 'transfer':
    default:
      return containers.filter(item => item.inTrip !== false);
  }
}

/**
 * How far the scan of the containers for the current recovery step has come. Defaults to `transfer` (split trips
 * load only containers with `inTrip !== false`).
 */
export function recoveryScanProgress(
  recovery: (Pick<JobRecoveryResponse, 'containers'> & Partial<Pick<JobRecoveryResponse, 'fromRobotId' | 'claimedBy'>>) | null | undefined,
  scanned: Record<string, string>,
  mode: RecoveryScanMode = 'transfer',
): RecoveryScanProgress {
  const containers = recoveryScanTargets(recovery, mode);
  const missingIds: string[] = [];
  const scans: HandoverStopScan[] = [];
  for (const item of containers) {
    const barcode = scanned[item.containerId]?.trim();
    if (barcode) {
      scans.push({ containerId: item.containerId, barcode });
    } else {
      missingIds.push(item.containerId);
    }
  }
  return {
    total: containers.length,
    done: scans.length,
    complete: containers.length > 0 && scans.length === containers.length,
    missingIds,
    scans,
  };
}

/**
 * The transfer points the server ranked (free first, nearest first) as endpoint options; points that cannot be used now
 * are left out. Null when the server gave none, so the screen falls back to the map's endpoints.
 */
export function rankedRecoveryEndpoints<T extends RecoveryEndpointOption>(
  candidates: { endpointId: string; unsuitable: string | null }[] | null | undefined,
  map: { id: string; endpoints: T[] } | null | undefined,
): T[] | null {
  if (!candidates || candidates.length === 0 || !map) return null;
  const byId = new Map(map.endpoints.map(endpoint => [endpoint.id, endpoint]));
  return candidates
    .filter(candidate => !candidate.unsuitable)
    .map(candidate => byId.get(candidate.endpointId))
    .filter((endpoint): endpoint is T => Boolean(endpoint));
}

export function eligibleRecoveryEndpoints<T extends RecoveryEndpointOption>(
  map: { id: string; endpoints: T[] } | null | undefined,
): T[] {
  if (!map || !Array.isArray(map.endpoints)) return [];
  return map.endpoints
    .filter(endpoint => endpoint.isEnabled && endpoint.mapVersionId === map.id)
    .slice()
    .sort((a, b) => a.code.localeCompare(b.code));
}

const CANDIDATE_REASON_LABELS: Record<string, string> = {
  container_limit_exceeded: 'Insufficient container bay capacity',
  payload_weight_exceeded: 'Payload exceeds robot weight limit',
  robot_telemetry_stale: 'Robot telemetry is stale',
  robot_offline: 'Robot is offline',
  robot_disabled: 'Robot is disabled',
  robot_in_maintenance: 'Robot is in maintenance',
  robot_in_manual_mode: 'Robot is in manual drive mode',
  robot_motion_held: 'Robot motion is held after STOP',
  robot_map_mismatch: 'Robot is on a different map version',
  robot_assigned_to_other_job: 'Robot is assigned to another active Job',
  robot_busy: 'Robot is busy with another command',
  robot_not_localized: 'Robot pose is not localized',
  robot_unlocalized: 'Robot pose is not localized',
};

export function candidateReasonLabel(reason: string): string {
  return CANDIDATE_REASON_LABELS[reason] || reason;
}

const RECOVERY_ACTION_REASONS: Record<string, string> = {
  job_not_in_recovery: 'Job is no longer in recovery mode.',
  recovery_claimed: 'Another operator holds this recovery case.',
  recovery_claim_required: 'Claim this recovery case before taking action.',
  recovery_target_assigned: 'Call back the assigned rescue robot first.',
  recovery_no_target: 'Assign a rescue robot and transfer point first.',
  recovery_robot_not_arrived: 'Wait until the rescue robot arrives at the transfer point.',
  recovery_request_inactive: 'The Transport Request is cancelled or cancelling; review cargo before continuing.',
  recovery_source_not_secured: 'A technician has to assess and secure the failed robot first.',
  recovery_assessment_required: 'A technician must assess and confirm the failed robot cannot move first.',
  recovery_point_unsuitable: 'The failed robot stands at that point; choose another one.',
  forbidden: 'Not your role: the person in charge does this step.',
  recovery_exception_open: 'Waiting for the administrator to decide.',
  recovery_decision_required: 'An administrator has to decide first.',
  recovery_operator_holds_cargo: 'You still hold cargo: hand it over first.',
  recovery_technician_other: 'Another technician is in charge of this robot.',
  recovery_cargo_still_on_robot: 'Take the cargo off the robot first.',
  recovery_assessed: 'Already assessed.',
  recovery_nothing_on_robot: 'Nothing left on the failed robot.',
  recovery_cargo_off_robot: 'Cargo was already taken off: the rescue goes on.',
  recovery_location_scan_required: 'Scan the shelf or point label first.',
  recovery_location_mismatch: 'That label is not where this cargo goes.',
  recovery_location_required: 'This container has no shelf of its own: scan the shelf you put it on.',
  recovery_location_unknown: 'No shelf of this warehouse has that label.',
  robot_not_stopped: 'Stop the robot first (it must hold still before taking cargo off).',
};

const WAITING_LABELS: Record<string, string> = {
  queued_behind: 'Waiting its turn: robots first finish the work queued before it',
  robots_busy: 'Robots are busy with their own work',
  no_robot_eligible: 'No robot qualifies right now',
  no_free_point: 'No free queue or parking point to bring the cargo to',
  capacity: 'No robot can carry all of it at once',
};

/** Why the system has not sent a rescue robot yet, in words (the detail after the colon left out). */
export function recoveryWaitingLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const head = reason.split(':')[0];
  return WAITING_LABELS[head] || reason;
}

const EXCEPTION_LABELS: Record<string, string> = {
  NO_ROBOT: 'No robot could be sent',
  NO_POINT: 'No free transfer point',
  DISCREPANCY: 'A container is reported missing or damaged',
  REQUEST_CANCELLED: 'The transport request was cancelled',
  CAPACITY: 'No robot can carry all of it',
  ESCALATED: 'Escalated to the administrators',
  ROBOT_RECOVERED: 'The technician says the robot works again',
};

export function recoveryExceptionLabel(kind: string | null | undefined): string | null {
  return kind ? EXCEPTION_LABELS[kind] || kind : null;
}

const DECISION_LABELS: Record<string, string> = {
  WAIT_FOR_ROBOT: 'Keep the cargo at the recovery point and wait for a robot',
  RETURN_TO_STORAGE: 'Take the cargo back to storage (scan below)',
  MANUAL_DELIVERY: 'Deliver the cargo by hand and scan it at the destination',
  CANCEL_REMAINING: 'Return what is left to storage (scan below); the rest of the transport is cancelled',
  CONTINUE_WITHOUT: 'Go on without the reported containers',
  QUARANTINE: 'Quarantine the cargo (scan below)',
  APPROVE_SPLIT: 'Several trips: load only the containers of this trip',
  RESUME_SAME_ROBOT: 'The robot carries its own cargo on: resume the job',
};

export function recoveryDecisionLabel(decision: string | null | undefined): string | null {
  return decision ? DECISION_LABELS[decision] || decision : null;
}

export function recoveryActionReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return RECOVERY_ACTION_REASONS[reason] || reason;
}

const RECOVERY_REASONS: Record<string, string> = {
  recovery_requested: 'Recovery requested',
  payload_recovery: 'Recovery requested',
  robot_offline: 'Robot offline',
  robot_failed: 'Robot fault',
};

export function recoveryReasonLabel(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const known = RECOVERY_REASONS[trimmed] || RECOVERY_REASONS[trimmed.toLowerCase()];
  if (known) return known;
  if (trimmed.includes(' ')) return trimmed;
  const words = trimmed.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
