import type { StateDiagramSpec } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { shortEntity, statePath } from '../model/workspace'

/**
 * The path the entity actually took (solid arrows, in the order observed; red when its state machine does not allow
 * the step), and under each state the possible next states that were not taken, as separate dashed options. Possible
 * states are alternatives of that one state, never a chain (CANCELLED → COMPLETED → … is not drawn).
 */
export function StateTransitionGraph({ spec, onSelectEvidence }: { spec: StateDiagramSpec; onSelectEvidence: (id: string) => void }) {
  const { path, possible } = statePath(spec)
  const last = path.length - 1
  return (
    <figure className="rounded-md border border-outline bg-surface p-3">
      <figcaption className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
        <span title={`${spec.title} · ${spec.entity}`}>{shortEntity(spec.title)}{!spec.title.includes(spec.entity) && <span className="ml-1 text-xs font-normal text-ink-2">{shortEntity(spec.entity)}</span>}</span>
        <span className="text-[11px] font-normal text-muted">{t('solid = observed · dashed = possible next, not taken · red = not allowed')}</span>
      </figcaption>
      {path.length === 0 ? <p className="text-sm text-muted">{t('No transition was observed in the evidence.')}</p> : (
        <ol className="flex flex-wrap items-start gap-y-3">
          {path.map((step, i) => {
            const options = possible.get(step.state) ?? []
            const current = i === last && step.state === (spec.current_state ?? step.state)
            return (
              <li key={i} className="flex items-start">
                {step.via && (
                  <button type="button" disabled={!step.via.evidenceIds[0]} onClick={() => step.via?.evidenceIds[0] && onSelectEvidence(step.via.evidenceIds[0])}
                    className={cx('mt-2 px-1 text-sm', step.via.allowed ? 'text-primary' : 'font-bold text-red-ink')}
                    title={step.via.allowed ? t('Observed transition') : t('Observed, but not allowed by the state machine')}>
                    {step.via.allowed ? '→' : '⇢✕'}
                  </button>
                )}
                <div className="grid justify-items-center gap-1">
                  <span className={cx('rounded-md border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap',
                    current ? 'border-amber bg-amber-soft text-amber-ink ring-1 ring-amber' : 'border-outline bg-container')}>
                    {step.state}
                  </span>
                  {/* Possible next states only under the last occurrence of a state, so a loop does not repeat them. */}
                  {options.length > 0 && path.findLastIndex((p) => p.state === step.state) === i && (
                    <div className="grid justify-items-center gap-0.5">
                      <span className="text-[10px] text-muted">{t('possible next')}</span>
                      {options.map((o) => (
                        <span key={o} className="rounded border border-dashed border-outline px-1.5 py-0.5 text-[10px] whitespace-nowrap text-ink-2">{o}</span>
                      ))}
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {spec.current_state && <p className="mt-2 text-[11px] text-muted">{t('State at the end of the evidence window')}: <span className="font-medium text-ink-2">{spec.current_state}</span></p>}
    </figure>
  )
}
