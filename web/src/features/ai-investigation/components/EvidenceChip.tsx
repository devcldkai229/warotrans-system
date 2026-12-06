import { createContext, useContext } from 'react'
import type { EvidenceItem } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { fmtTime } from '../model/labels'

/** The case's evidence by id, so a citation can say when and what it is, not only its id. */
export const EvidenceIndex = createContext<Map<string, EvidenceItem>>(new Map())

/**
 * A clickable evidence reference (citation): its time and kind, the summary on hover. Selecting it opens the evidence
 * inspector and moves the chart cursor. An id the case does not know is shown struck through, so a bad citation is
 * visible instead of silently clickable.
 */
export function EvidenceChip({ id, onSelect, active = false }: { id: string; onSelect: (id: string) => void; active?: boolean }) {
  const item = useContext(EvidenceIndex).get(id)
  // A measured series (speed, battery…) is cited by its series id; it has no single time.
  const series = !item && id.startsWith('series:') ? id.slice('series:'.length) : null
  // What a person said in the case chat (note:N) and a knowledge card explaining a code (knowledge:…).
  const note = !item && id.startsWith('note:') ? id.slice('note:'.length) : null
  const card = !item && id.startsWith('knowledge:') ? id.slice('knowledge:'.length) : null
  if (note || card) {
    return (
      <span
        className="inline-flex max-w-full items-center rounded bg-container px-1.5 py-0.5 align-baseline font-mono text-[10px] text-ink-2"
        title={note ? t('What a technician told the AI in this chat') : `${t('Knowledge card')}: ${card}`}
      >
        <span className="truncate">{note ? `📝 ${t('note {n}', { n: note })}` : `📘 ${card}`}</span>
      </span>
    )
  }
  const known = !!item || !!series
  const label = item ? `${fmtTime(item.at)} · ${item.kind.toLowerCase()}` : series ? `≈ ${series}` : id.replace(/^ev-[^-]+-/, '#')
  return (
    <button
      type="button"
      onClick={() => onSelect(id)}
      className={cx(
        'inline-flex max-w-full items-center rounded px-1.5 py-0.5 align-baseline font-mono text-[10px] focus-visible:outline-2 focus-visible:outline-primary',
        active ? 'bg-amber-soft text-amber-ink' : 'bg-container text-ink-2 hover:bg-container-high',
        !known && 'line-through',
      )}
      title={item ? `${item.summary}\n${id}` : series ? `${t('Measured series')}: ${series}` : `${t('Not in the case evidence')}: ${id}`}
    >
      <span className="truncate">{label}</span>
    </button>
  )
}

/** Alias with the name the design uses. */
export const CitationChip = EvidenceChip
