import type {
  JobDetailDto, JobRecovery, RecoveryAction, RecoveryContainer, RecoveryDecision, RecoveryExceptionKind, RecoveryPhase, RecoveryScan,
} from '@/shared/api/jobs'
import { msg, t } from '@/shared/i18n'
import type { Tone } from '@/shared/ui/statusTones'

export const PHASE_LABEL: Record<RecoveryPhase, string> = {
  ASSESSMENT_REQUIRED: msg('Waiting for a technician'),
  ASSESSED: msg('Unload and carry the robot away'),
  SOURCE_REPOSITIONING: msg('Failed robot moving to a recovery point'),
  SOURCE_SECURED: msg('Failed robot carried away'),
  TARGET_EN_ROUTE: msg('Second robot on its way'),
  AWAITING_TRANSFER: msg('Ready for the transfer'),
  INTERVENTION_REQUIRED: msg('A person has to decide'),
}

export const PHASE_TONE: Record<RecoveryPhase, Tone> = {
  ASSESSMENT_REQUIRED: 'red',
  ASSESSED: 'amber',
  SOURCE_REPOSITIONING: 'blue',
  SOURCE_SECURED: 'teal',
  TARGET_EN_ROUTE: 'blue',
  AWAITING_TRANSFER: 'green',
  INTERVENTION_REQUIRED: 'red',
}

/** What a technician may tick as broken when confirming the robot cannot move (kept on the case and its ticket). */
export const BROKEN_PARTS: string[] = [
  msg('Motor or driver'),
  msg('Wheels or encoders'),
  msg('Lidar or safety sensors'),
  msg('Computer or connection'),
  msg('Battery or power'),
  msg('Frame or lift'),
]

export const HOLDER_LABEL: Record<string, string> = {
  ROBOT: msg('On a robot'),
  STAFF: msg('Held by a person'),
  RECOVERY_STATION: msg('At a recovery point'),
  WAREHOUSE_HOLD: msg('Taken off the Job (held)'),
  DELIVERED: msg('Delivered by hand'),
  MISSING: msg('Missing'),
}

export const PRIORITY_LABEL: Record<string, string> = {
  NORMAL: msg('Normal: after the work queued before it'),
  HIGH: msg('High: before every queued job'),
}

/** What an administrator has to decide. */
export const EXCEPTION_LABEL: Record<RecoveryExceptionKind, string> = {
  NO_ROBOT: msg('No robot could be sent'),
  NO_POINT: msg('No free transfer point'),
  DISCREPANCY: msg('A container is missing or damaged'),
  REQUEST_CANCELLED: msg('The transport request was cancelled'),
  CAPACITY: msg('No robot can carry all of it'),
  ESCALATED: msg('Escalated'),
  ROBOT_RECOVERED: msg('The technician says the robot works again'),
}

export const DECISION_LABEL: Record<RecoveryDecision, string> = {
  WAIT_FOR_ROBOT: msg('Wait for a robot (keep the cargo at the recovery point)'),
  RETURN_TO_STORAGE: msg('Return the cargo to storage'),
  MANUAL_DELIVERY: msg('Deliver by hand (staff scan at the destination)'),
  CANCEL_REMAINING: msg('Cancel the rest (after every container is accounted for)'),
  CONTINUE_WITHOUT: msg('Go on without the reported containers (issue + hold)'),
  QUARANTINE: msg('Quarantine the cargo'),
  APPROVE_SPLIT: msg('Several trips (never more than a robot carries)'),
  RESUME_SAME_ROBOT: msg('The robot carries its own cargo on (no rescue)'),
}

/** The decisions that fit an exception (any decision is possible when the case was only escalated). */
export const DECISIONS_FOR: Record<RecoveryExceptionKind, RecoveryDecision[]> = {
  NO_ROBOT: ['WAIT_FOR_ROBOT', 'MANUAL_DELIVERY', 'RETURN_TO_STORAGE', 'CANCEL_REMAINING'],
  NO_POINT: ['WAIT_FOR_ROBOT', 'MANUAL_DELIVERY', 'RETURN_TO_STORAGE'],
  DISCREPANCY: ['CONTINUE_WITHOUT', 'QUARANTINE', 'RETURN_TO_STORAGE'],
  REQUEST_CANCELLED: ['MANUAL_DELIVERY', 'RETURN_TO_STORAGE', 'QUARANTINE', 'CANCEL_REMAINING'],
  CAPACITY: ['APPROVE_SPLIT', 'WAIT_FOR_ROBOT', 'MANUAL_DELIVERY', 'RETURN_TO_STORAGE'],
  ESCALATED: ['WAIT_FOR_ROBOT', 'MANUAL_DELIVERY', 'RETURN_TO_STORAGE', 'QUARANTINE', 'CANCEL_REMAINING', 'APPROVE_SPLIT'],
  ROBOT_RECOVERED: ['RESUME_SAME_ROBOT', 'WAIT_FOR_ROBOT'],
}

/** The step of a case in the overview (server's RecoveryQueryEndpoints.StepOf). */
export const STEP_LABEL: Record<string, string> = {
  '1_ASSESS': msg('1 · Technician assesses'),
  '2_CLAIM': msg('2 · Staff take on the case'),
  '3_UNLOAD': msg('3 · Staff unload the cargo'),
  '4_CARRY': msg('4 · Technician carries the robot away'),
  '5_SYSTEM_PICKS_ROBOT': msg('5 · System chooses a robot'),
  '5_ROBOT_ON_ITS_WAY': msg('5 · Robot on its way'),
  '6_LOAD': msg('6 · Staff load the rescue robot'),
  '7_RESUME': msg('7 · Staff resume the job'),
  ADMIN_DECISION: msg('Administrator decides'),
  CLOSED: msg('Closed'),
}

/** Why the system has not sent a robot yet, in words. */
export function waitingText(reason: string | null | undefined): string {
  if (!reason) return ''
  const [head, rest] = reason.split(/:(.*)/s)
  const what: Record<string, string> = {
    queued_behind: msg('Waiting its turn: robots finish the work queued before it'),
    robots_busy: msg('Robots are busy with their own work'),
    no_robot_eligible: msg('No robot qualifies right now'),
    no_free_point: msg('No free queue or parking point to bring the cargo to'),
    capacity: msg('No robot can carry all of it at once'),
  }
  return what[head] ? `${t(what[head])}${rest ? ` (${rest.trim()})` : ''}` : reason
}

/** Why an action or a place cannot be used, in words; a code this list does not know is shown readable. */
const REASONS: Record<string, string> = {
  recovery_claim_required: msg('Take on the case first (step 2)'),
  recovery_claimed: msg('Someone else claimed this case'),
  recovery_source_not_secured: msg('Carry the failed robot to a parking place first (step 4)'),
  recovery_assessment_required: msg('A technician has to confirm the robot cannot move first (step 1)'),
  recovery_assessed: msg('Already confirmed'),
  recovery_target_assigned: msg('A second robot is already on its way'),
  recovery_no_target: msg('Send a second robot first'),
  recovery_robot_not_arrived: msg('The second robot has not arrived yet'),
  recovery_source_busy: msg('The failed robot is moving or already secured'),
  recovery_source_secured: msg('Already secured'),
  recovery_not_open: msg('The case is not open'),
  recovery_nothing_on_robot: msg('Nothing left on the failed robot'),
  recovery_cargo_still_on_robot: msg('Take the cargo off the robot first (step 3)'),
  robot_not_available: msg('busy or not available'),
  robot_telemetry_stale: msg('no fresh position'),
  container_limit_exceeded: msg('cannot carry all containers'),
  battery_low: msg('battery low'),
  robot_offline: msg('offline'),
  robot_not_localized: msg('position not known'),
  map_mismatch: msg('on another map'),
  job_not_in_recovery: msg('The Job is not in recovery'),
  recovery_request_inactive: msg('The transport request is no longer active'),
  forbidden: msg('Not your role'),
  recovery_exception_open: msg('Waiting for the administrator to decide'),
  recovery_decision_required: msg('An administrator has to decide first'),
  recovery_operator_holds_cargo: msg('You still hold cargo: hand it over first'),
  recovery_handover_not_pending: msg('Not being handed over to you'),
  recovery_technician_other: msg('Another technician is in charge'),
  recovery_no_override: msg('No robot named by an administrator'),
  recovery_button_armed: msg('The robot button is armed'),
  recovery_robot_by_system: msg('The system chooses the rescue robot'),
  recovery_cargo_off_robot: msg('Cargo was already taken off: the rescue goes on'),
  recovery_decision_not_fitting: msg('This decision does not fit this case'),
  failed_robot_there: msg('the failed robot stands there'),
  taken: msg('taken by another robot'),
  robot_standing_there: msg('a robot stands there'),
  no_path: msg('no way there on the map'),
}

export function reasonText(code: string | null | undefined): string {
  if (!code) return ''
  return REASONS[code] ? t(REASONS[code]) : code.replaceAll('_', ' ')
}

/** Whether the server allows an action now, and why not. */
export function actionState(recovery: JobRecovery | null | undefined, action: RecoveryAction): { allowed: boolean; reason: string | null } {
  const entry = recovery?.availableActions?.find((a) => a.action === action)
  if (!entry) return { allowed: false, reason: null }
  return { allowed: entry.allowed, reason: entry.allowed ? null : (entry.reason ?? null) }
}

export type RecoveryStepKey = 'ASSESS' | 'CLAIM' | 'UNLOAD' | 'CARRY' | 'SEND' | 'LOAD' | 'RESUME'

/** What each step's own action is called, for lists (the recovery inbox's "your turn"). */
export const ACTION_LABEL: Partial<Record<RecoveryAction, string>> = {
  ASSESS: msg('Confirm the robot cannot move'),
  CLAIM: msg('Take on the case'),
  UNLOAD: msg('Take the cargo off the failed robot'),
  SOURCE_CARRY: msg('Carry the robot to a parking place'),
  CONFIRM: msg('Load the cargo onto the second robot'),
  TAKE_OVER: msg('Take over the cargo from a colleague'),
  MANUAL_DELIVERY: msg('Deliver the cargo by hand'),
  DECIDE: msg('Decide the exception'),
}
export type StepState = 'done' | 'current' | 'todo'

/**
 * The one flow (robot broken for good) and how far this case is: every step done or not from the case itself; the first
 * one not done is the current one.
 */
export function recoverySteps(recovery: JobRecovery, job?: Pick<JobDetailDto, 'status'>): { key: RecoveryStepKey; state: StepState }[] {
  const transferred = recovery.status === 'TRANSFERRED'
  const closed = recovery.resolvedAt !== null
  const release = actionState(recovery, 'RELEASE')
  const mine = release.allowed || release.reason === 'recovery_target_assigned'
  const onFailed = (recovery.containers ?? []).some((c) => c.holderType === 'ROBOT' && c.holderId === recovery.fromRobotId)
  const done: Record<RecoveryStepKey, boolean> = {
    ASSESS: closed || recovery.assessment !== null || recovery.phase === null,
    // Taken on by anyone: someone else's claim is step 2 done too (lab V032 2026-12-02: the technician, who does step 4
    // without a claim, saw "step 2 now" and never got the carry step because staff held the case).
    CLAIM: closed || mine || recovery.claimedBy !== null,
    UNLOAD: closed || !onFailed,
    CARRY: closed || recovery.sourceSecuredAt !== null,
    SEND: closed || (recovery.toRobotId !== null && recovery.robotArrived),
    LOAD: transferred,
    RESUME: transferred && (job?.status === 'RUNNING' || job?.status === 'COMPLETED'),
  }
  const order: RecoveryStepKey[] = ['ASSESS', 'CLAIM', 'UNLOAD', 'CARRY', 'SEND', 'LOAD', 'RESUME']
  const current = order.find((key) => !done[key])
  return order.map((key) => ({ key, state: done[key] ? 'done' : key === current ? 'current' : 'todo' }))
}

/** A typed or scanned label → the container it belongs to (case-insensitive), or null. */
export function matchScan(containers: RecoveryContainer[], text: string): RecoveryContainer | null {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return null
  return containers.find((c) => (c.barcode ?? '').toLowerCase() === wanted || c.containerId.toLowerCase() === wanted) ?? null
}

/** Scans of the given containers, in the shape the server wants; containers without a label cannot be scanned. */
export function scansOf(containers: RecoveryContainer[], scanned: ReadonlySet<string>): RecoveryScan[] {
  return containers
    .filter((c) => scanned.has(c.containerId) && c.barcode)
    .map((c) => ({ containerId: c.containerId, barcode: c.barcode as string }))
}
