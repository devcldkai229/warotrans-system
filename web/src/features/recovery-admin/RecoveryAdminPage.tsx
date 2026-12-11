import { Fragment, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router-dom'
import { SectionHead } from '@/features/management/SectionHead'
import { DECISION_LABEL, EXCEPTION_LABEL, HOLDER_LABEL, STEP_LABEL, waitingText } from '@/features/jobs/recoveryModel'
import { AI_ENABLED, aiApi } from '@/shared/api/ai'
import { getRecoveryHistory, listRecoveryCases, type RecoveryCaseRow } from '@/shared/api/jobs'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatIsoDateTime, formatRelativeTime } from '@/shared/lib/format'
import { usePaths } from '@/shared/routing/usePaths'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EmptyRow, Table, Td, Th, Tr } from '@/shared/ui/Table'

const TABS = [
  ['overview', '📋', 'Recovery overview'],
  ['ai', '🧠', 'AI investigation'],
] as const
type Tab = (typeof TABS)[number][0]
type Scope = 'open' | 'all'

/**
 * 🧭 Payload recovery for Administrators: every case at a glance and, per case, its details and history. The
 * administrator's decisions (people, exceptions) are made on the Job page of the case.
 */
export function RecoveryAdminPage() {
  const { tab: raw } = useParams()
  const paths = usePaths()
  const tab: Tab = (TABS.find(([key]) => key === raw)?.[0] ?? 'overview') as Tab
  const [scope, setScope] = useState<Scope>('open')
  const cases = useQuery({ queryKey: ['recovery-cases', scope], queryFn: () => listRecoveryCases(scope), refetchInterval: 5_000 })
  const open = useQuery({ queryKey: ['recovery-cases', 'open'], queryFn: () => listRecoveryCases('open'), refetchInterval: 5_000, enabled: tab === 'ai' })
  const rows = cases.data?.items ?? []

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-[1200px] px-10 pt-8 pb-16">
        <SectionHead
          title={t('Payload recovery')}
          hint={t('Administrator: every payload recovery case and its details. Decisions are made on the Job page of the case.')}
        />
        <nav className="mb-5 flex flex-wrap gap-1">
          {TABS.map(([key, icon, label]) => (
            <Link key={key} to={`/operations/recovery/${key}`}
              className={cx('rounded-full px-3 py-1.5 text-sm', tab === key ? 'bg-blue text-white' : 'bg-container-high text-ink-2 hover:bg-container')}>
              {icon} {t(label)}
            </Link>
          ))}
        </nav>

        {tab === 'overview' ? (
          <>
            <div className="mb-3 flex gap-1 text-xs">
              {(['open', 'all'] as const).map((key) => (
                <button key={key} type="button" onClick={() => setScope(key)}
                  className={cx('rounded-full px-3 py-1', scope === key ? 'bg-ink text-white' : 'bg-container-high text-ink-2 hover:bg-container')}>
                  {key === 'open' ? t('Open cases') : t('All cases')}
                </button>
              ))}
            </div>
            <Overview rows={rows} loading={cases.isLoading} jobPath={paths.job} />
          </>
        ) : null}
        {tab === 'ai' ? <AiInvestigation rows={open.data?.items ?? []} /> : null}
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

/** 📋 Every case: the step, who is in charge, where the cargo is, why it waits; Details opens the case below its row. */
function Overview({ rows, loading, jobPath }: { rows: RecoveryCaseRow[]; loading: boolean; jobPath: (id: string) => string }) {
  const [selected, setSelected] = useState<string | null>(null)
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
          <Th>{t('Actions')}</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <Fragment key={r.caseId}>
            <Tr>
              <Td className="align-top">
                <Link className="font-medium underline-offset-2 hover:underline" to={jobPath(r.jobId)}>{r.jobNo}</Link>
                {r.tripNo > 1 ? <span className="ml-1 text-[11px] text-muted">{t('trip {n}', { n: r.tripNo })}</span> : null}
                <div className="text-[11px] text-muted">{formatRelativeTime(r.createdAt)}</div>
              </Td>
              <Td className="align-top">
                {r.resolvedAt
                  ? <StatusBadge tone="green" withDot>{t('Closed')}</StatusBadge>
                  : <StatusBadge tone={r.needsIntervention ? 'red' : r.step.startsWith('5') ? 'blue' : 'amber'} withDot>{t(STEP_LABEL[r.step] ?? r.step)}</StatusBadge>}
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
              <Td className="align-top">
                <button type="button" className="text-sm text-blue hover:underline"
                  onClick={() => setSelected(selected === r.caseId ? null : r.caseId)}>
                  {selected === r.caseId ? t('Hide') : t('Details')}
                </button>
              </Td>
            </Tr>
            {selected === r.caseId ? (
              <tr><td colSpan={7} className="bg-container-low px-4 py-3"><CaseDetail row={r} jobPath={jobPath} /></td></tr>
            ) : null}
          </Fragment>
        ))}
        {loading ? <EmptyRow colSpan={7}>{t('Loading…')}</EmptyRow> : null}
        {!loading && rows.length === 0 ? <EmptyRow colSpan={7}>{t('No robot is waiting for a payload recovery.')}</EmptyRow> : null}
      </tbody>
    </Table>
  )
}

/** One case: its facts and each step, assignment, decision and custody change, in order. */
function CaseDetail({ row, jobPath }: { row: RecoveryCaseRow; jobPath: (id: string) => string }) {
  const history = useQuery({ queryKey: ['recovery-history', row.caseId], queryFn: () => getRecoveryHistory(row.caseId), refetchInterval: 5_000 })
  const lines = history.data?.items ?? []
  return (
    <div className="grid gap-4 text-xs md:grid-cols-[260px_1fr]">
      <dl className="grid grid-cols-[110px_1fr] gap-x-2 gap-y-1">
        <dt className="text-muted">{t('Job')}</dt><dd><Link className="font-medium underline" to={jobPath(row.jobId)}>{row.jobNo}</Link></dd>
        <dt className="text-muted">{t('Opened')}</dt><dd className="tabular-nums">{formatIsoDateTime(row.createdAt)}</dd>
        <dt className="text-muted">{t('Closed')}</dt><dd className="tabular-nums">{row.resolvedAt ? formatIsoDateTime(row.resolvedAt) : '—'}</dd>
        <dt className="text-muted">{t('Failed robot')}</dt><dd>{row.failedRobot ?? '—'}</dd>
        <dt className="text-muted">{t('Rescue robot')}</dt><dd>{row.rescueRobot ?? '—'}</dd>
        <dt className="text-muted">{t('Containers')}</dt><dd>{row.containers}</dd>
      </dl>
      <div>
        <p className="mb-1.5 font-medium">{t('History')}</p>
        {history.isLoading ? <p className="text-muted">{t('Loading…')}</p> : null}
        {!history.isLoading && lines.length === 0 ? <p className="text-muted">{t('No history yet.')}</p> : null}
        <ol className="flex flex-col gap-1.5">
          {lines.map((line, i) => (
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
        <p className="mt-3"><Link className="text-blue underline" to={jobPath(row.jobId)}>{t('Open the job to act on this case')}</Link></p>
      </div>
    </div>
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
