import { Link } from 'react-router-dom'
import type { CaseView, StateTimelineSpec } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { Button } from '@/shared/ui/Button'
import { Icon } from '@/shared/ui/Icon'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EvidenceChip } from '../components/EvidenceChip'
import { detectorTitle, fmtTime, OWNER_LABEL } from '../model/labels'
import { buildStory, finalStates, type StoryKind, unknowns } from '../model/workspace'
import { replayAt } from '../panels/VideoMoments'
import { AiText } from '../components/AiText'
import { SeparateIncidents } from './SeparateIncidents'

const KIND: Record<StoryKind, { label: string; className: string }> = {
  ONSET: { label: t('Onset'), className: 'bg-red-soft text-red-ink' },
  RULE: { label: t('Rule'), className: 'bg-amber-soft text-amber-ink' },
  OBSERVED: { label: t('Observed'), className: 'bg-blue-soft text-blue-ink' },
  EVIDENCE: { label: t('Evidence'), className: 'bg-container text-ink-2' },
}

function Card({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-md border border-outline bg-surface p-4', className)}>
      <h2 className="mb-2 text-xs font-semibold tracking-wide text-ink-2 uppercase">{title}</h2>
      {children}
    </section>
  )
}

interface Props {
  view: CaseView
  selected: string | null
  onSelectEvidence: (id: string) => void
  onOpenTab: (tab: 'diagnosis' | 'evidence' | 'actions') => void
}

/** The 30-second answer: what happened, what is known and not, the impact, the next action, and the story. */
export function IncidentOverview({ view, selected, onSelectEvidence, onOpenTab }: Props) {
  const r = view.result
  const inv = r?.investigation
  const diag = r?.diagnosis
  const res = r?.resolution
  const top = diag?.hypotheses[0]
  const rules = [...new Map((r?.detectors ?? []).map((d) => [d.code, d])).values()]
  const open = unknowns(view)
  const lanes = r?.visualizations.find((v): v is StateTimelineSpec => v.kind === 'STATE_TIMELINE' && v.lanes.length > 0)
  const states = finalStates(lanes)

  if (!r) {
    return (
      <div className="grid gap-4">
        <Card title={t('What happened?')}>
          <p className="text-sm text-muted">{view.case.status === 'INVESTIGATING' ? t('The AI is analysing the evidence…') : t('Not investigated yet.')}</p>
          {rules.length === 0 && view.case.detector_codes.length > 0 && (
            <ul className="mt-2 grid gap-1 text-sm">{view.case.detector_codes.map((c) => <li key={c}>• {detectorTitle(c, c)}</li>)}</ul>
          )}
        </Card>
        <StoryTimeline view={view} selected={selected} onSelectEvidence={onSelectEvidence} />
      </div>
    )
  }

  return (
    <div className="grid gap-4">
      <Card title={t('What happened?')}>
        {inv ? (
          <>
            <p className="text-sm"><AiText>{inv.anomaly}</AiText></p>
            <p className="mt-1.5 text-xs text-ink-2">
              {view.case.robots.join(', ') || '—'}
              {inv.is_anomalous && inv.onset_at && <> · {t('starts at')} <span className="font-mono font-semibold text-red-ink">{fmtTime(inv.onset_at)}</span></>}
              {!inv.is_anomalous && <> · <StatusBadge tone="green">{t('Nothing abnormal found')}</StatusBadge></>}
            </p>
          </>
        ) : <p className="text-sm text-muted">{t('The evidence step did not finish; see the validator notes in Diagnosis.')}</p>}
      </Card>

      <SeparateIncidents incidents={r.separate_incidents ?? []} mainTitle={top?.title} selected={selected} onSelectEvidence={onSelectEvidence} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={t('Known')}>
          <ul className="grid gap-1.5 text-sm">
            {rules.map((d) => (
              <li key={d.code} className="flex gap-2">
                <span className="mt-0.5 shrink-0 rounded bg-amber-soft px-1 text-[10px] font-semibold text-amber-ink">{t('RULE')}</span>
                <span>{detectorTitle(d.code, d.title)} <span className="font-mono text-xs text-ink-2">{fmtTime(d.start)}</span></span>
              </li>
            ))}
            {rules.length === 0 && <li className="text-muted">{t('No rule fired: only the AI reading of the evidence below.')}</li>}
          </ul>
          <p className="mt-3 text-xs text-ink-2">
            {t('Rules are deterministic checks on the evidence. The observed facts and their citations are in the story below.')}
          </p>
        </Card>
        <Card title={t('Not known yet')}>
          <p className="text-sm">
            {top
              ? <>{t('Root cause is not confirmed. Most likely')}: <span className="font-medium"><AiText>{top.title}</AiText></span> <StatusBadge tone="purple">{t('HYPOTHESIS · unverified')}</StatusBadge></>
              : t('No hypothesis: nothing abnormal, or not enough evidence.')}
          </p>
          {open.length > 0 && (
            <ul className="mt-2 grid list-inside list-disc gap-0.5 text-xs text-ink-2">{open.map((u, i) => <li key={i}><AiText>{u}</AiText></li>)}</ul>
          )}
          {diag && diag.hypotheses.length > 0 && (
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => onOpenTab('diagnosis')}>{t('Compare hypotheses')} →</Button>
          )}
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={t('Impact at the end of the incident window')}>
          {states.length > 0 ? (
            <ul className="grid gap-1 text-sm">
              {states.map((s) => (
                <li key={s.lane} className="flex items-baseline gap-2">
                  <span className="w-32 shrink-0 truncate text-xs text-ink-2" title={s.lane}>{s.lane}</span>
                  <span className="font-medium">{s.state}</span>
                  <span className="font-mono text-[10px] text-muted">{t('since')} {fmtTime(s.since)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted">{t('The evidence has no state data to show the impact.')}</p>}
          <p className="mt-2 text-[11px] text-muted">
            {t('As recorded in the evidence up to {at}, not the live state.', { at: fmtTime(view.evidence.windowTo) })}
          </p>
        </Card>
        <Card title={t('Next action')}>
          {res ? (
            <>
              <p className="text-sm"><span className="font-semibold">{OWNER_LABEL[res.owner] ?? res.owner}</span>: <AiText>{res.summary}</AiText></p>
              {res.technician?.checklist[0] && (
                <p className="mt-2 rounded-sm bg-container px-3 py-2 text-sm">
                  <span className="font-semibold">1.</span> <AiText>{res.technician.checklist[0].instruction}</AiText>
                  {res.technician.checklist[0].safety_precondition && <span className="mt-0.5 block text-xs text-red-ink">⚠ <AiText>{res.technician.checklist[0].safety_precondition}</AiText></span>}
                </p>
              )}
              {res.engineering && <p className="mt-2 text-sm">{t('Engineering defect draft')}: <AiText>{res.engineering.title}</AiText></p>}
              <Button variant="ghost" size="sm" className="mt-2" onClick={() => onOpenTab('actions')}>{t('Open the action plan')} →</Button>
            </>
          ) : <p className="text-sm text-muted">{t('No action plan in this analysis.')}</p>}
        </Card>
      </div>

      <StoryTimeline view={view} selected={selected} onSelectEvidence={onSelectEvidence} />
    </div>
  )
}

/** The incident as a sequence of events (not a causal chain): click one to inspect it, or open the replay there. */
export function StoryTimeline({ view, selected, onSelectEvidence }: Omit<Props, 'onOpenTab'>) {
  const story = buildStory(view)
  const journalId = view.case.journal_id
  return (
    <Card title={t('Incident story')}>
      {story.length === 0 ? (
        <p className="text-sm text-muted">{t('No event to tell yet: the story is built from the rules that fired and the evidence the AI cited.')}</p>
      ) : (
        <ol className="relative ml-1 border-l border-outline">
          {story.map((e) => {
            const active = !!selected && e.evidenceIds.includes(selected)
            return (
              <li key={e.key} className={cx('relative py-1.5 pl-4', active && 'bg-amber-soft/40')}>
                <span className={cx('absolute top-3 -left-[5px] h-2.5 w-2.5 rounded-full border-2 border-surface', e.kind === 'ONSET' ? 'bg-red' : e.kind === 'RULE' ? 'bg-amber' : 'bg-outline')} />
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-mono text-xs text-ink-2">{fmtTime(e.at)}</span>
                  <span className={cx('rounded px-1.5 text-[10px] font-semibold', KIND[e.kind].className)}>{KIND[e.kind].label}</span>
                  {e.robot && <span className="text-xs font-medium">{e.robot}</span>}
                  <button type="button" className="min-w-0 flex-1 text-left text-sm hover:underline"
                    onClick={() => e.evidenceIds[0] && onSelectEvidence(e.evidenceIds[0])} disabled={!e.evidenceIds[0]}>
                    <AiText>{e.text}</AiText>
                  </button>
                  {journalId && (
                    <Link to={replayAt(journalId, e.at, e.robot)} className="text-ink-2 hover:text-ink" title={t('Open the replay at this moment')} aria-label={t('Open the replay at this moment')}>
                      <Icon name="play" size={14} />
                    </Link>
                  )}
                </div>
                {new Set(e.evidenceIds).size > 1 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {[...new Set(e.evidenceIds)].slice(0, 6).map((id) => <EvidenceChip key={id} id={id} onSelect={onSelectEvidence} active={id === selected} />)}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
      <p className="mt-2 text-[11px] text-muted">{t('A sequence in time, not a proven chain of causes.')}</p>
    </Card>
  )
}
