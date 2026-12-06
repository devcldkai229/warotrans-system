import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { CaseView } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { Button } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { Modal } from '@/shared/ui/Dialog'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { useDismiss, useInvestigate } from '../api/hooks'
import { caseTitle, fmtTime, OWNER_LABEL, SEVERITY_TONE, STAGE_HINT, STAGE_LABEL, STATUS_TONE } from '../model/labels'
import { isStale } from '../model/workspace'

const fmtDateTime = (iso: string) => new Date(iso).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

/**
 * Fixed header of the workspace: what the case is, where it is in its life, which analysis is shown and whether it is
 * still current, and the case actions the server allows this user (availableActions; nothing else is offered).
 */
export function IncidentHeader({ view }: { view: CaseView }) {
  const c = view.case
  const r = view.result
  const investigate = useInvestigate(c.id)
  const dismiss = useDismiss(c.id)
  const [dismissing, setDismissing] = useState(false)
  const [reason, setReason] = useState('')
  const working = c.status === 'INVESTIGATING'
  const stale = isStale(view)
  const revision = view.runs.length
  const owner = r?.diagnosis?.owner ?? r?.resolution?.owner
  const at = view.loopStages.indexOf(c.loopStage)

  return (
    <header className="border-b border-outline bg-surface px-4 py-3 sm:px-6">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <Link to=".." relative="path" className="text-xs text-ink-2 hover:underline">← {t('All incidents')}</Link>
          <h1 className="mt-0.5 truncate text-lg font-semibold" title={caseTitle(c.title, c.detector_codes)}>{caseTitle(c.title, c.detector_codes)}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
            <span className="font-semibold text-ink">{c.robots.join(', ') || t('No robot')}</span>
            <StatusBadge tone={STATUS_TONE[c.status]} withDot>{c.status}</StatusBadge>
            <StatusBadge tone={SEVERITY_TONE[c.severity] ?? 'grey'}>{c.severity}</StatusBadge>
            {owner && <StatusBadge tone="purple">{`${t('Owner')}: ${OWNER_LABEL[owner] ?? owner}`}</StatusBadge>}
            <span>· {t('Incident window')} {c.window_from ? fmtTime(c.window_from) : '—'}–{c.window_to ? fmtTime(c.window_to) : '—'}</span>
            {c.occurrences > 1 && <span>· {t('seen {count} times', { count: c.occurrences })}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view.availableActions.includes('INVESTIGATE') && (
            <Button variant={r ? 'outline' : 'primary'} size="sm" disabled={investigate.isPending || working} onClick={() => investigate.mutate(undefined)}>
              {r ? t('Re-analyse') : t('Investigate with AI')}
            </Button>
          )}
          {view.availableActions.includes('DISMISS') && (
            <Button variant="ghost" size="sm" onClick={() => setDismissing(true)}>{t('Dismiss')}</Button>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {/* The loop as one compact line: done steps, the current one, what it means. */}
        <ol className="flex flex-wrap items-center gap-0.5" aria-label={t('Incident loop')}>
          {view.loopStages.map((s, i) => (
            <li key={s} aria-current={i === at ? 'step' : undefined}
              className={cx('rounded-full px-2 py-0.5', i < at && 'text-green-ink', i === at && 'bg-primary font-semibold text-white', i > at && 'text-muted')}>
              {i < at ? '✓ ' : ''}{STAGE_LABEL[s]}
            </li>
          ))}
        </ol>
        <span className="text-ink-2">{STAGE_HINT[c.loopStage]}</span>
        <span className="ml-auto text-ink-2">
          {r && revision > 0
            ? t('Analysis #{n}, {at}', { n: revision, at: fmtDateTime(view.runs[revision - 1].created_at) })
            : t('Not analysed yet')}
          {r && <> · {t('AI cost')} ${r.cost_usd.toFixed(4)}</>}
        </span>
      </div>

      {working && (
        <p role="status" className="mt-2 animate-pulse rounded-sm bg-blue-soft px-3 py-1.5 text-xs text-blue-ink">
          {t('AI agents are investigating: evidence investigator → diagnostician → resolution planner → visualizer → validator…')}
        </p>
      )}
      {stale && !working && (
        <p role="status" className="mt-2 rounded-sm bg-amber-soft px-3 py-1.5 text-xs text-amber-ink">
          ⚠ {t('Newer evidence arrived after this analysis. What you read may be out of date; re-analyse to include it.')}
        </p>
      )}
      {investigate.error && <p className="mt-2 text-xs text-red-ink">{(investigate.error as Error).message}</p>}

      {dismissing && (
        <Modal title={t('Dismiss this incident')} subtitle={t('Only for a false positive. The reason is kept in the audit trail.')} onClose={() => setDismissing(false)}>
          <div className="px-6 pt-4 pb-6">
          <label className="grid gap-1 text-xs text-ink-2">
            {t('Why is this a false positive?')}
            <textarea className={controlClass('area')} rows={3} value={reason} autoFocus onChange={(e) => setReason(e.target.value)} />
          </label>
          {dismiss.error && <p className="mt-2 text-xs text-red-ink">{(dismiss.error as Error).message}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDismissing(false)}>{t('Cancel')}</Button>
            <Button variant="danger" disabled={!reason.trim() || dismiss.isPending}
              onClick={async () => { await dismiss.mutateAsync(reason.trim()); setDismissing(false) }}>{t('Dismiss')}</Button>
          </div>
          </div>
        </Modal>
      )}
    </header>
  )
}
