import type { InvestigationResult, TruthStatus } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EvidenceChip } from '../components/EvidenceChip'
import { fmtTime } from '../model/labels'
import { AiText } from '../components/AiText'

const STATUS_TONE: Record<TruthStatus, 'red' | 'amber' | 'green' | 'grey' | 'purple' | 'rose'> = {
  ROOT: 'red', CONSEQUENCE: 'amber', EXPECTED: 'green', SECONDARY_ANOMALY: 'rose', UNRELATED: 'grey', UNEXPLAINED: 'purple',
}
const STATUS_LABEL: Record<TruthStatus, string> = {
  ROOT: 'Root cause', CONSEQUENCE: 'Consequence', EXPECTED: 'Expected behaviour', SECONDARY_ANOMALY: 'Secondary anomaly',
  UNRELATED: 'Unrelated', UNEXPLAINED: 'Unexplained',
}
const VERDICT_TONE: Record<string, 'red' | 'green' | 'grey'> = { SUPPORTED: 'red', RULED_OUT: 'green', NOT_CHECKABLE: 'grey' }
const VERDICT_LABEL: Record<string, string> = { SUPPORTED: 'Supported', RULED_OUT: 'Ruled out', NOT_CHECKABLE: 'Not checkable' }

interface Props { result: InvestigationResult; selected: string | null; onSelectEvidence: (id: string) => void }

/**
 * Truth Map of the truth agent: every abnormal thing the code found in the evidence and how the analysis accounts for
 * it (root cause, consequence, expected, unrelated, unexplained); the layers checked; the reviewer's verdict.
 */
export function TruthMapPanel({ result, selected, onSelectEvidence }: Props) {
  const tm = result.truth_map
  if (!tm) return null
  const cov = tm.coverage
  const byId = new Map(tm.nodes.map((n) => [n.id, n]))
  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">{t('Truth Map')}</h2>
        <StatusBadge tone={cov.ratio >= 1 ? 'green' : 'amber'}>
          {t('{accounted} of {nodes} abnormal items explained', { accounted: cov.accounted, nodes: cov.nodes })}
        </StatusBadge>
        {cov.omitted > 0 && <span className="text-[11px] text-muted">{t('+{count} lower-priority groups not listed', { count: cov.omitted })}</span>}
      </div>
      <p className="mb-3 text-xs text-ink-2">{t('Every abnormal item found by code in the evidence, and how the analysis accounts for it. Nothing abnormal is left out silently.')}</p>
      {tm.nodes.length === 0 ? <p className="text-sm text-muted">{t('No abnormal item in the evidence.')}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="text-xs text-ink-2">
              <tr className="border-b border-outline">
                <th className="py-1.5 pr-2 font-medium">{t('Time')}</th>
                <th className="py-1.5 pr-2 font-medium">{t('What')}</th>
                <th className="py-1.5 pr-2 font-medium">{t('Accounted as')}</th>
                <th className="py-1.5 font-medium">{t('Evidence')}</th>
              </tr>
            </thead>
            <tbody>
              {tm.nodes.map((n) => {
                const cause = n.cause_id ? byId.get(n.cause_id) : undefined
                return (
                  <tr key={n.id} className={cx('border-b border-outline/50 align-top', n.status === 'ROOT' && 'bg-red-soft/30')}>
                    <td className="py-2 pr-2 font-mono text-xs text-ink-2">
                      <span className="text-muted">{n.id}</span> {fmtTime(n.first)}{n.last !== n.first ? `–${fmtTime(n.last)}` : ''}
                    </td>
                    <td className="py-2 pr-2">
                      {n.source === 'derived' && <StatusBadge tone="amber">{t('Found by code')}</StatusBadge>}{' '}
                      <span className={cx(n.severity === 'ERROR' && 'font-medium')}>{n.label}</span>
                      {n.count > 1 && <span className="ml-1 text-xs text-ink-2">×{n.count}</span>}
                      {n.robot && <span className="ml-1 text-xs text-ink-2">· {n.robot}</span>}
                    </td>
                    <td className="py-2 pr-2 text-xs">
                      <StatusBadge tone={STATUS_TONE[n.status]}>{t(STATUS_LABEL[n.status])}</StatusBadge>
                      {n.hypothesis_id && <span className="ml-1 font-mono">{n.hypothesis_id}</span>}
                      {cause && <span className="ml-1">← {cause.id}</span>}
                      {n.note && <p className="mt-0.5 text-ink-2"><AiText>{n.note}</AiText></p>}
                    </td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1">
                        {n.evidence_ids.slice(0, 3).map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {result.layers && result.layers.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-1 text-xs font-semibold text-ink-2">{t('Layers checked')}</h3>
          <ul className="grid gap-1 text-xs sm:grid-cols-2">
            {result.layers.map((l, i) => (
              <li key={i} className="rounded-sm border border-outline/60 px-2 py-1.5">
                <p className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{l.layer}</span>
                  <StatusBadge tone={VERDICT_TONE[l.verdict] ?? 'grey'}>{t(VERDICT_LABEL[l.verdict] ?? l.verdict)}</StatusBadge>
                </p>
                <p className="mt-0.5 text-ink-2"><AiText>{l.reason}</AiText></p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.critique && (
        <div className="mt-4 text-xs">
          <h3 className="mb-1 flex items-center gap-1.5 font-semibold text-ink-2">
            {t('Independent review')}
            <StatusBadge tone={result.critique.verdict === 'ACCEPT' ? 'green' : 'amber'}>
              {result.critique.verdict === 'ACCEPT' ? t('Accepted')
                : result.exploration?.revision_rejected ? t('Revision rejected by code') : t('Revised once')}
            </StatusBadge>
            {result.exploration?.reranked && <StatusBadge tone="amber">{t('Re-ranked by code')}</StatusBadge>}
          </h3>
          {result.critique.strongest_alternative && (
            <p className="mb-1 text-ink-2">
              <span className="font-medium text-ink">{t('Strongest alternative')}:</span> <AiText>{result.critique.strongest_alternative}</AiText>
              {result.critique.alternative_layer && <span> ({result.critique.alternative_layer})</span>}
              {result.critique.discriminating_evidence && (
                <span className="block"><span className="font-medium text-ink">{t('Separated by')}:</span> <AiText>{result.critique.discriminating_evidence}</AiText></span>
              )}
            </p>
          )}
          {result.critique.objections.length > 0 && (
            <ul className="list-inside list-disc text-ink-2">
              {result.critique.objections.map((o, i) => {
                const byCode = o.problem.startsWith('(code check)')
                return (
                  <li key={i}>
                    <span className={cx('font-medium', o.severity === 'MAJOR' && 'text-red-ink')}>{o.severity}</span>
                    {byCode && <span className="ml-1 font-medium">[{t('Code check')}]</span>} {o.target}: <AiText>{byCode ? o.problem.slice('(code check) '.length) : o.problem}</AiText>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {(result.knowledge_refs?.length || result.exploration) ? (
        <details className="mt-3 text-xs text-ink-2">
          <summary className="cursor-pointer">{t('How the AI investigated')}</summary>
          {result.exploration && (
            <p className="mt-1">{t('{rounds} rounds, {tools} tool calls, stopped: {reason}', {
              rounds: result.exploration.rounds, tools: result.tool_trace?.length ?? 0, reason: result.exploration.stop_reason,
            })}</p>
          )}
          {result.exploration?.probes ? (
            <p className="mt-1">{t('{count} standard checks run by code before the AI started', { count: result.exploration.probes })}
              {result.exploration.coverage_nudges ? ` · ${t('sent back {count} time(s) to check what it had skipped', { count: result.exploration.coverage_nudges })}` : ''}</p>
          ) : null}
          {result.exploration?.rechecks ? (
            <p className="mt-1">{t("{count} extra evidence checks to test the reviewer's alternative before revising", { count: result.exploration.rechecks })}</p>
          ) : null}
          {result.exploration?.unchecked && result.exploration.unchecked.length > 0 && (
            <p className="mt-1 text-amber-ink">{t('Still unchecked')}: {result.exploration.unchecked.join(' · ')}</p>
          )}
          {result.tool_trace && result.tool_trace.length > 0 && (
            <ol className="mt-1 list-inside list-decimal font-mono text-[11px]">
              {result.tool_trace.map((c, i) => <li key={i} className={cx(c.repeat && 'text-muted line-through')}>{c.probe ? `[${t('code')}] ` : ''}{c.tool} {c.args}</li>)}
            </ol>
          )}
          {result.knowledge_refs && result.knowledge_refs.length > 0 && (
            <p className="mt-1">{t('Knowledge used')}: <span className="font-mono">{result.knowledge_refs.join(', ')}</span></p>
          )}
        </details>
      ) : null}
    </section>
  )
}
