import type { SeparateIncident } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { AiText } from '../components/AiText'
import { EvidenceChip } from '../components/EvidenceChip'
import { fmtTime, OWNER_LABEL } from '../model/labels'

interface Props { incidents: SeparateIncident[]; mainTitle?: string; selected: string | null; onSelectEvidence: (id: string) => void }

/**
 * Faults of the same minutes that have nothing to do with the main one. Without this list they read as one long story,
 * and the wrong person is sent to fix the wrong thing. Nothing is drawn when the run holds one incident.
 */
export function SeparateIncidents({ incidents, mainTitle, selected, onSelectEvidence }: Props) {
  if (incidents.length === 0) return null
  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <h2 className="text-xs font-semibold tracking-wide text-ink-2 uppercase">
        {t('{count} separate incidents in this time span', { count: incidents.length + 1 })}
      </h2>
      <p className="mt-1 mb-3 text-xs text-ink-2">{t('They happened close together, but none of them caused another. Each has its own cause and its own person to act.')}</p>
      <ol className="grid gap-2">
        {mainTitle && (
          <li className="rounded-sm border border-outline/60 bg-container px-3 py-2 text-sm">
            <span className="mr-1.5 font-semibold">1.</span><AiText>{mainTitle}</AiText>
            <span className="ml-1.5 text-xs text-ink-2">{t('main incident, analysed on this page')}</span>
          </li>
        )}
        {incidents.map((i) => (
          <li key={i.number} className="rounded-sm border border-outline/60 px-3 py-2 text-sm">
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span><span className="mr-1.5 font-semibold">{i.number}.</span><AiText>{i.title}</AiText></span>
              <span className="text-xs font-medium">{i.robots.join(', ')}</span>
              <span className="font-mono text-xs text-ink-2">{fmtTime(i.start)}{i.end !== i.start ? `–${fmtTime(i.end)}` : ''}</span>
              <StatusBadge tone="blue">{OWNER_LABEL[i.owner] ?? i.owner}</StatusBadge>
            </p>
            {i.cause && <p className="mt-1 text-xs text-ink-2">{t('Cause')}: <AiText>{i.cause}</AiText></p>}
            <p className="mt-1 text-xs"><span className="font-medium">{t('Do first')}:</span> <AiText>{i.next_action}</AiText></p>
            {i.why_independent && <p className="mt-1 text-[11px] text-muted"><AiText>{i.why_independent}</AiText></p>}
            {i.evidence_ids.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {i.evidence_ids.slice(0, 4).map((e) => <EvidenceChip key={e} id={e} onSelect={onSelectEvidence} active={e === selected} />)}
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
