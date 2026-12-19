import type { CaseView, MapMomentSpec, StateDiagramSpec, StateTimelineSpec, TimeSeriesSpec } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { EvidenceChip } from '../components/EvidenceChip'
import { fmtTime } from '../model/labels'
import { EvidenceList } from '../panels/EvidenceList'
import { VideoMoments } from '../panels/VideoMoments'
import { StateSwimlane } from '../viz/StateSwimlane'
import { StateTransitionGraph } from '../viz/StateTransitionGraph'
import { TimeSeriesChart } from '../viz/TimeSeriesChart'

interface Props {
  view: CaseView
  selected: string | null
  cursor: number | null
  onCursor: (ms: number | null) => void
  onSelectEvidence: (id: string) => void
}

/** Everything the analysis read: the replay moments, state lanes, the actual state paths, diagnostic charts, and the list. */
export function EvidenceTab({ view, selected, cursor, onCursor, onSelectEvidence }: Props) {
  const specs = view.result?.visualizations ?? []
  const lanes = specs.filter((s): s is StateTimelineSpec => s.kind === 'STATE_TIMELINE' && s.lanes.length > 0)
  const graphs = specs.filter((s): s is StateDiagramSpec => s.kind === 'STATE_DIAGRAM')
  const charts = specs.filter((s): s is TimeSeriesSpec => s.kind === 'TIME_SERIES' && s.series_ids.length > 0)
  const moments = specs.filter((s): s is MapMomentSpec => s.kind === 'MAP_MOMENT')
  const selectedItem = view.evidence.items.find((i) => i.id === selected)
  const { windowFrom, windowTo } = view.evidence

  return (
    <div className="grid gap-4">
      <VideoMoments view={view} selectedAt={selectedItem?.at ?? null} selectedRobot={selectedItem?.robot} />

      {lanes.map((spec, i) => (
        <StateSwimlane key={`lane-${i}`} spec={spec} windowFrom={windowFrom} windowTo={windowTo} cursor={cursor} onCursor={onCursor} onSelectEvidence={onSelectEvidence} />
      ))}

      {graphs.length > 0 && (
        <section className="grid gap-3">
          <h2 className="text-sm font-semibold">{t('State transitions')}</h2>
          {graphs.map((spec, i) => <StateTransitionGraph key={`graph-${i}`} spec={spec} onSelectEvidence={onSelectEvidence} />)}
        </section>
      )}

      {charts.length > 0 && (
        <section className="grid gap-2">
          <h2 className="text-sm font-semibold">{t('Relevant metrics')}</h2>
          {charts.map((spec, i) => (
            // The first chart is the one the AI put first; the others are context and start closed.
            <details key={`chart-${i}`} open={i === 0} className="rounded-md border border-outline bg-surface">
              <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{spec.title}</summary>
              <div className="px-1 pb-2">
                <TimeSeriesChart spec={spec} series={view.evidence.series} cursor={cursor} onCursor={onCursor} onSelectEvidence={onSelectEvidence} />
              </div>
            </details>
          ))}
        </section>
      )}

      {moments.map((m, i) => (
        <section key={`moment-${i}`} className="rounded-md border border-outline bg-surface p-3 text-sm">
          <p className="font-medium">{m.title}</p>
          <p className="text-xs text-ink-2">{fmtTime(m.at)} · {m.robots.join(', ')}</p>
          <div className="mt-1 flex flex-wrap gap-1">{[...new Set(m.evidence_ids)].map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)}</div>
        </section>
      ))}

      {!view.result && <p className="text-sm text-muted">{t('Charts appear after the AI analysis; the raw evidence is below.')}</p>}

      <EvidenceList items={view.evidence.items} selected={selected} onSelect={(id) => onSelectEvidence(id)} />

      <p className="text-[11px] break-all text-muted">
        {t('Evidence window')} {fmtTime(windowFrom)}–{fmtTime(windowTo)} · {t('clock quality')} {view.evidence.clockQuality} · sha256 {view.evidence.manifestSha256}
      </p>
    </div>
  )
}
