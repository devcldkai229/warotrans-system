import { t } from '@/shared/i18n'
import { LANE_CENTRE_METERS, PLAN_LANE_COLOR, type PlanLaneSummary } from '@/shared/map/planLane'

export interface PlanLaneRow {
  robotCode: string
  summary: PlanLaneSummary
}

const percent = (share: number) => `${Math.round(share * 100)} %`
const cm = (metres: number | null) => (metres == null ? '—' : `${Math.round(metres * 100)} cm`)

/** Fleet map, "Plan vs lane centre": the colour key and, per robot with a live plan, how much of it keeps to the lanes. */
export function PlanLanePanel({ rows }: { rows: PlanLaneRow[] }) {
  const legend: { mark: keyof typeof PLAN_LANE_COLOR; label: string }[] = [
    { mark: 'centre', label: t('On the lane centre (≤ {cm} cm)', { cm: Math.round(LANE_CENTRE_METERS * 100) }) },
    { mark: 'lane', label: t('In the lane, off its centre') },
    { mark: 'off', label: t('Outside every lane') },
  ]
  return (
    <div
      data-map-ui
      className="pointer-events-auto absolute bottom-3 left-3 z-5 w-72 rounded-xl border border-[var(--otto-hud-border)] bg-[var(--otto-hud-bg)] p-3 text-xs text-ink shadow-float backdrop-blur-md"
    >
      <div className="mb-1.5 font-semibold">{t('Plan vs lane centre')}</div>
      <div className="flex flex-col gap-1 text-[11px] text-muted">
        {legend.map((item) => (
          <span key={item.mark} className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 shrink-0 rounded-full" style={{ background: PLAN_LANE_COLOR[item.mark] }} />
            {item.label}
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-0 w-3 shrink-0 border-t border-dashed border-ink" />
          {t('Lane centre line the plan rides')}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="mt-2 text-[11px] text-muted">{t('No robot has a live plan now.')}</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2 border-t border-outline-soft pt-2">
          {rows.map(({ robotCode, summary }) => (
            <div key={robotCode} className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold">{robotCode}</span>
                <span className="tabular-nums">
                  {t('{lane} in lane · {centre} on centre', { lane: percent(summary.onLaneShare), centre: percent(summary.onCentreShare) })}
                </span>
              </div>
              <div className="text-[11px] text-muted tabular-nums">
                {t('Offset from centre: mean {mean}, max {max}', { mean: cm(summary.meanOffsetM), max: cm(summary.maxOffsetM) })}
              </div>
              {summary.laneCodes.length > 0 ? (
                <div className="text-[11px] break-words text-muted">
                  {t('Lanes: {lanes}', { lanes: summary.laneCodes.join(' → ') })}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
