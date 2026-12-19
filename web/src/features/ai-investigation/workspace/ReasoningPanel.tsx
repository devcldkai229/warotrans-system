import type { CausalLink, InvestigationResult, Prediction } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EvidenceChip } from '../components/EvidenceChip'
import { AiText } from '../components/AiText'

const ROLE_LABEL: Record<CausalLink['role'], string> = {
  TRIGGER: 'Trigger', MECHANISM: 'Mechanism', EFFECT: 'Effect', CONTAINMENT: 'Protection / recovery', IMPACT: 'Impact',
}
const ROLE_DOT: Record<CausalLink['role'], string> = {
  TRIGGER: 'bg-red-600', MECHANISM: 'bg-amber', EFFECT: 'bg-ink-2', CONTAINMENT: 'bg-primary', IMPACT: 'bg-red-ink',
}
const OUTCOME_TONE: Record<Prediction['outcome'], 'green' | 'red' | 'grey'> = { CONFIRMED: 'green', VIOLATED: 'red', NOT_TESTABLE: 'grey' }
const OUTCOME_LABEL: Record<Prediction['outcome'], string> = { CONFIRMED: 'Confirmed', VIOLATED: 'Violated', NOT_TESTABLE: 'Not testable' }

interface Props { result: InvestigationResult; selected: string | null; onSelectEvidence: (id: string) => void }

/**
 * The reasoning in depth: why it happened beyond the first answer, the failure path step by step, and the predictions
 * each hypothesis had to pass. Shown only when the investigation produced them (truth agent, an anomaly).
 */
export function ReasoningPanel({ result, selected, onSelectEvidence }: Props) {
  const chain = result.causal_chain ?? []
  const preds = result.predictions ?? []
  const depth = result.depth
  if (chain.length === 0 && preds.length === 0 && !depth) return null
  const chips = (ids: string[]) =>
    ids.length > 0 ? (
      <div className="mt-1 flex flex-wrap gap-1">
        {ids.slice(0, 4).map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)}
      </div>
    ) : null
  const byHypothesis = preds.reduce<Record<string, Prediction[]>>((acc, p) => ((acc[p.hypothesis_id] ??= []).push(p), acc), {})

  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <h2 className="mb-3 text-sm font-semibold">{t('Reasoning in depth')}</h2>

      {depth && (
        <dl className="mb-4 grid gap-2 text-sm sm:grid-cols-2">
          <div className="rounded-sm bg-container px-3 py-2">
            <dt className="text-xs text-ink-2">{t('Direct cause')}</dt>
            <dd><AiText>{depth.proximate_cause || '—'}</AiText></dd>
          </div>
          <div className="rounded-sm bg-container px-3 py-2">
            <dt className="text-xs text-ink-2">{t('Why it happened')}</dt>
            <dd><AiText>{depth.underlying_cause || '—'}</AiText></dd>
          </div>
          <div className="rounded-sm bg-container px-3 py-2">
            <dt className="text-xs text-ink-2">{t('Contributing factors')}</dt>
            <dd>
              {depth.contributing_factors.length === 0 ? '—' : (
                <ul className="list-inside list-disc">{depth.contributing_factors.map((f, i) => <li key={i}><AiText>{f}</AiText></li>)}</ul>
              )}
            </dd>
          </div>
          <div className="rounded-sm bg-container px-3 py-2">
            <dt className="text-xs text-ink-2">{t('Why nothing stopped it')}</dt>
            <dd><AiText>{depth.why_not_prevented || '—'}</AiText></dd>
          </div>
        </dl>
      )}

      {chain.length > 0 && (
        <div className="mb-4">
          <h3 className="mb-2 text-xs font-semibold text-ink-2">{t('Causal chain')}</h3>
          <ol className="relative ml-1 border-l border-outline pl-4">
            {chain.map((c) => (
              <li key={c.order} className="relative pb-3 last:pb-0">
                <span className={cx('absolute -left-[21px] top-1.5 size-2.5 rounded-full ring-2 ring-surface', ROLE_DOT[c.role])} />
                <p className="flex flex-wrap items-center gap-1.5 text-sm">
                  <span className="text-xs font-medium text-ink-2">{c.order}. {t(ROLE_LABEL[c.role])}</span>
                  {c.inferred && <StatusBadge tone="grey">{t('Inferred, not observed')}</StatusBadge>}
                </p>
                <p className="text-sm"><AiText>{c.what}</AiText></p>
                {chips(c.evidence_ids)}
              </li>
            ))}
          </ol>
        </div>
      )}

      {preds.length > 0 && (
        <div>
          <h3 className="mb-1 text-xs font-semibold text-ink-2">{t('Predictions tested')}</h3>
          <p className="mb-2 text-[11px] text-muted">{t('What each hypothesis requires to be true, and what the evidence showed. A violated prediction rules the hypothesis out as the main cause.')}</p>
          <div className="grid gap-2">
            {Object.entries(byHypothesis).map(([hid, list]) => (
              <div key={hid} className="rounded-sm border border-outline/60 px-3 py-2">
                <p className="mb-1 font-mono text-xs font-semibold">{hid}</p>
                <ul className="grid gap-1.5">
                  {list.map((p, i) => (
                    <li key={i} className="text-sm">
                      <span className="mr-1.5"><StatusBadge tone={OUTCOME_TONE[p.outcome]}>{t(OUTCOME_LABEL[p.outcome])}</StatusBadge></span>
                      <AiText>{p.expectation}</AiText>
                      {chips(p.evidence_ids)}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
