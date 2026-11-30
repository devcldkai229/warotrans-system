import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/authContext'
import { ApiError } from '@/shared/api/client'
import type { DispatchCandidate, DispatchDecision } from '@/shared/api/contracts'
import {
  dispatchJob,
  enqueueJob,
  getDispatchCandidates,
  getDispatchDecisions,
  reassignJob,
  releaseJobReservation,
  type JobDetailDto,
} from '@/shared/api/jobs'
import { PERMISSIONS } from '@/shared/auth/permissions'
import { cx } from '@/shared/lib/cx'
import { formatBattery, formatClock } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { t } from '@/shared/i18n'
import {
  blockingReasonText,
  decisionSourceText,
  distanceText,
  explainDecision,
  idleText,
  isWaitable,
  outcomeText,
  reasonText,
  scoreBreakdown,
} from './dispatchText'

/**
 * WEB-TR-03 / FL-02: who the robot of this Job is and why. The system chooses (one way for every Job: the way on the map,
 * battery, idle time, the next trip of a request first, several Jobs matched together); a person may only name a robot.
 * The decision is shown as it was made (its own figures), the robots as they are now only while the Job has none.
 */
export function DispatchPanel({ job }: { job: JobDetailDto }) {
  const { can } = useAuth()
  const queryClient = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const canStart = (job.availableActions ?? []).some((a) => a.action === 'START' && a.allowed)
  const mayOperate = can(PERMISSIONS.jobOperate)
  const mayOverride = can(PERMISSIONS.dispatchOverride)
  const waitsForRobot = job.status === 'QUEUED' && !!job.reservedRobotId
  const reassign = (job.availableActions ?? []).find((a) => a.action === 'REASSIGN')
  const mayReassign = !!reassign?.allowed
  const [reassigning, setReassigning] = useState(false)

  const candidates = useQuery({
    queryKey: ['job', job.id, 'dispatch-candidates'],
    queryFn: () => getDispatchCandidates(job.id),
    enabled: canStart || waitsForRobot || reassigning,
    refetchInterval: canStart || waitsForRobot || reassigning ? 5000 : false,
  })
  const decisions = useQuery({
    queryKey: ['job', job.id, 'dispatch-decisions', job.status],
    queryFn: () => getDispatchDecisions(job.id),
  })
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['job', job.id] })
  const enqueue = useMutation({ mutationFn: () => enqueueJob(job.id), onSuccess: refresh })
  const release = useMutation({
    mutationFn: () => releaseJobReservation(job.id),
    onSuccess: refresh,
    onError: (failure) => setError(failure instanceof ApiError ? failure.message : t('Dispatch failed.')),
  })
  const dispatch = useMutation({
    mutationFn: (body: { robotId?: string; overrideReason?: string }) => dispatchJob(job.id, body),
    onSuccess: () => {
      setError(null)
      refresh()
    },
    onError: (failure) => setError(failure instanceof ApiError ? failure.message : t('Dispatch failed.')),
  })

  const giveTo = useMutation({
    mutationFn: (robotId: string | null) => reassignJob(job.id, robotId),
    onSuccess: () => {
      setError(null)
      setReassigning(false)
      refresh()
    },
    onError: (failure) => setError(failure instanceof ApiError ? failure.message : t('Dispatch failed.')),
  })

  const decision = (decisions.data ?? []).find((d) => d.type === 'SELECTED') ?? decisions.data?.[0]
  const reservedCode = candidates.data?.find((c) => c.robotId === job.reservedRobotId)?.robotCode

  const name = (candidate: DispatchCandidate) => {
    if (candidate.eligible || isWaitable(candidate)) {
      dispatch.mutate({ robotId: candidate.robotId })
      return
    }
    const reason = window.prompt(
      t('{robotCode}: {value}. Why is it safe to use it anyway?', { robotCode: candidate.robotCode, value: candidate.reasons.map(reasonText).join(', ') }),
    )?.trim()
    if (reason) dispatch.mutate({ robotId: candidate.robotId, overrideReason: reason })
  }

  return (
    <section className="mt-4 rounded-lg border border-outline-soft bg-surface p-6 shadow-float">
      <header className="flex items-baseline justify-between gap-3">
        <h2 className="text-xl font-book">{t('Dispatch')}</h2>
        {decision ? <span className="text-xs text-muted">{formatClock(decision.createdAt)}</span> : null}
      </header>

      {waitsForRobot ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md bg-amber-soft/50 px-3 py-2 text-sm">
          <StatusBadge tone="amber">{t('Waits for {robot}', { robot: reservedCode ?? t('the named robot') })}</StatusBadge>
          <span className="text-xs text-ink-2">
            {t('Named by a person at {time}. It starts on that robot as soon as the robot is free.', { time: formatClock(job.reservedAt ?? null) })}
          </span>
          {mayOperate ? (
            <Button size="sm" variant="ghost" disabled={release.isPending} onClick={() => release.mutate()}>
              {t('Let the system choose')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {canStart ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button size="sm" variant="primary" disabled={dispatch.isPending} onClick={() => dispatch.mutate({})}>{t('Start: the system chooses the robot')}</Button>
          {job.status === 'CREATED' ? (
            <Button size="sm" variant="ghost" disabled={enqueue.isPending} onClick={() => enqueue.mutate()}>
              {t('Go when a robot is free')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {mayReassign && mayOperate ? (
        <div className="mt-3 rounded-md bg-container px-3 py-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm">{t('The Job is paused with nothing on board: it can go to another robot.')}</span>
            <Button size="sm" variant={reassigning ? 'ghost' : 'surface'} onClick={() => setReassigning(!reassigning)}>
              {reassigning ? t('Close') : t('Reassign to another robot')}
            </Button>
          </div>
          {reassigning ? (
            <div className="mt-3 flex flex-col gap-2">
              <div>
                <Button size="sm" variant="primary" disabled={giveTo.isPending} onClick={() => giveTo.mutate(null)}>
                  {t('Let the system choose another robot')}
                </Button>
              </div>
              <p className="text-xs text-muted">{t('Or name a robot (a busy one is waited for):')}</p>
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-muted">
                  <tr>
                    <th className="py-1 font-normal">{t('Robot')}</th>
                    <th className="py-1 font-normal">{t('Way to the pickup')}</th>
                    <th className="py-1 font-normal">{t('Battery')}</th>
                    <th className="py-1 font-normal">{t('Score')}</th>
                    <th className="py-1 font-normal">{t('State')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(candidates.data ?? []).map((c) => {
                    const current = c.robotId === job.assignedRobotId
                    const usable = !current && (c.eligible || isWaitable(c))
                    return (
                      <tr key={c.robotId} className="border-t border-outline-soft">
                        <td className="py-2 font-mono">{c.robotCode}</td>
                        <td className="py-2 tabular-nums">{distanceText(c)}</td>
                        <td className="py-2 tabular-nums">{formatBattery(c.batteryPercent)}</td>
                        <td className="py-2 tabular-nums" title={scoreBreakdown(c)}>{c.eligible && c.score !== null ? c.score.toFixed(2) : '—'}</td>
                        <td className={cx('py-2 text-xs', current ? 'text-muted' : c.eligible ? 'text-green-ink' : isWaitable(c) ? 'text-amber-ink' : 'text-red-ink')}>
                          {current ? t('Its robot now') : c.eligible ? t('ready') : c.reasons.map(reasonText).join(', ')}
                        </td>
                        <td className="py-2 text-right">
                          {usable ? (
                            <Button size="sm" variant="surface" disabled={giveTo.isPending} onClick={() => giveTo.mutate(c.robotId)}>
                              {c.eligible ? t('Give it to {robot}', { robot: c.robotCode }) : t('Name it (wait for it)')}
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : reassign && !reassign.allowed && (job.status === 'PAUSED' || job.status === 'REASSIGNING') && reassign.reason !== 'forbidden' ? (
        <p className="mt-2 text-xs text-muted">{t('Not reassignable now: {reason}', { reason: reassignReasonText(reassign.reason) })}</p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
      {job.status === 'QUEUED' && job.blockingReason ? (
        <p className="mt-2 text-xs text-ink-2">{t('Not started yet: {reason}', { reason: blockingReasonText(job.blockingReason) })}</p>
      ) : null}

      {decision ? <DecisionView decision={decision} /> : <p className="mt-3 text-sm text-muted">{t('No decision yet')}</p>}

      {canStart || waitsForRobot ? (
        <>
          <h3 className="mt-5 text-sm font-medium">{t('If it started now')}</h3>
          <table className="mt-2 w-full text-left text-sm">
            <thead className="text-xs text-muted">
              <tr>
                <th className="py-1 font-normal">{t('Robot')}</th>
                <th className="py-1 font-normal">{t('Way to the pickup')}</th>
                <th className="py-1 font-normal">{t('Battery')}</th>
                <th className="py-1 font-normal">{t('Idle')}</th>
                <th className="py-1 font-normal">{t('Score')}</th>
                <th className="py-1 font-normal">{t('Eligibility')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(candidates.data ?? []).map((c) => (
                <tr key={c.robotId} className="border-t border-outline-soft">
                  <td className="py-2 font-mono">{c.robotCode}</td>
                  <td className="py-2 tabular-nums">{distanceText(c)}</td>
                  <td className="py-2 tabular-nums">
                    {formatBattery(c.batteryPercent)}
                    {c.batteryState === 'STALE' ? <span className="ml-1 text-xs text-muted">{t('(old)')}</span> : null}
                  </td>
                  <td className="py-2 tabular-nums">{idleText(c.idleSeconds)}</td>
                  <td className="py-2 tabular-nums" title={scoreBreakdown(c)}>{c.eligible && c.score !== null ? c.score.toFixed(2) : '—'}</td>
                  <td className="py-2">
                    {c.eligible ? (
                      <StatusBadge tone="green">{t('Eligible')}</StatusBadge>
                    ) : (
                      <span className={cx('text-xs', isWaitable(c) ? 'text-amber-ink' : 'text-red-ink')}>{c.reasons.map(reasonText).join(', ')}</span>
                    )}
                  </td>
                  <td className="py-2 text-right">
                    {canStart && (c.eligible || isWaitable(c) || (c.overridable && mayOverride)) ? (
                      <Button size="sm" variant={c.eligible ? 'surface' : 'ghost'} disabled={dispatch.isPending} onClick={() => name(c)}>
                        {c.eligible ? t('Name this robot') : isWaitable(c) ? t('Name it (wait for it)') : t('Override')}
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {candidates.data?.length === 0 ? <p className="mt-2 text-sm text-muted">{t('No robot on this map.')}</p> : null}
        </>
      ) : null}
    </section>
  )
}

/** One stored decision: who chose, why, every robot with its figures then and what became of it. */
function DecisionView({ decision }: { decision: DispatchDecision }) {
  const chosen = decision.candidates.find((c) => c.robotId === decision.selectedRobotId)
  const explanation = explainDecision(decision)
  return (
    <div className="mt-3">
      <p className="text-sm">
        <span className="font-medium">{decisionSourceText(decision)}</span>
        {chosen ? <span className="ml-1 font-mono">{chosen.robotCode}</span> : null}
        {decision.trigger === 'RECOVERY' ? <span className="ml-2 text-xs text-muted">{t('(second robot of a payload recovery)')}</span> : null}
      </p>
      {explanation ? <p className="mt-1 text-xs text-ink-2">ⓘ {explanation}</p> : null}

      <table className="mt-3 w-full text-left text-sm">
        <thead className="text-xs text-muted">
          <tr>
            <th className="py-1 font-normal">{t('Robot')}</th>
            <th className="py-1 font-normal">{t('Way to the pickup')}</th>
            <th className="py-1 font-normal">{t('Battery')}</th>
            <th className="py-1 font-normal">{t('Idle')}</th>
            <th className="py-1 font-normal">{t('Score')}</th>
            <th className="py-1 font-normal">{t('Outcome')}</th>
          </tr>
        </thead>
        <tbody>
          {decision.candidates.map((c) => {
            const selected = c.robotId === decision.selectedRobotId
            return (
              <tr key={c.robotId} className={cx('border-t border-outline-soft', selected && 'bg-blue-soft/40')}>
                <td className="py-2 font-mono">{c.robotCode}</td>
                <td className="py-2 tabular-nums">{distanceText(c)}</td>
                <td className="py-2 tabular-nums">{formatBattery(c.batteryPercent)}</td>
                <td className="py-2 tabular-nums">{idleText(c.idleSeconds)}</td>
                <td className="py-2 tabular-nums" title={scoreBreakdown(c)}>{c.score !== null && c.eligible ? c.score.toFixed(2) : '—'}</td>
                <td className={cx('py-2 text-xs', selected ? 'text-blue-ink' : c.eligible ? 'text-ink-2' : 'text-red-ink')}>
                  {selected ? '✔ ' : ''}
                  {outcomeText(c)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      {decision.alternatives && decision.alternatives.length > 1 ? (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-muted">{t('Pairings weighed ({count})', { count: decision.alternatives.length })}</summary>
          <ul className="mt-2 space-y-1">
            {decision.alternatives.map((a, index) => (
              <li key={index} className={cx('font-mono', a.chosen && 'text-blue-ink')}>
                {a.pairings.map((p) => `${p.jobNo} ← ${p.robotCode} (${p.score.toFixed(2)})`).join(', ')}
                {' · '}
                {t('total {total}', { total: a.total.toFixed(2) })}
                {a.chosen ? ` ✔ ${t('chosen')}` : ''}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}

function reassignReasonText(reason: string | null | undefined): string {
  switch (reason) {
    case 'payload_recovery_required':
      return t('cargo is on its robot (use a payload recovery)')
    case 'recovery_open':
      return t('a payload recovery is open')
    default:
      return reason ? reasonText(reason) : ''
  }
}
