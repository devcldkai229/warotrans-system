import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ApiError } from '@/shared/api/client'
import { listRobots, startMaintenance } from '@/shared/api/fleet'
import {
  assessRecovery,
  carryRecoverySource,
  claimRecovery,
  confirmRecoveryTransfer,
  getJobRecovery,
  listRecoveryEndpointCandidates,
  releaseRecovery,
  reportRecoveryRobotRecovered,
  requestRecovery,
  unloadRecoveryCargo,
  type JobDetailDto,
  type JobRecovery,
  type RecoveryContainer,
} from '@/shared/api/jobs'
import { createTicket } from '@/shared/api/tickets'
import { msg, t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatIsoDateTime, formatRelativeTime } from '@/shared/lib/format'
import { usePaths } from '@/shared/routing/usePaths'
import { Button } from '@/shared/ui/Button'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { controlClass } from '@/shared/ui/controlClass'
import { useAuth } from '@/features/auth/authContext'
import { ROLES } from '@/shared/auth/roles'
import { RecoveryAdminBox } from './RecoveryAdminBox'
import { ForRoles } from '@/features/auth/RequireRoles'
import {
  actionState,
  BROKEN_PARTS,
  HOLDER_LABEL,
  matchScan,
  PRIORITY_LABEL,
  reasonText,
  waitingText,
  recoverySteps,
  scansOf,
  type RecoveryStepKey,
  type StepState,
} from './recoveryModel'

const errorText = (failure: unknown) => (failure instanceof ApiError || failure instanceof Error ? failure.message : String(failure))

type Endpoints = { id: string; code: string; name?: string | null }[]
type CaseRef = { caseId: string; version: number }
type Act = (run: () => Promise<unknown>) => void

/**
 * Payload recovery of one Job (the robot broke down for good with cargo on board), each step with its owner:
 * 1 the technician confirms it cannot move (it is held), 2-3 staff take on the case and scan the cargo off it,
 * 4 the technician carries the robot to a parking place (it sets its place there, so other robots drive on),
 * 5 the system chooses a rescue robot and the transfer point, 6-7 staff scan the cargo onto it and resume the Job.
 * The Administrator only assigns people, sets the priority, names another robot and decides exceptions. Staff work on the
 * mobile app; here their steps are shown, not done. Every button follows what the server allows (availableActions).
 */
export function JobRecoveryPanel({
  job,
  endpoints,
  containerLabel,
}: {
  job: JobDetailDto
  endpoints: Endpoints
  containerLabel: (id: string) => string
}) {
  const queryClient = useQueryClient()
  const inRecovery = job.status === 'RECOVERY_REQUIRED'
  const recoveryQuery = useQuery({
    queryKey: ['job', job.id, 'recovery'],
    queryFn: () => getJobRecovery(job.id),
    refetchInterval: inRecovery || job.failureCode === 'payload_transferred' ? 3_000 : false,
  })
  const robots = useQuery({ queryKey: ['fleet-robots', 'recovery'], queryFn: () => listRobots({ take: 100 }), staleTime: 15_000 })
  const robotCode = (id: string | null | undefined) =>
    (id && robots.data?.items.find((r) => r.id === id)?.code) || (id ? id.slice(0, 8) : '—')
  const robotStatus = (id: string | null | undefined) => (id ? robots.data?.items.find((r) => r.id === id)?.status : undefined)
  const endpointCode = (id: string | null | undefined) =>
    (id && endpoints.find((e) => e.id === id)?.code) || (id ? id.slice(0, 8) : '—')

  const [error, setError] = useState<string | null>(null)
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: () => setError(null),
    onError: (failure) => setError(errorText(failure)),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['job', job.id] })
      void queryClient.invalidateQueries({ queryKey: ['jobs'] })
      void queryClient.invalidateQueries({ queryKey: ['fleet-robots'] })
    },
  })

  const recovery = recoveryQuery.data?.recovery ?? null
  const hasCargo = job.containers?.some((c) => c.status === 'ONBOARD') ?? false
  const transferredWaiting = recovery?.status === 'TRANSFERRED' && job.status === 'PAUSED' && job.failureCode === 'payload_transferred'

  // A paused Job with cargo on board and no open case: ask for a recovery (staff or technician).
  if (!recovery || (recovery.resolvedAt && !inRecovery && !transferredWaiting)) {
    if (job.status !== 'PAUSED' || !hasCargo || job.failureCode === 'payload_transferred') return null
    return (
      <section className="mb-6 rounded-md border border-outline-soft bg-surface p-4 text-sm">
        <h2 className="font-medium">{t('Payload recovery')}</h2>
        <p className="mt-1 text-xs text-muted">
          {t('The Job is paused with cargo on board. If its robot is broken and cannot move any more, ask for a payload recovery: people take the cargo off, carry the robot to a parking place, and a second robot delivers the cargo on the same Job.')}
        </p>
        <Button size="sm" variant="primary" className="mt-3" disabled={act.isPending}
          onClick={() => act.mutate(() => requestRecovery(job.id, t('Requested from the console')))}>{t('Request payload recovery')}</Button>
        {error ? <p className="mt-2 text-xs text-red-ink">{error}</p> : null}
      </section>
    )
  }

  return (
    <RecoveryCase job={job} recovery={recovery} containerLabel={containerLabel} robotCode={robotCode} robotStatus={robotStatus}
      endpointCode={endpointCode} act={(run) => act.mutate(run)} busy={act.isPending} error={error} />
  )
}

function RecoveryCase({
  job, recovery, containerLabel, robotCode, robotStatus, endpointCode, act, busy, error,
}: {
  job: JobDetailDto
  recovery: JobRecovery
  containerLabel: (id: string) => string
  robotCode: (id: string | null | undefined) => string
  robotStatus: (id: string | null | undefined) => string | undefined
  endpointCode: (id: string | null | undefined) => string
  act: Act
  busy: boolean
  error: string | null
}) {
  const paths = usePaths()
  const ref: CaseRef = { caseId: recovery.id, version: recovery.version }
  const steps = recoverySteps(recovery, job)
  const state = (key: RecoveryStepKey): StepState => steps.find((s) => s.key === key)?.state ?? 'todo'
  const failed = robotCode(recovery.fromRobotId)
  const rescuer = robotCode(recovery.toRobotId)
  const cancelled = ['CANCELLED', 'RESOLVED_MANUALLY', 'DELIVERED_BY_HAND', 'RETURNED_TO_STORAGE', 'QUARANTINED', 'RESUMED_SAME_ROBOT']
    .includes(recovery.status)

  return (
    <section className="mb-6 rounded-md border border-red/30 bg-surface p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-medium">{t('Payload recovery: the robot broke down and cannot move')}</h2>
          <p className="mt-0.5 text-xs text-muted">
            {t('Failed robot')}{' '}
            <Link className="font-medium underline underline-offset-2" to={paths.fleet(failed)}>{failed}</Link>
            {recovery.fault?.x != null && recovery.fault?.y != null
              ? ` · ${t('last seen at')} x ${recovery.fault.x.toFixed(2)}, y ${recovery.fault.y.toFixed(2)}${recovery.fault.seenAt ? ` (${formatRelativeTime(recovery.fault.seenAt)})` : ''}`
              : ''}
            {' · '}{t('opened')} {formatIsoDateTime(recovery.createdAt)}
          </p>
        </div>
        <StatusBadge tone={cancelled ? 'grey' : steps.every((s) => s.state === 'done') ? 'green' : 'amber'} withDot>
          {cancelled ? t('Closed without a second robot')
            : steps.every((s) => s.state === 'done') ? t('Done')
            : t('Step {n} of {total}', { n: steps.findIndex((s) => s.state !== 'done') + 1, total: steps.length })}
        </StatusBadge>
      </div>

      <CargoStrip recovery={recovery} containerLabel={containerLabel} robotCode={robotCode} />

      {cancelled ? (
        <p className="mt-3 text-xs text-muted">{t(CLOSED_LABEL[recovery.status] ?? recovery.status.replaceAll('_', ' '))}{recovery.note ? ` · ${recovery.note}` : ''}</p>
      ) : (
        <ol className="mt-4 flex flex-col gap-2">
          <Step n={1} state={state('ASSESS')} who={t('🔧 Technician')} title={t('Confirm the robot cannot move')}
            meaning={t('The technician checks the robot and confirms it cannot drive any more. The system holds it (STOP) so it never moves while people work at it.')}
            done={recovery.assessment ? <>{t('Confirmed')}{recovery.assessment.note ? `: ${recovery.assessment.note}` : ''}</> : null}>
            <AssessStep job={job} recovery={recovery} refCase={ref} act={act} busy={busy} failed={failed} />
          </Step>
          <RobotRecovered recovery={recovery} refCase={ref} act={act} busy={busy} failed={failed} />

          <Step n={2} state={state('CLAIM')} who={t('📦 Staff')} title={t('Take on the case')}
            meaning={t('One staff member handles the cargo (unload, load, resume) so two people never act on the same cargo at once.')}
            done={<ClaimDone recovery={recovery} refCase={ref} act={act} busy={busy} />}>
            <ClaimStep recovery={recovery} refCase={ref} act={act} busy={busy} />
          </Step>

          <Step n={3} state={state('UNLOAD')} who={t('📦 Staff')} title={t('Take the cargo off the failed robot')}
            meaning={t('Scan each container as you lift it off {robot}. You hold the cargo from now on; warehouse stock does not change (it is still on its way).', { robot: failed })}
            done={t('All cargo is off {robot}', { robot: failed })}>
            <UnloadStep recovery={recovery} refCase={ref} act={act} busy={busy} containerLabel={containerLabel} job={job} />
          </Step>

          <Step n={4} state={state('CARRY')} who={t('🔧 Technician')} title={t('Carry the robot to a parking place')}
            meaning={t('Carry {robot} to a free parking place, then confirm here. The robot sets its place there (localize), so the way it blocked opens; the system then asks for a rescue robot.', { robot: failed })}
            done={recovery.sourceEndpointId ? t('{robot} stands at {place} (place set)', { robot: failed, place: endpointCode(recovery.sourceEndpointId) }) : null}>
            <CarryStep job={job} recovery={recovery} refCase={ref} act={act} busy={busy} failed={failed} />
          </Step>

          <Step n={5} state={state('SEND')} who={t('🤖 System')} title={t('A rescue robot comes')}
            meaning={t('The system chooses the robot and the transfer point. With NORMAL priority the robot first finishes the work queued before; HIGH sends it first.')}
            done={recovery.toRobotId
              ? recovery.robotArrived
                ? t('{robot} is waiting at {place}', { robot: rescuer, place: endpointCode(recovery.recoveryEndpointId) })
                : t('{robot} is on its way to {place}', { robot: rescuer, place: endpointCode(recovery.recoveryEndpointId) })
              : null}>
            <SystemStep recovery={recovery} robotCode={robotCode} endpointCode={endpointCode} />
          </Step>

          <Step n={6} state={state('LOAD')} who={t('📦 Staff')} title={t('Load the cargo onto the second robot')}
            meaning={t('When {robot} stands at the transfer point, put every container on it, scan each one and confirm. The Job then belongs to {robot}.', { robot: recovery.toRobotId ? rescuer : t('the second robot') })}
            done={recovery.status === 'TRANSFERRED' ? t('All cargo is on {robot}', { robot: rescuer }) : null}>
            <LoadStep recovery={recovery} refCase={ref} act={act} busy={busy} containerLabel={containerLabel} rescuer={rescuer} />
          </Step>

          <Step n={7} state={state('RESUME')} who={t('📦 Staff')} title={t('Resume the Job')}
            meaning={t('{robot} delivers the cargo to where the Job was going. The failed robot goes to maintenance until a technician returns it to service.', { robot: recovery.toRobotId ? rescuer : t('the second robot') })}
            done={job.status === 'RUNNING' || job.status === 'COMPLETED' ? t('Resumed: {robot} is delivering', { robot: rescuer }) : null}>
            <ResumeStep job={job} recovery={recovery} act={act} busy={busy} rescuer={rescuer} failed={failed}
              failedInMaintenance={robotStatus(recovery.fromRobotId) === 'MAINTENANCE'} />
          </Step>
        </ol>
      )}

      {/* Assign people, override the robot, decide: Admin only (the server answers 403 to anyone else). */}
      {!cancelled && recovery.resolvedAt === null ? <ForRoles roles={ROLES.admin}><RecoveryAdminBox recovery={recovery} act={act} busy={busy} robotCode={robotCode} /></ForRoles> : null}
      {error ? <p className="mt-3 rounded-sm bg-red-soft px-2 py-1 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

/** How a case ended without a second robot: delivered, back on shelves, kept aside, a mix, or the robot carried on. */
const CLOSED_LABEL: Record<string, string> = {
  DELIVERED_BY_HAND: msg('✅ Delivered by hand at the destination'),
  RETURNED_TO_STORAGE: msg('📦 Returned to storage (on its shelves)'),
  QUARANTINED: msg('🚧 Kept aside under container issues'),
  RESOLVED_MANUALLY: msg('Closed by hand (part delivered, returned or kept aside)'),
  RESUMED_SAME_ROBOT: msg('🤖 The robot works again and carries its own cargo on'),
  CANCELLED: msg('Cancelled'),
}

// ------------------------------------------------------------------ layout pieces

function Step({
  n, state, who, title, meaning, done, children,
}: {
  n: number
  state: StepState
  who: string
  title: string
  meaning: string
  done: ReactNode
  children: ReactNode
}) {
  return (
    <li className={cx('rounded-md border p-3',
      state === 'current' ? 'border-blue/40 bg-blue-soft/40' : state === 'done' ? 'border-outline-soft bg-surface' : 'border-outline-soft bg-container/40')}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={cx('flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
          state === 'done' ? 'bg-green-soft text-green-ink' : state === 'current' ? 'bg-blue text-white' : 'bg-container-high text-muted')}>
          {state === 'done' ? '✓' : n}
        </span>
        <span className={cx('font-medium', state === 'todo' && 'text-muted')}>{title}</span>
        <span className="rounded-full bg-container-high px-2 py-0.5 text-[11px] text-muted">{who}</span>
        <span className="ml-auto text-[11px]">
          {state === 'done' ? <span className="text-green-ink">{t('Done')}</span>
            : state === 'current' ? <span className="font-medium text-blue-ink">{t('Now')}</span>
            : <span className="text-muted">{t('Later')}</span>}
        </span>
      </div>
      {state === 'current' ? (
        <>
          <p className="mt-1.5 text-xs text-muted">{meaning}</p>
          <div className="mt-2">{children}</div>
        </>
      ) : state === 'done' && done ? (
        <div className="mt-1 pl-8 text-xs text-muted">{done}</div>
      ) : null}
    </li>
  )
}

function Blocked({ reason }: { reason: string | null }) {
  return reason && reason !== 'forbidden' ? <p className="mt-1 text-[11px] text-amber-ink">{reasonText(reason)}</p> : null
}

/** A step of another role: shown, not done here (staff work on the mobile app). */
function NoRight() {
  return <p className="text-[11px] text-muted">{t('Not your role: the person in charge does this step (staff on the mobile app).')}</p>
}

function CargoStrip({ recovery, containerLabel, robotCode }: {
  recovery: JobRecovery
  containerLabel: (id: string) => string
  robotCode: (id: string | null | undefined) => string
}) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted">{t('Cargo')}:</span>
      {(recovery.containers ?? []).map((c) => (
        <span key={c.containerId} className="rounded-sm bg-container px-2 py-0.5">
          <span className="font-medium">{containerLabel(c.containerId)}</span>
          <span className="text-muted"> · {t(HOLDER_LABEL[c.holderType] ?? c.holderType)}{c.holderType === 'ROBOT' ? ` ${robotCode(c.holderId)}` : ''}</span>
        </span>
      ))}
    </div>
  )
}

/** Scan box: type or scan labels of the given containers; Enter adds. */
function ScanBox({ containers, scanned, setScanned, containerLabel }: {
  containers: RecoveryContainer[]
  scanned: Set<string>
  setScanned: (next: Set<string>) => void
  containerLabel: (id: string) => string
}) {
  const [scan, setScan] = useState('')
  const [miss, setMiss] = useState(false)
  const add = () => {
    const found = matchScan(containers, scan)
    setMiss(!found && scan.trim() !== '')
    if (found) setScanned(new Set(scanned).add(found.containerId))
    setScan('')
  }
  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <input className={controlClass('sm', 'w-56')} placeholder={t('Scan or type a container label')} value={scan} autoFocus
          onChange={(e) => setScan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') add() }} />
        <Button size="sm" variant="tonal" onClick={add} disabled={!scan.trim()}>{t('Add')}</Button>
        <span className="text-muted">{t('{n} of {total} scanned', { n: containers.filter((c) => scanned.has(c.containerId)).length, total: containers.length })}</span>
      </div>
      {miss ? <span className="text-red-ink">{t('That label is not one of these containers')}</span> : null}
      <ul className="flex flex-wrap gap-1">
        {containers.map((c) => (
          <li key={c.containerId} className={cx('rounded-sm px-2 py-0.5', scanned.has(c.containerId) ? 'bg-green-soft text-green-ink' : 'bg-container')}>
            {scanned.has(c.containerId) ? '✓ ' : ''}{containerLabel(c.containerId)}
          </li>
        ))}
      </ul>
    </div>
  )
}

// ------------------------------------------------------------------ the steps

function AssessStep({ job, recovery, refCase, act, busy, failed }: {
  job: JobDetailDto; recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean; failed: string
}) {
  const assess = actionState(recovery, 'ASSESS')
  const [parts, setParts] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')
  if (!assess.allowed) return assess.reason === 'forbidden' || assess.reason === null ? <NoRight /> : <Blocked reason={assess.reason} />
  const summary = [...parts].map((p) => t(p)).join(', ')
  return (
    <div className="flex flex-col gap-2 text-xs">
      <p className="font-medium">{t('What is broken? (tick what you saw)')}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {BROKEN_PARTS.map((part) => (
          <label key={part} className="flex items-center gap-1.5">
            <input type="checkbox" checked={parts.has(part)}
              onChange={(e) => setParts((all) => { const next = new Set(all); if (e.target.checked) next.add(part); else next.delete(part); return next })} />
            {t(part)}
          </label>
        ))}
      </div>
      <input className={controlClass('sm')} placeholder={t('Note (what was seen, what was done)')} value={note} maxLength={900}
        onChange={(e) => setNote(e.target.value)} />
      <div>
        <Button size="sm" variant="danger" disabled={busy}
          onClick={() => act(async () => {
            const text = [summary, note.trim()].filter(Boolean).join(' — ') || undefined
            const done = await assessRecovery(job.id, refCase, 'MANUAL_RECOVERY_REQUIRED',
              BROKEN_PARTS.map((p) => ({ item: p, ok: !parts.has(p) })), text)
            // Kept as a diagnosis ticket of the robot too.
            if (recovery.fromRobotId) {
              await createTicket(recovery.fromRobotId, {
                type: 'DIAGNOSTIC',
                title: `${t('Payload recovery')} ${job.jobNo}: ${t('the robot cannot move')}`,
                description: text,
                jobId: job.id,
              }).catch(() => undefined)
            }
            return done
          })}>{t('{robot} cannot move: confirm and hold it (STOP)', { robot: failed })}</Button>
      </div>
    </div>
  )
}

/** Technician: the failed robot works again before its cargo was taken off: an administrator decides whether it carries on. */
function RobotRecovered({ recovery, refCase, act, busy, failed }: {
  recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean; failed: string
}) {
  const report = actionState(recovery, 'REPORT_RECOVERED')
  const [note, setNote] = useState('')
  if (!report.allowed) return null
  return (
    <li className="rounded-md border border-outline-soft p-3 text-xs">
      <p className="font-medium">🔧 {t('{robot} works again? (restarted, localized, cargo still on it)', { robot: failed })}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input className={controlClass('sm', 'w-64')} placeholder={t('What was done')} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        <Button size="sm" variant="outline" disabled={busy}
          onClick={() => act(() => reportRecoveryRobotRecovered(recovery.jobId, refCase, note || undefined))}>
          {t('Report: it works again (an administrator decides)')}
        </Button>
      </div>
    </li>
  )
}

function ClaimDone({ recovery, refCase, act, busy }: { recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean }) {
  const release = actionState(recovery, 'RELEASE')
  return (
    <span className="flex flex-wrap items-center gap-2">
      {release.allowed || release.reason === 'recovery_target_assigned' ? t('You handle this case') : t('Someone else handles this case')}
      {release.allowed ? (
        <button type="button" className="underline underline-offset-2" disabled={busy}
          onClick={() => act(() => releaseRecovery(recovery.jobId, refCase))}>{t('hand it back')}</button>
      ) : null}
    </span>
  )
}

function ClaimStep({ recovery, refCase, act, busy }: { recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean }) {
  const claim = actionState(recovery, 'CLAIM')
  if (claim.allowed) {
    return <Button size="sm" variant="primary" disabled={busy} onClick={() => act(() => claimRecovery(recovery.jobId, refCase))}>{t('I take on this case')}</Button>
  }
  if (claim.reason === 'recovery_claimed') return <p className="text-xs text-amber-ink">{t('Someone else handles this case: only they can do the next steps.')}</p>
  return claim.reason === 'forbidden' ? <NoRight /> : <Blocked reason={claim.reason} />
}

function UnloadStep({ job, recovery, refCase, act, busy, containerLabel }: {
  job: JobDetailDto; recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean; containerLabel: (id: string) => string
}) {
  const unload = actionState(recovery, 'UNLOAD')
  const [scanned, setScanned] = useState<Set<string>>(new Set())
  const onFailed = useMemo(() => (recovery.containers ?? []).filter((c) => c.holderType === 'ROBOT' && c.holderId === recovery.fromRobotId),
    [recovery.containers, recovery.fromRobotId])
  if (!unload.allowed) return unload.reason === 'forbidden' ? <NoRight /> : <Blocked reason={unload.reason} />
  const ready = scansOf(onFailed, scanned)
  return (
    <div className="flex flex-col gap-2">
      <ScanBox containers={onFailed} scanned={scanned} setScanned={setScanned} containerLabel={containerLabel} />
      <div>
        <Button size="sm" variant="primary" disabled={busy || ready.length === 0}
          onClick={() => act(async () => {
            const done = await unloadRecoveryCargo(job.id, refCase, ready, 'STAFF', undefined, t('taken off the failed robot by hand'))
            setScanned(new Set())
            return done
          })}>
          {ready.length === onFailed.length && ready.length > 0
            ? t('All {n} container(s) are off the robot: confirm', { n: ready.length })
            : t('{n} scanned container(s) are off the robot: confirm', { n: ready.length })}
        </Button>
      </div>
    </div>
  )
}

function CarryStep({ job, recovery, refCase, act, busy, failed }: {
  job: JobDetailDto; recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean; failed: string
}) {
  const carry = actionState(recovery, 'SOURCE_CARRY')
  const [placeId, setPlaceId] = useState('')
  const points = useQuery({
    queryKey: ['job', job.id, 'recovery', 'points', 'SOURCE'],
    queryFn: () => listRecoveryEndpointCandidates(job.id, true),
    enabled: carry.allowed,
  })
  if (!carry.allowed) return carry.reason === 'forbidden' ? <NoRight /> : <Blocked reason={carry.reason} />
  const items = points.data?.items ?? []
  const usable = (p: (typeof items)[number]) => !p.unsuitable || p.unsuitable === 'failed_robot_there' || p.unsuitable === 'no_path'
  const parks = items.filter((p) => p.endpointType === 'PARK')
  const others = items.filter((p) => p.endpointType !== 'PARK')
  const chosen = items.find((p) => p.endpointId === placeId)
  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select className={controlClass('sm', 'w-auto min-w-56')} value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
          <option value="">{t('Parking place the robot was carried to…')}</option>
          {[[t('Parking places'), parks] as const, [t('Other stand-aside points'), others] as const].map(([label, list]) =>
            list.length ? (
              <optgroup key={label} label={label}>
                {list.map((p) => (
                  <option key={p.endpointId} value={p.endpointId} disabled={!usable(p)}>
                    {p.name || p.code} ({p.code}){p.unsuitable && !usable(p) ? ` — ${reasonText(p.unsuitable)}` : ''}
                  </option>
                ))}
              </optgroup>
            ) : null)}
        </select>
      </div>
      <div>
        <Button size="sm" variant="primary" disabled={busy || !placeId}
          onClick={() => act(() => carryRecoverySource(job.id, refCase, placeId))}>
          {chosen ? t('{robot} now stands at {place}: confirm', { robot: failed, place: chosen.code }) : t('Choose the parking place first')}
        </Button>
      </div>
    </div>
  )
}

/** Step 5: the system's choice, what it waits for, and who comes (an Administrator may change it in the box below). */
function SystemStep({ recovery, robotCode, endpointCode }: {
  recovery: JobRecovery
  robotCode: (id: string | null | undefined) => string
  endpointCode: (id: string | null | undefined) => string
}) {
  if (recovery.toRobotId) {
    return (
      <p className="text-xs">
        🤖 {t('{robot} is on its way to {place}. Wait for it there.', { robot: robotCode(recovery.toRobotId), place: endpointCode(recovery.recoveryEndpointId) })}
        {recovery.rescue ? <span className="ml-1 text-muted">({recovery.rescue.mode === 'SYSTEM' ? t('chosen by the system') : t('named by an administrator')})</span> : null}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p className="text-amber-ink">
        🤖 {recovery.rescue?.mode === 'ROBOT'
          ? t('Waiting for {robot}: an administrator named it; it comes once it has finished its own work.', { robot: robotCode(recovery.rescue.robotId) })
          : t('The system is choosing a robot and a transfer point…')}
      </p>
      {recovery.waitingReason ? <p className="text-muted">⏳ {waitingText(recovery.waitingReason)}</p> : null}
      <p className="text-muted">{t('Priority')}: {t(PRIORITY_LABEL[recovery.priority ?? 'NORMAL'])}</p>
    </div>
  )
}

function LoadStep({ recovery, refCase, act, busy, containerLabel, rescuer }: {
  recovery: JobRecovery; refCase: CaseRef; act: Act; busy: boolean; containerLabel: (id: string) => string; rescuer: string
}) {
  const confirm = actionState(recovery, 'CONFIRM')
  const [scanned, setScanned] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')
  const containers = recovery.containers ?? []
  if (!recovery.robotArrived) return <p className="text-xs text-muted">{t('Waiting for {robot} to reach the transfer point…', { robot: rescuer })}</p>
  if (!confirm.allowed) return confirm.reason === 'forbidden' ? <NoRight /> : <Blocked reason={confirm.reason} />
  const allScanned = scansOf(containers, scanned).length === containers.length
  return (
    <div className="flex flex-col gap-2 text-xs">
      <ScanBox containers={containers} scanned={scanned} setScanned={setScanned} containerLabel={containerLabel} />
      <input className={controlClass('sm', 'max-w-md')} placeholder={t('Note (optional)')} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      <div>
        <Button size="sm" variant="primary" disabled={busy || !allScanned}
          onClick={() => act(() => confirmRecoveryTransfer(recovery.jobId, refCase, recovery.toRobotId as string, scansOf(containers, scanned), note || undefined))}>
          {allScanned ? t('All cargo is on {robot}: confirm', { robot: rescuer }) : t('Scan every container first')}
        </Button>
      </div>
    </div>
  )
}

function ResumeStep({ job, recovery, act, busy, rescuer, failed, failedInMaintenance }: {
  job: JobDetailDto; recovery: JobRecovery; act: Act; busy: boolean; rescuer: string; failed: string; failedInMaintenance: boolean
}) {
  const { isIn } = useAuth()
  if (job.status !== 'PAUSED') return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted">{t('Staff resume the Job on the mobile app: {robot} then delivers the cargo.', { robot: rescuer })}</span>
      {recovery.fromRobotId && !failedInMaintenance && isIn(ROLES.adminOrTechnician) ? (
        <Button size="sm" variant="outline" disabled={busy}
          onClick={() => act(() => startMaintenance(recovery.fromRobotId as string, t('Payload recovery {job}: the robot cannot move', { job: job.jobNo })))}>
          {t('Put {robot} in maintenance', { robot: failed })}
        </Button>
      ) : failedInMaintenance ? <span className="text-muted">{t('{robot} is in maintenance', { robot: failed })}</span> : null}
    </div>
  )
}
