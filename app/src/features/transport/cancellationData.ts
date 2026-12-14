import { classifyCode } from '../../shared/scan/scanCodes';
import type {
  Cancellation,
  CancellationAction,
  CancellationItem,
  CancellationStage,
  CancellationStatus,
  TransportRequestResponse,
} from '../../shared/api/transportApi';

/** What each stage of a cancelled Job means for the person looking at it (TRN-03). */
export const CANCELLATION_STAGE_TEXT: Record<CancellationStage, string> = {
  PENDING: 'Cancelling',
  STOP_REQUESTED: 'Stopping',
  WAITING_ROBOT: 'No Response',
  CARGO_ON_ROBOT: 'Cargo Onboard',
  DELIVERING: 'Delivering',
  TO_RECOVERY: 'To Recovery',
  AT_RECOVERY: 'At Recovery',
  AT_DROPOFF: 'At Drop-off',
  HANDOVER_REQUESTED: 'Handover',
  SAFE_STOP: 'Safe Stop',
  MANUAL: 'Manual Action',
  DONE: 'Done',
};

export const CANCELLATION_STATUS_TEXT: Record<CancellationStatus, string> = {
  REQUESTED: 'Cancelling',
  STOPPING: 'Stopping',
  WAITING_ROBOT: 'Awaiting Robot',
  RECOVERING: 'Recovering',
  MANUAL_INTERVENTION: 'Action Needed',
  PARKING_ROBOTS: 'Returning',
  FINALIZED: 'Cancelled',
};

/** Why a next step is closed, as the server says it. */
export const BLOCKED_ACTION_TEXT: Record<string, string> = {
  reason_forbids_delivery: 'Cancel reason forbids continuing delivery.',
  robot_offline: 'Robot is offline.',
  robot_not_localized: 'Robot is not localized and cannot drive.',
  robot_telemetry_stale: 'Robot position telemetry is stale.',
  needs_technician: 'Technician inspection required first.',
  already_at_recovery_point: 'Already at a recovery point.',
  at_dropoff_reconcile_first: 'At drop-off — confirm delivery or unload first.',
  recovery_needs_move: 'Manual action required at current position.',
  robot_driving_to_recovery: 'Robot is moving to the recovery point.',
  robot_not_stopped: 'Waiting for robot to come to a full stop.',
};

export interface RobotNextStep {
  /** Where the robot is now. */
  where: string;
  /** Where the destination policy sends it, or what has to happen first. */
  next: string | null;
  params?: Record<string, string>;
  warn?: boolean;
}

/**
 * The destination policy in words: nothing picked up → parking; on the way to a pickup → a wait point or parking;
 * carrying cargo → a recovery point; at its drop-off → reconcile first; cannot drive safely → safe stop and a
 * technician; nothing left on the robot → parking.
 */
export const DESTINATION_NOTE_TEXT: Record<string, string> = {
  no_robot: 'No robot assigned',
  robot_motion_held: 'Robot motion is held after STOP',
  no_free_parking: 'No free parking place available',
  robot_already_positioning: 'Robot is already moving to a parking place',
  robot_offline: 'Robot is offline',
  robot_not_localized: 'Robot is not localized',
  robot_telemetry_stale: 'Robot position telemetry is stale',
  robot_in_maintenance: 'Robot is in maintenance',
  robot_in_manual_mode: 'Robot is in manual drive mode',
};

export function formatDestinationNote(note: string | null | undefined): string {
  if (!note || !note.trim()) return '';
  const trimmed = note.trim();
  const mapped = DESTINATION_NOTE_TEXT[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return /^[a-z0-9_]+$/i.test(trimmed)
    ? trimmed.replace(/_/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase())
    : trimmed;
}

export function robotNextStep(item: CancellationItem): RobotNextStep {
  const code = item.recoveryPointCode ?? '';
  if (item.stage === 'SAFE_STOP') return { where: 'Safe stop active', next: 'Technician inspection required', warn: true };
  if (item.stage === 'WAITING_ROBOT') return { where: 'Robot offline or unresponsive', next: 'Inspect robot on the floor', warn: true };
  if (item.stage === 'MANUAL') return { where: 'Manual recovery required', next: 'Unload cargo manually', warn: true };
  if (item.stage === 'DONE') {
    const to = item.destinationEndpointCode ?? '';
    switch (item.destinationStatus) {
      case 'SENT': return { where: 'Robot empty', next: 'Sent to {code}', params: { code: to } };
      case 'PENDING': return { where: 'Robot empty', next: 'Returning to parking' };
      case 'NOT_NEEDED':
        if (!to && item.destinationNote?.toLowerCase() === 'no_robot') {
          return { where: 'No robot assigned', next: null };
        }
        return { where: 'Robot empty', next: to ? 'Already at {code}' : 'Holding position', params: { code: to } };
      case 'SKIPPED': {
        const why = formatDestinationNote(item.destinationNote);
        return why
          ? { where: 'Robot empty', next: 'Not moved: {why}', params: { why } }
          : { where: 'Robot empty', next: 'Holding position' };
      }
      default: return { where: 'Robot empty', next: null };
    }
  }
  switch (item.phase) {
    case 'TO_RECOVERY': return { where: 'Moving cargo to {code}', next: 'Unload by scan on arrival', params: { code } };
    case 'AT_RECOVERY': return { where: 'Holding at {code}', next: 'Unload by scan or continue delivery', params: { code } };
    case 'AT_DROPOFF': return { where: 'At drop-off, unload unconfirmed', next: 'Reconcile containers first' };
    case 'IN_TRANSIT':
    case 'AT_PICKUP': return { where: 'Carrying cargo between stops', next: 'Move to recovery point' };
    case 'TO_PICKUP': return { where: 'En route to pick-up (empty)', next: 'Nearest wait point or parking' };
    case 'NOT_STARTED': return { where: 'Not started', next: 'Return to parking' };
    default: return { where: 'Cancelling', next: null };
  }
}

/** The open next steps of a robot (server decided), with the old flags as a fallback for an older server. */
export function openActions(item: CancellationItem): Set<CancellationAction> {
  if (item.actions) return new Set(item.actions);
  const open = new Set<CancellationAction>();
  if (item.canHandOver) open.add('UNLOAD_BY_SCAN');
  if (item.canDeliver) open.add('CONTINUE_DELIVERY');
  return open;
}

export type CancellationTone = 'success' | 'warning' | 'danger' | 'info';

export function cancellationTone(status: CancellationStatus): CancellationTone {
  switch (status) {
    case 'FINALIZED':
    case 'PARKING_ROBOTS': return 'success';
    case 'MANUAL_INTERVENTION': return 'danger';
    case 'WAITING_ROBOT':
    case 'STOPPING': return 'warning';
    default: return 'info';
  }
}

/** Still in progress: the screen keeps polling and never says "cancelled" while cargo is on a robot. */
export function isCancellationActive(cancellation: Cancellation | null | undefined): boolean {
  return !!cancellation && cancellation.status !== 'FINALIZED';
}

/** Containers of a Job still on its robot (what an unload by scan is for). */
export function cargoStillOnRobot(item: CancellationItem) {
  return item.containers.filter(container => container.jobContainerStatus === 'ONBOARD' && container.resolution !== 'HANDED_OVER');
}

export type ScanMatch =
  | { kind: 'match'; containerId: string; barcode: string }
  | { kind: 'already'; barcode: string }
  | { kind: 'not_on_robot'; barcode: string };

/**
 * Which container of this Job a scanned label names. A label of a container already unloaded is "already" (the server
 * would answer the same, but the person sees it at once); any other label is not on this robot.
 */
export function matchScannedContainer(item: CancellationItem, scanned: string): ScanMatch {
  const trimmed = scanned.trim();
  const normalized = (classifyCode(trimmed)?.code ?? trimmed).trim().toUpperCase();
  const found = item.containers.find(container => (container.barcode ?? '').trim().toUpperCase() === normalized);
  if (!found) return { kind: 'not_on_robot', barcode: trimmed };
  if (found.resolution === 'HANDED_OVER') return { kind: 'already', barcode: found.barcode ?? trimmed };
  if (found.jobContainerStatus !== 'ONBOARD') return { kind: 'not_on_robot', barcode: found.barcode ?? trimmed };
  return { kind: 'match', containerId: found.containerId, barcode: found.barcode ?? trimmed };
}

/** A key per confirmation: a double tap or a retried request never starts two cancellations. */
export function newIdempotencyKey(random: () => number = Math.random, now: () => number = Date.now): string {
  return `m-${now().toString(36)}-${Math.floor(random() * 1e12).toString(36)}`;
}

/** Network drops, timeouts, or 5xx responses may happen after the server already persisted the cancel. */
export function isUncertainCancelFailure(failure: unknown): boolean {
  if (failure && typeof failure === 'object' && 'status' in failure && typeof failure.status === 'number') {
    return failure.status === 0 || failure.status >= 500;
  }
  return true;
}

/** Confirms from a read-only GET /transport-requests/{id} whether the cancel already took effect on the server. */
export function didCancelTakeEffect(
  request: Pick<TransportRequestResponse, 'status' | 'cancelRequestedAt' | 'details'>,
  selectedDetailIds?: string[],
): boolean {
  if (selectedDetailIds && selectedDetailIds.length > 0) {
    const statusById = new Map(request.details.map(detail => [detail.id, detail.status]));
    return selectedDetailIds.every(id => statusById.get(id) === 'CANCELLED');
  }
  if (request.status === 'CANCELLING' || request.status === 'CANCELLED') return true;
  return Boolean(request.cancelRequestedAt) && ['PARTIALLY_COMPLETED', 'COMPLETED'].includes(request.status);
}
