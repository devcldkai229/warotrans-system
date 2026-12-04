import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router-dom'
import { SectionHead } from '@/features/management/SectionHead'
import { RecoveryAdminBox } from '@/features/jobs/RecoveryAdminBox'
import { DECISION_LABEL, EXCEPTION_LABEL, HOLDER_LABEL, PRIORITY_LABEL, STEP_LABEL, waitingText } from '@/features/jobs/recoveryModel'
import { AI_ENABLED, aiApi } from '@/shared/api/ai'
import { ApiError } from '@/shared/api/client'
import {
  getJobRecovery,
  getRecoveryHistory,
  getRecoverySchedule,
  listRecoveryCases,
  type RecoveryCaseRow,
} from '@/shared/api/jobs'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatIsoDateTime, formatRelativeTime } from '@/shared/lib/format'
import { usePaths } from '@/shared/routing/usePaths'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EmptyRow, Table, Td, Th, Tr } from '@/shared/ui/Table'

const TABS = [
  ['overview', '📋', 'Recovery overview'],
  ['assignment', '👥', 'Recovery assignment'],
  ['scheduling', '🗓️', 'Recovery scheduling'],
  ['exceptions', '⚠️', 'Exception management'],
  ['ai', '🧠', 'AI investigation'],
  ['history', '📜', 'History & audit'],
] as const
type Tab = (typeof TABS)[number][0]

/**
 * 🧭 Payload recovery for Administrators: watch every case, put people in charge, set the priority, see what the
 * dispatcher will do, decide what the system cannot, and trace every decision and custody change. No floor step here:
 * staff move the cargo (mobile app), technicians the failed robot, the system chooses the rescue robot.
 */
export function RecoveryAdminPage() {
  const { tab: raw } = useParams()
  const paths = usePaths()
  const tab: Tab = (TABS.find(([key]) => key === raw)?.[0] ?? 'overview') as Tab
  const open = useQuery({ queryKey: ['recovery-cases', 'open'], queryFn: () => listRecoveryCases('open'), refetchInterval: 5_000 })
  const rows = open.data?.items ?? []
  const waiting = rows.filter((r) => r.needsIntervention).length

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-[1200px] px-10 pt-8 pb-16">
        <SectionHead
          title={t('Payload recovery')}
          hint={t('Administrator: monitor every case, assign people, set priorities and decide exceptions. Staff handle the cargo, technicians the robot, the system chooses the rescue robot.')}
        />
        <nav className="mb-5 flex flex-wrap gap-1">
          {TABS.map(([key, icon, label]) => (
            <Link key={key} to={`/operations/recovery/${key}`}
              className={cx('rounded-full px-3 py-1.5 text-sm', tab === key ? 'bg-blue text-white' : 'bg-container-high text-ink-2 hover:bg-container')}>
              {icon} {t(label)}
              {key === 'exceptions' && waiting > 0 ? <span className="ml-1.5 rounded-full bg-red px-1.5 text-[11px] text-white">{waiting}</span> : null}
            </Link>
          ))}
        </nav>

        {tab === 'overview' ? <Overview rows={rows} loading={open.isLoading} jobPath={paths.job} /> : null}
        {tab === 'assignment' ? <Manage rows={rows} initial="people" empty={t('No open recovery.')} jobPath={paths.job} /> : null}
        {tab === 'scheduling' ? <Scheduling rows={rows} jobPath={paths.job} /> : null}
        {tab === 'exceptions' ? (
          <Manage rows={rows.filter((r) => r.needsIntervention)} initial="decide" empty={t('Nothing waits for an administrator.')} jobPath={paths.job} />
        ) : null}
        {tab === 'ai' ? <AiInvestigation rows={rows} /> : null}
        {tab === 'history' ? <History /> : null}
      </div>
    </div>
  )
}

function who(row: RecoveryCaseRow, id: string | null) {
  return id ? row.names[id] ?? id.slice(0, 8) : null
}

function Cargo({ row }: { row: RecoveryCaseRow }) {
  return (
    <span className="flex flex-wrap gap-1">
      {Object.entries(row.cargoByHolder).map(([holder, n]) => (
        <span key={holder} className="rounded-sm bg-container px-1.5 py-0.5 text-[11px]">{n} · {t(HOLDER_LABEL[holder] ?? holder)}</span>
      ))}
    </span>
  )
}

/** 📋 Every open case: the step, who is in charge, where the cargo is, why it waits, whether an administrator is needed. */
function Overview({ rows, loading, jobPath }: { rows: RecoveryCaseRow[]; loading: boolean; jobPath: (id: string) => string }) {
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t('Job')}</Th>
          <Th>{t('Step')}</Th>
          <Th>{t('People')}</Th>
          <Th>{t('Robots')}</Th>
          <Th>{t('Cargo')}</Th>
          <Th>{t('Why it waits')}</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <Tr key={r.caseId}>
            <Td className="align-top">
              <Link className="font-medium underline-offset-2 hover:underline" to={jobPath(r.jobId)}>{r.jobNo}</Link>
              {r.tripNo > 1 ? <span className="ml-1 text-[11px] text-muted">{t('trip {n}', { n: r.tripNo })}</span> : null}
              <div className="text-[11px] text-muted">{formatRelativeTime(r.createdAt)}</div>
            </Td>
            <Td className="align-top">
              <StatusBadge tone={r.needsIntervention ? 'red' : r.step.startsWith('5') ? 'blue' : 'amber'} withDot>{t(STEP_LABEL[r.step] ?? r.step)}</StatusBadge>
              <div className="mt-1 text-[11px]">{r.priority === 'HIGH' ? '🔺 ' : ''}{t(PRIORITY_LABEL[r.priority] ?? r.priority)}</div>
            </Td>
            <Td className="align-top text-xs">
              <div>🔧 {who(r, r.technicianId) ?? t('any technician of the robot')}</div>
              <div>📦 {who(r, r.operatorId) ?? t('nobody yet')}{r.pendingOperatorId ? ` → ${who(r, r.pendingOperatorId)}` : ''}</div>
            </Td>
            <Td className="align-top text-xs">
              <div>💥 {r.failedRobot ?? '—'}</div>
              <div>🤖 {r.rescueRobot ?? '—'}{r.transferPoint ? ` → ${r.transferPoint}` : ''}</div>
            </Td>
            <Td className="align-top"><Cargo row={r} /></Td>
            <Td className="align-top text-xs">
              {r.exceptionKind ? <span className="text-red-ink">⚠️ {t(EXCEPTION_LABEL[r.exceptionKind])}</span>
                : r.waitingReason ? <span className="text-amber-ink">⏳ {waitingText(r.waitingReason)}</span>
                : '—'}
              {r.decision ? <div className="text-muted">✅ {t(DECISION_LABEL[r.decision])}</div> : null}
            </Td>
          </Tr>
        ))}
        {loading ? <EmptyRow colSpan={6}>{t('Loading…')}</EmptyRow> : null}
        {!loading && rows.length === 0 ? <EmptyRow colSpan={6}>{t('No robot is waiting for a payload recovery.')}</EmptyRow> : null}
      </tbody>
    </Table>
  )
}

/** 👥 / ⚠️ One card per case with the administrator's box (people, priority and robot, decisions). */
function Manage({ rows, initial, empty, jobPath }: {
  rows: RecoveryCaseRow[]; initial: 'people' | 'decide'; empty: string; jobPath: (id: string) => string
}) {
  if (rows.length === 0) return <p className="text-sm text-muted">{empty}</p>
  return (
    <div className="flex flex-col gap-4">
      {rows.map((r) => <ManagedCase key={`${r.caseId}-${initial}`} row={r} initial={initial} jobPath={jobPath} />)}
    </div>
  )
}

function ManagedCase({ row, initial, jobPath }: { row: RecoveryCaseRow; initial: 'people' | 'decide'; jobPath: (id: string) => string }) {
  const queryClient = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const recovery = useQuery({ queryKey: ['job', row.jobId, 'recovery'], queryFn: () => getJobRecovery(row.jobId), refetchInterval: 5_000 })
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: () => setError(null),
    onError: (failure) => setError(failure instanceof ApiError || failure instanceof Error ? failure.message : String(failure)),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['job', row.jobId] })
      void queryClient.invalidateQueries({ queryKey: ['recovery-cases'] })
    },
  })
  const data = recovery.data?.recovery
  return (
    <section className="rounded-md border border-outline-soft p-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link className="font-medium underline-offset-2 hover:underline" to={jobPath(row.jobId)}>{row.jobNo}</Link>
        <StatusBadge tone={row.needsIntervention ? 'red' : 'amber'} withDot>{t(STEP_LABEL[row.step] ?? row.step)}</StatusBadge>
        <span className="text-xs text-muted">💥 {row.failedRobot ?? '—'} · {row.containers} {t('container(s)')}</span>
        <Cargo row={row} />
      </div>
      {data ? (
        <RecoveryAdminBox recovery={data} act={(run) => act.mutate(run)} busy={act.isPending} robotCode={(id) => id?.slice(0, 8) ?? '—'}
          initialTab={initial} />
      ) : <p className="mt-2 text-xs text-muted">{t('Loading…')}</p>}
      {error ? <p className="mt-2 rounded-sm bg-red-soft px-2 py-1 text-xs text-red-ink">{error}</p> : null}
    </section>
  )
}

/** 🗓️ What the dispatcher will do right now: waiting Jobs and rescues in order, and the robot each gets. */
function Scheduling({ rows, jobPath }: { rows: RecoveryCaseRow[]; jobPath: (id: string) => string }) {
  const schedule = useQuery({ queryKey: ['recovery-schedule'], queryFn: getRecoverySchedule, refetchInterval: 5_000 })
  const items = schedule.data?.items ?? []
  const rescue = new Set(rows.map((r) => r.jobId))
  return (
    <>
      <p className="mb-3 text-xs text-muted">
        {t('NORMAL rescues wait behind the work queued before them (a robot finishes its own trips first); HIGH rescues go first. Change it per case under Assignment.')}
      </p>
      <Table>
        <thead>
          <tr>
            <Th>#</Th>
            <Th>{t('Work')}</Th>
            <Th>{t('Waiting since')}</Th>
            <Th>{t('Robot now')}</Th>
            <Th>{t('Robots')}</Th>
          </tr>
        </thead>
        <tbody>
          {items.map((s) => (
            <Tr key={s.jobId}>
              <Td className="tabular-nums">{s.rank}</Td>
              <Td>
                <Link className="font-medium underline-offset-2 hover:underline" to={jobPath(s.jobId)}>{s.jobNo}</Link>
                {s.recovery || rescue.has(s.jobId)
                  ? <span className="ml-2 text-xs">{s.high ? '🔺 ' : ''}🛟 {t('rescue')}{s.high ? ' HIGH' : ''}</span>
                  : <span className="ml-2 text-xs text-muted">{t('queued job')}</span>}
              </Td>
              <Td tone="faint">{formatRelativeTime(s.since)}</Td>
              <Td>{s.robot ? <b>🤖 {s.robot}</b> : <span className="text-xs text-muted">{s.why ?? '—'}</span>}</Td>
              <Td className="text-xs">
                {s.candidates.map((c) => (
                  <span key={c.robot} className={cx('mr-2', c.eligible ? 'text-green-ink' : 'text-muted')}>
                    {c.robot}{c.eligible ? '' : ` (${c.reasons.join(', ')})`}
                  </span>
                ))}
              </Td>
            </Tr>
          ))}
          {!schedule.isLoading && items.length === 0 ? <EmptyRow colSpan={5}>{t('Nothing is waiting for a robot.')}</EmptyRow> : null}
        </tbody>
      </Table>
    </>
  )
}

/** 🧠 The AI incident cases of the failed robots, to look for the cause; opened from the incidents pages. */
function AiInvestigation({ rows }: { rows: RecoveryCaseRow[] }) {
  const cases = useQuery({ queryKey: ['ai-cases'], queryFn: () => aiApi.cases(), enabled: AI_ENABLED })
  if (!AI_ENABLED) return <p className="text-sm text-muted">{t('The AI investigation is not enabled in this build.')}</p>
  const robots = new Set(rows.map((r) => r.failedRobot).filter(Boolean) as string[])
  const related = (cases.data?.items ?? []).filter((c) => c.robots.some((r) => robots.has(r)))
  return (
    <>
      <p className="mb-3 text-xs text-muted">{t('AI cases about the robots that failed in an open recovery: the evidence, the likely cause and a proposed fix.')}</p>
      <Table>
        <thead>
          <tr><Th>{t('Case')}</Th><Th>{t('Robots')}</Th><Th>{t('Status')}</Th><Th>{t('Severity')}</Th></tr>
        </thead>
        <tbody>
          {related.map((c) => (
            <Tr key={c.id}>
              <Td><Link className="font-medium underline-offset-2 hover:underline" to={`/operations/incidents/${c.id}`}>{c.title}</Link></Td>
              <Td>{c.robots.join(', ')}</Td>
              <Td>{c.status}</Td>
              <Td>{c.severity}</Td>
            </Tr>
          ))}
          {!cases.isLoading && related.length === 0 ? (
            <EmptyRow colSpan={4}>
              {t('No AI case yet for these robots.')}{' '}
              <Link className="underline" to="/operations/incidents">{t('Open the incidents')}</Link>
            </EmptyRow>
          ) : null}
        </tbody>
      </Table>
    </>
  )
}

/** 📜 Every case (open and closed) and, for the one chosen, each step, assignment, decision and custody change. */
function History() {
  const all = useQuery({ queryKey: ['recovery-cases', 'all'], queryFn: () => listRecoveryCases('all') })
  const [caseId, setCaseId] = useState<string | null>(null)
  const history = useQuery({ queryKey: ['recovery-history', caseId], queryFn: () => getRecoveryHistory(caseId as string), enabled: !!caseId })
  const rows = all.data?.items ?? []
  return (
    <div className="grid gap-4 md:grid-cols-[320px_1fr]">
      <ul className="flex flex-col gap-1 text-sm">
        {rows.map((r) => (
          <li key={r.caseId}>
            <button type="button" onClick={() => setCaseId(r.caseId)}
              className={cx('w-full rounded-sm px-2 py-1.5 text-left', caseId === r.caseId ? 'bg-blue-soft' : 'hover:bg-container')}>
              <b>{r.jobNo}</b> <span className="text-xs text-muted">{r.resolvedAt ? t('closed') : t('open')} · {formatRelativeTime(r.createdAt)}</span>
            </button>
          </li>
        ))}
        {!all.isLoading && rows.length === 0 ? <li className="text-muted">{t('No recovery yet.')}</li> : null}
      </ul>
      <div>
        {!caseId ? <p className="text-sm text-muted">{t('Choose a case to see its history.')}</p> : null}
        {(history.data?.items ?? []).length > 0 ? (
          <ol className="flex flex-col gap-1.5 text-xs">
            {history.data?.items.map((line, i) => (
              <li key={i} className="flex gap-2">
                <span className="w-36 shrink-0 tabular-nums text-muted">{formatIsoDateTime(line.at)}</span>
                <span className="w-5 shrink-0">{line.source === 'CUSTODY' ? '📦' : '•'}</span>
                <span>
                  <b>{line.kind.replaceAll('_', ' ').toLowerCase()}</b>
                  {line.actorName || line.actorRole ? ` — ${line.actorName ?? ''}${line.actorRole ? ` (${line.actorRole})` : ''}` : ` — ${t('system')}`}
                  {line.detail ? <span className="text-muted"> · {line.detail}</span> : null}
                </span>
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </div>
  )
}
