import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  assignRecoveryOperator,
  assignRecoveryTechnician,
  clearRecoveryRobotOverride,
  decideRecovery,
  escalateRecovery,
  listRecoveryPeople,
  listRecoveryRobotCandidates,
  overrideRecoveryRobot,
  recallRecoveryRobot,
  setRecoveryPriority,
  type JobRecovery,
  type RecoveryDecision,
  type RecoveryPriority,
} from '@/shared/api/jobs'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatRelativeTime } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { reasonText as dispatchReasonText } from './dispatchText'
import { actionState, DECISION_LABEL, DECISIONS_FOR, EXCEPTION_LABEL, PRIORITY_LABEL, reasonText, waitingText } from './recoveryModel'

type Act = (run: () => Promise<unknown>) => void

/**
 * 🧭 The Administrator's part of a recovery: never a step on the floor, only the people in charge, the priority, another
 * rescue robot (still checked like any choice) and the decisions on what the system cannot decide.
 */
export function RecoveryAdminBox({ recovery, act, busy, robotCode, initialTab }: {
  recovery: JobRecovery
  act: Act
  busy: boolean
  robotCode: (id: string | null | undefined) => string
  initialTab?: 'people' | 'robot' | 'decide'
}) {
  const ref = { caseId: recovery.id, version: recovery.version }
  const jobId = recovery.jobId
  const names = recovery.names ?? {}
  const who = (id: string | null | undefined) => (id ? names[id] ?? id.slice(0, 8) : '—')
  const decide = actionState(recovery, 'DECIDE')
  const [decision, setDecision] = useState<RecoveryDecision | ''>('')
  const [note, setNote] = useState('')
  const [escalateNote, setEscalateNote] = useState('')
  const [tab, setTab] = useState<'people' | 'robot' | 'decide'>(initialTab ?? (recovery.exceptionKind ? 'decide' : 'people'))
  const staff = useQuery({ queryKey: ['recovery-people', 'STAFF'], queryFn: () => listRecoveryPeople('STAFF'), enabled: tab === 'people' })
  const techs = useQuery({ queryKey: ['recovery-people', 'TECHNICIAN'], queryFn: () => listRecoveryPeople('TECHNICIAN'), enabled: tab === 'people' })
  const robots = useQuery({
    queryKey: ['job', jobId, 'recovery', 'robots'],
    queryFn: () => listRecoveryRobotCandidates(jobId),
    enabled: tab === 'robot',
    refetchInterval: tab === 'robot' ? 5_000 : false,
  })
  if (!decide.allowed && decide.reason === 'forbidden') return null

  const choices = recovery.exceptionKind ? DECISIONS_FOR[recovery.exceptionKind] : DECISIONS_FOR.ESCALATED
  const override = actionState(recovery, 'OVERRIDE_ROBOT')
  const recall = actionState(recovery, 'RECALL')
  const clear = actionState(recovery, 'CLEAR_OVERRIDE')

  return (
    <div className="mt-4 rounded-md border border-blue/30 bg-blue-soft/20 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">🧭 {t('Administrator')}</span>
        <span className="text-muted">{t('People, priority, rescue robot and decisions. Floor steps stay with staff and technicians.')}</span>
      </div>

      {recovery.exceptionKind ? (
        <p className="mt-2 rounded-sm bg-red-soft px-2 py-1 text-red-ink">
          ⚠️ {t(EXCEPTION_LABEL[recovery.exceptionKind])}
          {recovery.escalationReason ? ` — ${recovery.escalationReason}` : ''}
          {recovery.escalatedAt ? ` (${formatRelativeTime(recovery.escalatedAt)})` : ''}
        </p>
      ) : null}
      {recovery.waitingReason && recovery.status === 'OPEN' ? (
        <p className="mt-2 text-amber-ink">⏳ {waitingText(recovery.waitingReason)}{recovery.waitingSince ? ` · ${formatRelativeTime(recovery.waitingSince)}` : ''}</p>
      ) : null}
      {recovery.decision ? (
        <p className="mt-2 text-muted">✅ {t('Decided')}: {t(DECISION_LABEL[recovery.decision.decision])}{recovery.decision.note ? ` — ${recovery.decision.note}` : ''}</p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-1">
        {([['people', t('👥 People')], ['robot', t('🤖 Priority & robot')], ['decide', t('⚖️ Decide')]] as const).map(([key, label]) => (
          <button key={key} type="button" onClick={() => setTab(key)}
            className={cx('rounded-full px-3 py-1', tab === key ? 'bg-blue text-white' : 'bg-container-high text-muted')}>{label}</button>
        ))}
      </div>

      {tab === 'people' ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted">🔧 {t('Technician in charge')}: <b>{recovery.technicianId ? who(recovery.technicianId) : t('any technician of the robot')}</b></span>
            <select className={controlClass('sm')} value={recovery.technicianId ?? ''} disabled={busy}
              onChange={(e) => act(() => assignRecoveryTechnician(jobId, ref, e.target.value || null))}>
              <option value="">{t('Any technician the robot is assigned to')}</option>
              {(techs.data?.items ?? []).map((p) => {
                const scoped = !recovery.fromRobotId || p.robotIds.includes(recovery.fromRobotId)
                return <option key={p.id} value={p.id} disabled={!scoped}>{p.name}{scoped ? '' : ` — ${t('not assigned to this robot')}`}</option>
              })}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted">📦 {t('Staff in charge of the cargo')}: <b>{who(recovery.claimedBy)}</b>
              {recovery.pendingOperatorId ? <> → <b>{who(recovery.pendingOperatorId)}</b> ({t('takes over once they scan the cargo')})</> : null}</span>
            <select className={controlClass('sm')} value="" disabled={busy}
              onChange={(e) => e.target.value && act(() => assignRecoveryOperator(jobId, ref, e.target.value))}>
              <option value="">{t('Give the case to…')}</option>
              {(staff.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <span className="text-[11px] text-muted">{t('The cargo never changes hands by itself: the new person scans it from the current one.')}</span>
          </label>
        </div>
      ) : null}

      {tab === 'robot' ? (
        <div className="mt-3 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted">{t('Priority')}:</span>
            {(['NORMAL', 'HIGH'] as RecoveryPriority[]).map((p) => (
              <Button key={p} size="sm" variant={recovery.priority === p ? 'primary' : 'surface'} disabled={busy || recovery.priority === p}
                onClick={() => act(() => setRecoveryPriority(jobId, ref, p))}>{t(PRIORITY_LABEL[p])}</Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {recovery.toRobotId ? (
              <>
                <span>🤖 {t('{robot} is on its way', { robot: robotCode(recovery.toRobotId) })}</span>
                {recall.allowed ? <Button size="sm" variant="dangerGhost" disabled={busy} onClick={() => act(() => recallRecoveryRobot(jobId, ref))}>{t('Call it back (the system chooses again)')}</Button> : null}
              </>
            ) : recovery.rescue?.mode === 'ROBOT' ? (
              <>
                <span>🤖 {t('Waiting for {robot} (named by an administrator)', { robot: robotCode(recovery.rescue.robotId) })}</span>
                {clear.allowed ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => clearRecoveryRobotOverride(jobId, ref))}>{t('Back to the system’s choice')}</Button> : null}
              </>
            ) : (
              <span className="text-muted">🤖 {t('The system chooses the rescue robot and the transfer point.')}</span>
            )}
          </div>
          {override.allowed ? (
            <table className="w-full text-left">
              <thead className="text-muted">
                <tr><th className="py-1 font-normal">{t('Robot')}</th><th className="py-1 font-normal">{t('State')}</th><th /></tr>
              </thead>
              <tbody>
                {(robots.data?.items ?? []).map((r) => (
                  <tr key={r.robotId} className="border-t border-outline-soft">
                    <td className="py-1.5 font-mono">{r.robotCode}{r.suggested ? <span className="ml-1 text-blue-ink">★ {t('system choice')}</span> : null}</td>
                    <td className={cx('py-1.5', r.eligible ? 'text-green-ink' : r.waitable ? 'text-amber-ink' : 'text-red-ink')}>
                      {r.eligible ? t('ready') : r.reasons.map(dispatchReasonText).join(', ')}
                    </td>
                    <td className="py-1.5 text-right">
                      {r.eligible || r.waitable ? (
                        <Button size="sm" variant="surface" disabled={busy} onClick={() => act(() => overrideRecoveryRobot(jobId, ref, r.robotId))}>
                          {r.eligible ? t('Send {robot} instead', { robot: r.robotCode }) : t('Name it (waits until it is free)')}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : override.reason ? <p className="text-muted">{reasonText(override.reason)}</p> : null}
        </div>
      ) : null}

      {tab === 'decide' ? (
        <div className="mt-3 flex flex-col gap-2">
          {(recovery.discrepancies ?? []).length > 0 ? (
            <ul className="flex flex-col gap-1">
              {(recovery.discrepancies ?? []).map((d) => (
                <li key={d.containerId}>
                  {d.kind === 'MISSING' ? '❓' : '💥'} <b>{d.barcode ?? d.containerId.slice(0, 8)}</b> {d.kind === 'MISSING' ? t('missing') : t('damaged')}
                  {d.note ? ` — ${d.note}` : ''} · {t('reported by {who}', { who: who(d.reportedBy) })}
                  {d.decision ? ` · ✅ ${t(DECISION_LABEL[d.decision])}` : ''}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-col gap-1">
            {choices.map((c) => (
              <label key={c} className="flex items-center gap-2">
                <input type="radio" name={`decision-${recovery.id}`} checked={decision === c} onChange={() => setDecision(c)} />
                {t(DECISION_LABEL[c])}
              </label>
            ))}
          </div>
          <input className={controlClass('sm', 'max-w-md')} placeholder={t('Why (staff see it)')} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" disabled={busy || !decision || !decide.allowed}
              onClick={() => decision && act(() => decideRecovery(jobId, ref, decision, note || undefined))}>{t('Decide')}</Button>
            <span className="ml-4 text-muted">{t('or')}</span>
            <input className={controlClass('sm', 'w-56')} placeholder={t('Escalation note')} value={escalateNote} maxLength={500} onChange={(e) => setEscalateNote(e.target.value)} />
            <Button size="sm" variant="outline" disabled={busy}
              onClick={() => act(() => escalateRecovery(jobId, ref, escalateNote || t('Escalated by an administrator'), true))}>{t('Escalate (HIGH)')}</Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
