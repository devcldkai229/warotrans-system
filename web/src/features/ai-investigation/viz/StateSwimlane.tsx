import { useState } from 'react'
import type { StateTimelineSpec } from '@/shared/api/ai'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { fmtTime, isoMs, MARKER_STYLE } from '../model/labels'
import { shortEntity } from '../model/workspace'
import { timeScale } from './scales'

const BAD = /(CLOSED|OFFLINE|DeadlockRisk|Quarantin|FAILED|CANCEL|Capacity|LINK_DOWN|STALE|REFUSED|ABORT|RECOVERY_REQUIRED|PAUSED|ERROR)/i
const UNKNOWN = /(UNKNOWN|MISSING|NO_DATA|^-$|^$)/i
const OK = /(OPEN|ONLINE|COMPLETED|SUCCEEDED|RUNNING|Moving|Authorized|EXECUTING|IDLE|READY)/i
/** Narrower than this (percent of the axis) a segment shows no text; the tooltip and the inspector carry it. */
const LABEL_MIN_PCT = 9
const LANES_SHOWN = 6

function tone(state: string): string {
  if (UNKNOWN.test(state)) return 'bg-[repeating-linear-gradient(45deg,var(--color-container-high)_0_4px,transparent_4px_8px)] border-outline text-ink-2'
  if (BAD.test(state)) return 'bg-red-soft border-red/50 text-red-ink'
  if (OK.test(state)) return 'bg-green-soft border-green/50 text-green-ink'
  return 'bg-container-high border-outline text-ink'
}

interface Props {
  spec: StateTimelineSpec
  windowFrom: string
  windowTo: string
  cursor: number | null
  onCursor: (ms: number | null) => void
  onSelectEvidence: (id: string) => void
}

/**
 * Swimlanes: one lane per entity (short codes, not UUIDs) in a fixed label column, a shared time axis, segments with
 * text only where it fits, the AI markers as dashed lines and the cursor shared with the other charts. Unknown or
 * missing states are hatched, never green.
 */
export function StateSwimlane({ spec, windowFrom, windowTo, cursor, onCursor, onSelectEvidence }: Props) {
  const [all, setAll] = useState(false)
  const [from, to] = laneSpan(spec, windowFrom, windowTo)
  const ts = timeScale(from, to, 0, 100)
  const pct = (v: string | number) => Math.min(100, Math.max(0, ts.x(v)))
  const lanes = all ? spec.lanes : spec.lanes.slice(0, LANES_SHOWN)
  return (
    <figure className="rounded-md border border-outline bg-surface p-3">
      <figcaption className="mb-2 flex flex-wrap items-center gap-2 text-sm font-medium">
        <span>{spec.title}</span>
        <span className="ml-auto flex flex-wrap gap-2 text-[11px] font-normal text-ink-2">
          <span><span className="mr-1 inline-block h-2 w-3 rounded-sm border border-green/50 bg-green-soft" />{t('normal')}</span>
          <span><span className="mr-1 inline-block h-2 w-3 rounded-sm border border-red/50 bg-red-soft" />{t('fault / blocked')}</span>
          <span><span className="mr-1 inline-block h-2 w-3 rounded-sm border border-outline bg-container-high" />{t('other')}</span>
          {spec.markers.length > 0 && <span>┆ {t('AI marker')}</span>}
        </span>
      </figcaption>
      <div className="grid grid-cols-[minmax(96px,160px)_1fr] gap-x-2" onMouseLeave={() => onCursor(null)}>
        {lanes.map((lane) => (
          <div key={lane.name} className="contents">
            <div className="truncate py-1 text-xs text-ink-2" title={lane.name}>{shortEntity(lane.name)}</div>
            <div className="relative h-7 border-b border-outline/40">
              {lane.segments.map((s, j) => {
                const left = pct(s.start)
                const width = Math.max(0.4, pct(s.end) - left)
                return (
                  <button key={j} type="button"
                    className={cx('absolute top-1 bottom-1 overflow-hidden rounded-sm border px-1 text-left text-[10px] leading-[18px] whitespace-nowrap focus-visible:outline-2 focus-visible:outline-primary', tone(s.state))}
                    style={{ left: `${left}%`, width: `${width}%` }}
                    title={`${s.state} · ${fmtTime(s.start)} → ${fmtTime(s.end)}`}
                    aria-label={`${shortEntity(lane.name)}: ${s.state}, ${fmtTime(s.start)} → ${fmtTime(s.end)}`}
                    onMouseMove={() => onCursor(isoMs(s.start))}
                    onClick={() => s.evidence_ids[0] && onSelectEvidence(s.evidence_ids[0])}>
                    {width >= LABEL_MIN_PCT && <span className="block truncate">{s.state}</span>}
                  </button>
                )
              })}
              {spec.markers.map((m, i) => (
                <span key={i} className={cx('pointer-events-none absolute top-0 bottom-0 border-l border-dashed border-current', MARKER_STYLE[m.role]?.className)} style={{ left: `${pct(m.at)}%` }} />
              ))}
              {cursor !== null && <span className="pointer-events-none absolute top-0 bottom-0 border-l border-ink" style={{ left: `${pct(cursor)}%` }} />}
            </div>
          </div>
        ))}
        <div />
        <div className="relative h-5 text-[10px] text-muted">
          {ts.ticks.map((tk, i) => (
            <span key={tk} className={cx('absolute top-1', i === 0 ? '' : i === ts.ticks.length - 1 ? '-translate-x-full' : '-translate-x-1/2')} style={{ left: `${pct(tk)}%` }}>
              {fmtTime(new Date(tk).toISOString())}
            </span>
          ))}
        </div>
      </div>
      {spec.markers.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-2">
          {spec.markers.map((m, i) => (
            <li key={i}>
              <button type="button" className="hover:underline" onClick={() => m.evidence_ids[0] && onSelectEvidence(m.evidence_ids[0])}>
                <span className={MARKER_STYLE[m.role]?.className}>┆ {MARKER_STYLE[m.role]?.label ?? m.role}</span> {fmtTime(m.at)} {m.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {spec.lanes.length > LANES_SHOWN && (
        <button type="button" className="mt-2 text-xs text-ink-2 hover:underline" onClick={() => setAll(!all)}>
          {all ? t('Show fewer lanes') : t('Show {count} more lanes', { count: spec.lanes.length - LANES_SHOWN })}
        </button>
      )}
    </figure>
  )
}

/**
 * The time the lanes and markers cover (a little margin each side), inside the evidence window: a 15-minute window with
 * 2 minutes of activity would squeeze every segment into a sliver.
 */
export function laneSpan(spec: StateTimelineSpec, windowFrom: string, windowTo: string): [string, string] {
  const times = [
    ...spec.lanes.flatMap((l) => l.segments.flatMap((s) => [isoMs(s.start), isoMs(s.end)])),
    ...spec.markers.map((m) => isoMs(m.at)),
  ].filter(Number.isFinite)
  const lo = isoMs(windowFrom)
  const hi = isoMs(windowTo)
  if (times.length === 0) return [windowFrom, windowTo]
  const a = Math.min(...times)
  const b = Math.max(...times)
  const pad = Math.max(2000, (b - a) * 0.04)
  return [new Date(Math.max(lo, a - pad)).toISOString(), new Date(Math.min(hi, b + pad)).toISOString()]
}
