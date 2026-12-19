import { Link } from 'react-router-dom'
import type { CaseView } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { Icon } from '@/shared/ui/Icon'
import { detectorTitle, fmtTime, isoMs } from '../model/labels'

/** The replay opens this long before a moment, so the lead-up is on screen too. */
const LEAD_MS = 5000

interface Moment {
  key: string
  label: string
  from: string
  to?: string
  robot?: string | null
  tone: 'red' | 'amber' | 'grey'
}

/**
 * The replay of the case's journal at one moment, playing: the camera of `robot` large when the moment belongs to one
 * robot, every other camera, the map and the events at that time.
 */
export function replayAt(journalId: string, iso: string, robot?: string | null): string {
  return `/tech/journals/${journalId}?t=${Math.round((isoMs(iso) - LEAD_MS) / 100) * 100}&play=1${robot ? `&robot=${encodeURIComponent(robot)}` : ''}`
}

/**
 * Where on the video to look: the onset the AI found, each rule that fired (with its time span) and the evidence
 * selected on this page. Each opens the trip replay a few seconds before it, so nobody watches the trip from the start.
 */
export function VideoMoments({ view, selectedAt, selectedRobot }: { view: CaseView; selectedAt: string | null; selectedRobot?: string | null }) {
  const journalId = view.case.journal_id
  const inv = view.result?.investigation
  const moments: Moment[] = []
  if (inv?.is_anomalous && inv.onset_at) {
    moments.push({ key: 'onset', label: t('Abnormal behaviour starts'), from: inv.onset_at, robot: view.case.robots[0], tone: 'red' })
  }
  const seen = new Set<string>()
  for (const hit of view.result?.detectors ?? []) {
    const key = `${hit.code}@${hit.start.slice(0, 19)}`
    if (seen.has(key)) continue
    seen.add(key)
    moments.push({ key, label: detectorTitle(hit.code, hit.title), from: hit.start, to: hit.end !== hit.start ? hit.end : undefined, robot: hit.robots[0], tone: 'amber' })
  }
  moments.sort((a, b) => isoMs(a.from) - isoMs(b.from))
  if (selectedAt) moments.push({ key: 'selected', label: t('Selected evidence'), from: selectedAt, robot: selectedRobot, tone: 'grey' })

  return (
    <section className="rounded-md border border-outline bg-surface p-4">
      <h2 className="mb-1 text-sm font-semibold">{t('Watch on video')}</h2>
      {!journalId ? (
        <p className="text-xs text-muted">{t('This case is not linked to a recorded trip.')}</p>
      ) : (
        <>
          <p className="mb-2 text-xs text-ink-2">
            {t('The camera records the whole trip. Open the replay at the moment that matters; it starts 5 s before it. While the request is still open, video arrives about a minute behind.')}
          </p>
          {moments.length === 0 && <p className="text-xs text-muted">{t('No abnormal moment was found: the whole trip can be replayed.')}</p>}
          <ul className="grid gap-1">
            {moments.map((m) => (
              <li key={m.key}>
                <Link to={replayAt(journalId, m.from, m.robot)} className="flex items-center gap-2 rounded-sm px-2 py-1 text-sm hover:bg-container">
                  <span className={m.tone === 'red' ? 'text-red-ink' : m.tone === 'amber' ? 'text-amber-ink' : 'text-ink-2'}><Icon name="play" size={14} /></span>
                  <span className="font-mono text-xs text-ink-2">{fmtTime(m.from)}{m.to ? `–${fmtTime(m.to)}` : ''}</span>
                  <span className="min-w-0 flex-1 truncate">{m.label}</span>
                </Link>
              </li>
            ))}
          </ul>
          <Link to={`/tech/journals/${journalId}`} className="mt-2 inline-block text-xs text-ink-2 hover:underline">{t('Open the whole trip replay')} →</Link>
        </>
      )}
    </section>
  )
}
