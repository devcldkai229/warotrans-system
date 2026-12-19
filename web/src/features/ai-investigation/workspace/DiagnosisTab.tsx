import { Fragment, useContext, useState } from 'react'
import type { CaseView, CausalGraphSpec, Hypothesis, HypothesisStatus, Measurement } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EvidenceChip, EvidenceIndex } from '../components/EvidenceChip'
import { detectorTitle, fmtTime, GROUP_LABEL } from '../model/labels'
import { CausalGraph } from '../viz/CausalGraph'
import { ReasoningPanel } from './ReasoningPanel'
import { TruthMapPanel } from './TruthMapPanel'
import { AiText } from '../components/AiText'

interface Props { view: CaseView; selected: string | null; onSelectEvidence: (id: string) => void }

/** Why it happened: the hypotheses side by side, the rules that fired, what is missing, and the analysis history. */
export function DiagnosisTab({ view, selected, onSelectEvidence }: Props) {
  const r = view.result
  const d = r?.diagnosis
  const graph = r?.visualizations.find((v): v is CausalGraphSpec => v.kind === 'CAUSAL_GRAPH')
  if (!r) return <p className="text-sm text-muted">{t('Not investigated yet.')}</p>
  return (
    <div className="grid gap-4">
      <section className="rounded-md border border-outline bg-surface p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">{t('Hypotheses')}</h2>
          {d?.needs_more_evidence && <StatusBadge tone="amber">{t('Needs more evidence')}</StatusBadge>}
        </div>
        {d?.reasoning_summary && <p className="mb-3 text-sm text-ink-2">{d.reasoning_summary}</p>}
        {d && d.hypotheses.length > 0
          ? <HypothesisMatrix hypotheses={d.hypotheses} status={r.hypothesis_status} selected={selected} onSelectEvidence={onSelectEvidence} />
          : <p className="text-sm text-muted">{t('No hypothesis: nothing abnormal, or not enough evidence.')}</p>}
        <p className="mt-2 text-[11px] text-muted">{t('Every hypothesis is unverified until a check confirms it. The AI gives no confidence score.')}</p>
      </section>

      <ReasoningPanel result={r} selected={selected} onSelectEvidence={onSelectEvidence} />

      {(r.measurements?.length ?? 0) > 0 && <Measurements items={r.measurements ?? []} selected={selected} onSelectEvidence={onSelectEvidence} />}

      <TruthMapPanel result={r} selected={selected} onSelectEvidence={onSelectEvidence} />

      <section className="rounded-md border border-outline bg-surface p-4">
        <h2 className="mb-2 text-sm font-semibold">{t('Rule violations (deterministic detectors)')}</h2>
        {r.detectors.length === 0 ? <p className="text-sm text-muted">{t('No rule fired.')}</p> : (
          <ul className="grid gap-2 text-sm">
            {r.detectors.map((h, i) => (
              <li key={i} className="rounded-sm border border-outline/60 px-3 py-2">
                <p className="flex flex-wrap items-baseline gap-2">
                  <span className="font-medium">{detectorTitle(h.code, h.title)}</span>
                  <span className="font-mono text-[10px] text-muted">{h.code}</span>
                  <span className="font-mono text-xs text-ink-2">{fmtTime(h.start)}{h.end !== h.start ? `–${fmtTime(h.end)}` : ''}</span>
                  {h.robots.length > 0 && <span className="text-xs">{h.robots.join(', ')}</span>}
                </p>
                <p className="mt-0.5 text-xs text-ink-2"><AiText>{h.detail}</AiText></p>
                {h.evidence_ids.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">{[...new Set(h.evidence_ids)].slice(0, 8).map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)}</div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {(r.investigation?.missing_evidence.length || view.evidence.missing.length || r.investigation?.ordering_notes) ? (
        <section className="rounded-md border border-amber/40 bg-amber-soft/40 p-4 text-sm">
          <h2 className="mb-1 text-sm font-semibold text-amber-ink">{t('Missing evidence')}</h2>
          <ul className="list-inside list-disc text-xs text-ink-2">
            {[...(r.investigation?.missing_evidence ?? []), ...view.evidence.missing].map((m, i) => <li key={i}><AiText>{m}</AiText></li>)}
          </ul>
          {r.investigation?.ordering_notes && <p className="mt-1 text-xs text-amber-ink">⚠ <AiText>{r.investigation.ordering_notes}</AiText></p>}
        </section>
      ) : null}

      <section className="rounded-md border border-outline bg-surface p-4 text-sm">
        <h2 className="mb-2 text-sm font-semibold">{t('Analysis history')}</h2>
        <ol className="grid gap-1 text-xs">
          {view.runs.map((run, i) => (
            <li key={run.id} className={cx('flex flex-wrap gap-2', run.id === r.run_id && 'font-semibold')}>
              <span>#{i + 1}</span>
              <span className="font-mono text-ink-2">{new Date(run.created_at).toLocaleString()}</span>
              <span>{run.status}</span>
              <span className="text-muted">${run.cost_usd.toFixed(4)}</span>
              {run.id === r.run_id && <span className="text-primary">{t('shown')}</span>}
            </li>
          ))}
        </ol>
        <p className="mt-2 text-[11px] text-muted">{t('Earlier analyses are kept; only the latest is shown.')}</p>
        {r.issues.length > 0 && (
          <details className="mt-2 text-xs text-ink-2">
            <summary className="cursor-pointer">{t('Validator notes')} ({r.issues.length})</summary>
            <ul className="mt-1 list-inside list-disc">{r.issues.map((x, i) => <li key={i}>{x}</li>)}</ul>
          </details>
        )}
      </section>

      {graph && graph.edges.length > 0 && d && (
        <details className="rounded-md border border-outline bg-surface p-4">
          <summary className="cursor-pointer text-sm font-semibold">{t('Advanced: hypothesis–evidence graph')}</summary>
          <div className="mt-3"><CausalGraph spec={graph} hypotheses={d.hypotheses} onSelectEvidence={onSelectEvidence} /></div>
        </details>
      )}
    </div>
  )
}

/**
 * Hypothesis | status | supports | contradicts | missing / next check. A row opens to the mechanism and the readable
 * evidence behind it, each item selectable.
 */
export function HypothesisMatrix({ hypotheses, status, selected, onSelectEvidence }: { hypotheses: Hypothesis[]; status?: Record<string, HypothesisStatus>; selected: string | null; onSelectEvidence: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(hypotheses[0]?.id ?? null)
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead className="text-xs text-ink-2">
          <tr className="border-b border-outline">
            <th className="py-1.5 pr-2 font-medium">{t('Hypothesis')}</th>
            <th className="py-1.5 pr-2 font-medium">{t('Status')}</th>
            <th className="py-1.5 pr-2 font-medium">{t('Supports')}</th>
            <th className="py-1.5 pr-2 font-medium">{t('Contradicts')}</th>
            <th className="py-1.5 font-medium">{t('Missing / next check')}</th>
          </tr>
        </thead>
        <tbody>
          {hypotheses.map((h) => {
            const expanded = open === h.id
            return (
              <Fragment key={h.id}>
                <tr className={cx('cursor-pointer border-b border-outline/50 align-top hover:bg-container', expanded && 'bg-container')}
                  onClick={() => setOpen(expanded ? null : h.id)} aria-expanded={expanded}>
                  <td className="py-2 pr-2">
                    <button type="button" className="text-left font-medium" onClick={(e) => { e.stopPropagation(); setOpen(expanded ? null : h.id) }}>
                      <span className="text-ink-2">{expanded ? '▾' : '▸'} #{h.rank}</span> <AiText>{h.title}</AiText>
                    </button>
                    <p className="text-[11px] text-ink-2">{GROUP_LABEL[h.group] ?? h.group} / {h.subsystem}</p>
                  </td>
                  <td className="py-2 pr-2"><HypothesisBadge status={status?.[h.id]} /></td>
                  <td className="py-2 pr-2 text-xs">{h.supports.length ? t('{count} items', { count: new Set(h.supports).size }) : <span className="text-muted">—</span>}</td>
                  <td className="py-2 pr-2 text-xs">{h.refutes.length ? t('{count} items', { count: new Set(h.refutes).size }) : <span className="text-muted">{t('none found')}</span>}</td>
                  <td className="py-2 text-xs text-ink-2"><AiText>{h.test_to_confirm}</AiText></td>
                </tr>
                {expanded && (
                  <tr className="border-b border-outline/50 bg-container/50">
                    <td colSpan={5} className="px-3 py-3">
                      <p className="text-sm"><AiText>{h.mechanism}</AiText></p>
                      <div className="mt-2 grid gap-3 md:grid-cols-2">
                        <EvidenceLines title={t('Supports')} tone="text-green-ink" ids={h.supports} selected={selected} onSelect={onSelectEvidence} />
                        <EvidenceLines title={t('Contradicts')} tone="text-red-ink" ids={h.refutes} selected={selected} onSelect={onSelectEvidence} />
                      </div>
                      {h.unknowns.length > 0 && <p className="mt-2 text-xs"><span className="font-semibold text-ink-2">{t('Unknowns')}:</span> <AiText>{h.unknowns.join('; ')}</AiText></p>}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function EvidenceLines({ title, tone, ids, selected, onSelect }: { title: string; tone: string; ids: string[]; selected: string | null; onSelect: (id: string) => void }) {
  const index = useContext(EvidenceIndex)
  return (
    <div>
      <p className={cx('mb-1 text-xs font-semibold', tone)}>{title}</p>
      {ids.length === 0 ? <p className="text-xs text-muted">{t('none found')}</p> : (
        <ul className="grid gap-0.5 text-xs">
          {[...new Set(ids)].map((id) => {
            const item = index.get(id)
            return (
              <li key={id}>
                <button type="button" onClick={() => onSelect(id)}
                  className={cx('grid w-full grid-cols-[56px_1fr] gap-2 rounded-sm px-1 py-0.5 text-left hover:bg-surface', id === selected && 'bg-amber-soft')}>
                  <span className="font-mono text-ink-2">{item ? fmtTime(item.at) : '—'}</span>
                  <span className={cx(!item && 'text-muted line-through')}>{item ? `${item.robot ? `${item.robot} · ` : ''}${item.summary}` : id}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

const HYP_TONE: Record<HypothesisStatus, 'green' | 'purple' | 'grey'> = { SUPPORTED: 'green', POSSIBLE: 'purple', CONTRADICTED: 'grey' }
const HYP_LABEL: Record<HypothesisStatus, string> = {
  SUPPORTED: 'Supported, unverified', POSSIBLE: 'Possible, unverified', CONTRADICTED: 'Contradicted by evidence',
}

/** The code's epistemic status of a hypothesis (never "confirmed": only a person's check confirms). */
export function HypothesisBadge({ status }: { status?: HypothesisStatus }) {
  if (!status) return <StatusBadge tone="purple">{t('Unverified')}</StatusBadge>
  return <StatusBadge tone={HYP_TONE[status]}>{t(HYP_LABEL[status])}</StatusBadge>
}

const MEASURE_LABEL: Record<string, string> = {
  offline: 'Robot offline', quarantine: 'Traffic quarantine', 'sensor-stale': 'Sensor silent', 'job-halted': 'Job halted',
}

export function durationText(seconds: number): string {
  const s = Math.round(seconds)
  if (s < 120) return t('{s} s', { s })
  if (s < 3600) return t('{m} min {s} s', { m: Math.floor(s / 60), s: s % 60 })
  return t('{h} h {m} min', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) })
}

/** How long each span really lasted, measured by code from the evidence timestamps (not written by the AI). */
function Measurements({ items, selected, onSelectEvidence }: { items: Measurement[]; selected: string | null; onSelectEvidence: (id: string) => void }) {
  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <h2 className="mb-1 text-sm font-semibold">{t('Measured durations')}</h2>
      <p className="mb-2 text-xs text-ink-2">{t('Computed by code from the evidence timestamps, not by the AI. Each span is kept apart.')}</p>
      <ul className="grid gap-1.5 text-sm">
        {items.map((m, i) => (
          <li key={i} className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t(MEASURE_LABEL[m.what] ?? m.what)}</span>
            <span className="text-ink-2">{m.subject}</span>
            <span className="font-mono text-xs text-ink-2">{fmtTime(m.start)}–{m.end ? fmtTime(m.end) : '…'}</span>
            <StatusBadge tone={m.open ? 'amber' : 'grey'}>{`${durationText(m.seconds)}${m.open ? ` ${t('or more')}` : ''}`}</StatusBadge>
            {m.path.length > 0 && <span className="text-xs text-ink-2">{m.path.join(' → ')}</span>}
            {m.evidence_ids.map((id) => <EvidenceChip key={id} id={id} onSelect={onSelectEvidence} active={id === selected} />)}
          </li>
        ))}
      </ul>
    </section>
  )
}
