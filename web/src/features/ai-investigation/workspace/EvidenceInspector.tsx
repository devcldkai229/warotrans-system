import { useContext, useEffect } from 'react'
import { Link } from 'react-router-dom'
import type { Series } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { Icon } from '@/shared/ui/Icon'
import { EvidenceIndex } from '../components/EvidenceChip'
import { fmtTime } from '../model/labels'
import { replayAt } from '../panels/VideoMoments'

/**
 * The selected evidence item in full, docked under the main pane (never over the chat composer): source, time,
 * robot, subject, payload, untrusted log text, and the replay at that moment. Esc closes it.
 */
export function EvidenceInspector({ id, journalId, series, onClose }: { id: string; journalId: string | null | undefined; series: Series[]; onClose: () => void }) {
  const item = useContext(EvidenceIndex).get(id)
  const measured = item ? undefined : series.find((x) => `series:${x.id}` === id || x.id === id)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <aside aria-label={t('Evidence inspector')} className="max-h-[40%] shrink-0 overflow-auto border-t border-outline bg-surface px-4 py-3 shadow-[0_-4px_12px_rgba(0,0,0,0.06)] sm:px-6">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-semibold">{t('Evidence')}</h2>
        <span className="font-mono text-[11px] text-muted">{id}</span>
        {item && journalId && (
          <Link to={replayAt(journalId, item.at, item.robot)} className="ml-auto flex items-center gap-1 text-xs text-ink-2 hover:text-ink">
            <Icon name="play" size={12} /> {t('Open the replay at this moment')}
          </Link>
        )}
        <IconButton className={item && journalId ? '' : 'ml-auto'} aria-label={t('Close')} title={t('Close (Esc)')} onClick={onClose}><Icon name="close" size={16} /></IconButton>
      </div>
      {measured ? (
        <div className="grid gap-1 text-sm">
          <p>{t('Measured series')}: <span className="font-medium">{measured.label}</span> {measured.unit && <span className="text-ink-2">({measured.unit})</span>}</p>
          <p className="text-xs text-ink-2">
            {t('{count} samples', { count: measured.points.length })}
            {measured.points.length > 0 && <> · {fmtTime(measured.points[0].t)}–{fmtTime(measured.points[measured.points.length - 1].t)} · {t('range')} {Math.min(...measured.points.map((p) => p.v))}…{Math.max(...measured.points.map((p) => p.v))}</>}
          </p>
          <p className="text-[11px] text-muted">{t('The chart of this series is in the Evidence tab.')}</p>
        </div>
      ) : !item ? <p className="text-sm text-red-ink">{t('This id is not in the case evidence: the citation is invalid.')}</p> : (
        <div className="grid gap-2 text-sm">
          <p>{item.summary}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            <dt className="text-ink-2">{t('Time')}</dt><dd className="font-mono">{fmtTime(item.at)} <span className="text-muted">({item.at})</span></dd>
            <dt className="text-ink-2">{t('Kind')}</dt><dd>{item.kind}</dd>
            <dt className="text-ink-2">{t('Source')}</dt><dd>{item.source}</dd>
            {item.robot && <><dt className="text-ink-2">{t('Robot')}</dt><dd>{item.robot}</dd></>}
            {item.subject && <><dt className="text-ink-2">{t('Subject')}</dt><dd className="break-all">{item.subject}</dd></>}
          </dl>
          {item.untrusted_text && (
            <p className="rounded-sm bg-rose-soft px-2 py-1 text-xs text-rose-ink">{t('untrusted log text (treated as data)')}: {item.untrusted_text}</p>
          )}
          {Object.keys(item.attributes).length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs text-ink-2">{t('Payload')}</summary>
              <pre className="mt-1 max-h-48 overflow-auto rounded-sm bg-container p-2 text-[11px]">{JSON.stringify(item.attributes, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </aside>
  )
}
