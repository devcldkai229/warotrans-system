import type { Tone } from '@/shared/ui/statusTones'
import type { CaseStatus, LoopStage } from '@/shared/api/ai'
import { getLocale, msg, t } from '@/shared/i18n'

export const STAGE_LABEL: Record<LoopStage, string> = {
  DETECT: t('Detect'),
  INVESTIGATE: t('Investigate'),
  DIAGNOSE: t('Diagnose'),
  TICKET: t('Ticket'),
  RESOLVE: t('Resolve'),
  VERIFY: t('Verify'),
  CLOSED: t('Closed'),
}

export const STAGE_HINT: Record<LoopStage, string> = {
  DETECT: t('An anomaly was detected by a rule'),
  INVESTIGATE: t('AI is collecting and ordering the evidence'),
  DIAGNOSE: t('Hypotheses ready: review them'),
  TICKET: t('A structured ticket was created'),
  RESOLVE: t('Technician / Developer is fixing it'),
  VERIFY: t('Prove the fix with a test or a lab run'),
  CLOSED: t('Verified and closed'),
}

export const STATUS_TONE: Record<CaseStatus, Tone> = {
  DETECTED: 'amber',
  INVESTIGATING: 'blue',
  NEEDS_MORE_EVIDENCE: 'amber',
  ANALYSIS_INCOMPLETE: 'rose',
  DIAGNOSED: 'purple',
  TICKETED: 'teal',
  IN_RESOLUTION: 'blue',
  VERIFYING: 'teal',
  CLOSED: 'green',
  REOPENED: 'red',
  DISMISSED: 'grey',
}

export const SEVERITY_TONE: Record<string, Tone> = {
  S1_SAFETY: 'red',
  S2_BUSINESS: 'rose',
  S3_FUNCTIONAL: 'amber',
  S4_DEGRADATION: 'grey',
}

export const GROUP_LABEL: Record<string, string> = {
  A_WORKFLOW: t('A · Workflow / business'),
  B_NAVIGATION_TRAFFIC: t('B · Navigation / traffic'),
  C_HARDWARE: t('C · Robot hardware'),
  D_CONNECTIVITY_INFRA: t('D · Connectivity / infrastructure'),
  E_HUMAN_OPERATIONS: t('E · Human operations'),
}

export const OWNER_LABEL: Record<string, string> = {
  TECHNICIAN: t('Technician'),
  DEVELOPER: t('Developer'),
  OPERATIONS_STAFF: t('Operations staff'),
}

export const MARKER_STYLE: Record<string, { label: string; className: string }> = {
  ONSET: { label: t('Onset'), className: 'text-amber' },
  CAUSE: { label: t('Cause'), className: 'text-red' },
  EFFECT: { label: t('Effect'), className: 'text-purple' },
  CONTEXT: { label: t('Context'), className: 'text-muted' },
}

/**
 * Milliseconds of an evidence time. The evidence clock is UTC: a time without a zone (the model sometimes writes
 * onset_at as 2026-12-05T05:02:29) is UTC too, not the browser's local time.
 */
export const isoMs = (iso: string): number => Date.parse(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso) || !iso.includes('T') ? iso : `${iso}Z`)

export const fmtTime = (iso: string) => new Date(isoMs(iso)).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

/** The AI's rules (detectors) by code, worded in the interface language; the server titles them in English. */
const DETECTOR_TITLE: Record<string, string> = {
  CLOCK_JUMP: msg('Robot clock jumped'),
  COMMAND_NOT_STARTED: msg('The robot accepted a motion command but never started it'),
  ROBOT_REPORTED_FAULT: msg('The robot reported a drive or safety fault'),
  CONNECTIVITY_CHURN: msg('Robot keeps dropping off and on the network'),
  CUSTODY_MISMATCH: msg('Robot reported free while cargo is still on board'),
  DEADLOCK_LIVELOCK: msg('Two robots keep giving way to each other'),
  DEADLOCK_RISK_PERSISTENT: msg('A robot is refused for a wait-for cycle and nothing breaks it'),
  GATE_BLOCK_WITH_GRANT: msg('Robot has a traffic grant but its gate keeps it stopped'),
  GOAL_WAIT_LIVELOCK: msg('A MOVE keeps waiting for its goal and never arrives'),
  HANDOVER_OVERDUE: msg('Nobody completed the handover in time'),
  HOST_RESTART_MID_JOB: msg('Backend restarted while a Job was running'),
  HUMAN_STEP_WAITING_TOO_LONG: msg('A staff confirmation step waits far too long'),
  MAP_FINGERPRINT_MISMATCH: msg('Robot and backend use different map bundles'),
  MOVE_STUCK: msg('A MOVE is executing but the robot makes no progress'),
  NAV_ABORT_LOOP: msg('Navigation keeps aborting and being retried'),
  ROBOT_OFFLINE_DURING_TRIP: msg('A robot lost its connection during a trip'),
  ROBOT_QUARANTINED: msg('Traffic quarantined a robot'),
  SENSOR_STALE: msg('A declared sensor stopped reporting'),
  STALE_COMMAND_RESULT: msg('A robot result arrived for a command already cancelled or superseded'),
  STALE_WAIT_QUEUE: msg('An idle robot is still queued for traffic resources'),
  TR_STATUS_INCONSISTENT: msg('Transport Request status disagrees with its Jobs'),
  TRAFFIC_WAIT_TOO_LONG: msg('A robot waits for traffic far longer than expected'),
  WORKFLOW_CONFIG_STALE_MAP: msg('Workflow points at endpoints of another map'),
  WRONG_CONTAINER_SCAN: msg('Staff scanned a container that is not the expected one'),
}

export function detectorTitle(code: string, fallback: string): string {
  return DETECTOR_TITLE[code] ? t(DETECTOR_TITLE[code]) : fallback
}

/** A case title: a rule's title, or "Manual investigation of <request>" for a case a person opened. */
export function caseTitle(title: string, detectorCodes: string[]): string {
  const manual = /^Manual investigation of (.+)$/.exec(title)
  if (manual) return t('Manual investigation of {request}', { request: manual[1] })
  const patrol = /^Patrol: abnormal events no rule covers \((.+)\)$/.exec(title)
  if (patrol) return t('Patrol: abnormal events no rule covers ({what})', { what: patrol[1] })
  const match = detectorCodes.find((code) => DETECTOR_TITLE[code] === title)
  return match ? t(DETECTOR_TITLE[match]) : title
}
