import type { DispatchCandidate, DispatchDecision } from '@/shared/api/contracts'
import { formatDuration, humanize } from '@/shared/lib/format'
import { t } from '@/shared/i18n'

/** Why a robot is not offered for new work (dispatch reason codes from the server). */
export const DISPATCH_REASON_TEXT: Record<string, string> = {
  robot_disabled: t('Disabled'),
  robot_offline: t('Offline'),
  robot_in_maintenance: t('In maintenance'),
  robot_not_available: t('Not available'),
  robot_motion_held: t('Stopped (holding motion)'),
  robot_in_manual_mode: t('Driven by hand'),
  robot_map_mismatch: t('On another map'),
  robot_reported_map_mismatch: t('Runs another map bundle'),
  robot_faulted: t('Reports a fault'),
  robot_not_localized: t('Not localized'),
  robot_busy: t('Running another job'),
  battery_low: t('Battery below dispatch minimum'),
  battery_unknown: t('Battery unknown'),
  battery_stale: t('Battery reading is old'),
  robot_payload_exceeded: t('Load too heavy for it'),
  robot_container_limit_exceeded: t('Too many containers for it'),
  robot_larger_than_traffic_footprint: t('Larger than the traffic footprint'),
  robot_no_path_to_pickup: t('No way to the pickup on the map'),
  robot_localization_verifying: t('Confirming its pose after a restart'),
  robot_localization_unverified: t('Pose not confirmed: localize it'),
  robot_reserved_for_other: t('Named for other work'),
  robot_telemetry_stale: t('No recent telemetry'),
  robot_reassigned_from: t('The Job was just taken from it'),
}

export function reasonText(code: string): string {
  return DISPATCH_REASON_TEXT[code] ?? humanize(code)
}

/** The robot is only busy for now: naming it makes the work wait for it (the server decides the same way). */
const WAITABLE = new Set(['robot_busy', 'robot_not_available', 'robot_localization_verifying', 'robot_reserved_for_other'])

export function isWaitable(candidate: Pick<DispatchCandidate, 'eligible' | 'reasons'>): boolean {
  return !candidate.eligible && candidate.reasons.length > 0 && candidate.reasons.every((r) => WAITABLE.has(r))
}

/** "Hệ thống chọn" or "Chỉ định bởi một người" for a stored decision. */
export function decisionSourceText(decision: Pick<DispatchDecision, 'source' | 'actorId'>): string {
  if (decision.source === 'OPERATOR') return t('Named by a person')
  if (decision.source === 'SYSTEM') return t('Chosen by the system')
  return decision.actorId ? t('Named by a person') : t('Chosen by the system')
}

/** One sentence: why the robot of this decision is the one. */
export function explainDecision(decision: DispatchDecision): string {
  const explanation = decision.explanation
  const p = explanation?.params ?? {}
  const chosen = decision.candidates.find((c) => c.robotId === decision.selectedRobotId)?.robotCode ?? ''
  switch (explanation?.code) {
    case 'LOWEST_SCORE':
      return t('Lowest score among the robots that could take it.')
    case 'SAME_REQUEST':
      return t('{robot} had just delivered {job} of the same request, so it takes the next trip.', { robot: chosen, job: p.previousJob ?? '' })
    case 'BATCH':
      if (p.otherJob && p.alternativeTotal) {
        return t('{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but went to {otherJob}, where it scores {otherScore}. All the work together scores {total} instead of {alternativeTotal}.', {
          lowerRobot: p.lowerRobot ?? '', lowerScore: p.lowerScore ?? '', chosenScore: p.chosenScore ?? '', otherJob: p.otherJob,
          otherScore: p.otherScore ?? '', total: p.total ?? '', alternativeTotal: p.alternativeTotal,
        })
      }
      if (p.otherJob) {
        return t('{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but went to {otherJob}.', {
          lowerRobot: p.lowerRobot ?? '', lowerScore: p.lowerScore ?? '', chosenScore: p.chosenScore ?? '', otherJob: p.otherJob,
        })
      }
      return t('{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but was given other work.', {
        lowerRobot: p.lowerRobot ?? '', lowerScore: p.lowerScore ?? '', chosenScore: p.chosenScore ?? '',
      })
    case 'FALLBACK':
      return t('{robot} scored lower but was refused when the Job started ({code}); the next robot took over.', {
        robot: p.refusedRobot ?? '', code: reasonText(p.refusedCode ?? ''),
      })
    case 'OPERATOR':
      return t('A person named this robot.')
    case 'OPERATOR_RESERVED':
      return t('A person named this robot while it was busy; the work waited for it.')
    default:
      return decision.type === 'REFUSED' ? t('The named robot was refused: {code}.', { code: reasonText(decision.refusalCode ?? '') }) : ''
  }
}

/** What became of one robot in a stored decision. */
export function outcomeText(candidate: DispatchCandidate): string {
  switch (candidate.outcome) {
    case 'SELECTED':
      return t('Chosen')
    case 'ASSIGNED_TO_OTHER':
      return t('Went to {job}', { job: candidate.outcomeRef ?? '' })
    case 'HELD_FOR':
      return t('Named for {job}', { job: candidate.outcomeRef ?? '' })
    case 'REFUSED_AT_START':
      return t('Refused at the start: {code}', { code: reasonText(candidate.outcomeDetail ?? '') })
    case 'NOT_CHOSEN':
      return t('Not chosen (higher score)')
    case 'INELIGIBLE':
      return candidate.reasons.map(reasonText).join(', ')
    default:
      return candidate.eligible ? t('Eligible') : candidate.reasons.map(reasonText).join(', ')
  }
}

/** "2.90 m" for the way on the map, "≈ 3.10 m (straight line)" without a map bundle. */
export function distanceText(candidate: Pick<DispatchCandidate, 'distanceMeters' | 'distanceKind'>): string {
  if (candidate.distanceMeters === null || candidate.distanceMeters === undefined) return '—'
  const meters = `${candidate.distanceMeters.toFixed(2)} m`
  return candidate.distanceKind === 'STRAIGHT' ? t('≈ {meters} (straight line)', { meters }) : meters
}

/** "3.10 = 2.90 (way) + 0.65 (battery) − 0.45 (idle)". */
export function scoreBreakdown(candidate: DispatchCandidate): string | undefined {
  if (candidate.score === null || candidate.distanceTerm === undefined || candidate.distanceTerm === null) return undefined
  const idle = candidate.idleTerm ?? 0
  return t('{score} = {way} (way) + {battery} (battery) − {idle} (idle)', {
    score: candidate.score.toFixed(2),
    way: candidate.distanceTerm.toFixed(2),
    battery: (candidate.batteryTerm ?? 0).toFixed(2),
    idle: Math.abs(idle).toFixed(2),
  })
}

export function idleText(seconds: number | null | undefined): string {
  return seconds === null || seconds === undefined ? '—' : formatDuration(seconds)
}

/**
 * Why a queued Job still waits, from the server's note: "waits_for_robot: RBT-001 (robot_busy)", "robots_taken: RBT-001
 * → J…; …", "no_robot_available: RBT-001 robot_busy; …", "reservation_dropped: …". Older free text is shown as it is.
 */
export function blockingReasonText(reason: string | null | undefined): string {
  if (!reason) return ''
  const colon = reason.indexOf(':')
  const code = colon > 0 ? reason.slice(0, colon) : reason
  const rest = colon > 0 ? reason.slice(colon + 1).trim() : ''
  const reasons = (text: string) => text.replace(/[a-z]+(?:_[a-z]+)+/g, (c) => reasonText(c))
  switch (code) {
    case 'waits_for_robot':
      return t('Waits for the named robot {robot}', { robot: reasons(rest) })
    case 'robots_taken':
      return t('The robots went to other work: {list}', { list: rest.replaceAll('earlier work', t('earlier work')) })
    case 'no_robot_available':
      return t('No robot can take it now: {details}', { details: reasons(rest) })
    case 'reservation_dropped':
      return t('The named robot cannot take it any more ({details}); the system chooses', { details: reasons(rest) })
    default:
      return humanize(reason)
  }
}
