import { Link } from 'react-router-dom'
import type { PayloadRecoveryBadge } from '@/shared/api/contracts'
import type { PinnedPayloadRecovery } from '@/shared/api/transportRequests'
import type { RecoveryPhase } from '@/shared/api/jobs'
import { PHASE_LABEL } from '@/features/jobs/recoveryModel'
import { t } from '@/shared/i18n'
import { formatRelativeTime } from '@/shared/lib/format'
import { cx } from '@/shared/lib/cx'
import { usePaths } from '@/shared/routing/usePaths'
import { StatusBadge } from '@/shared/ui/StatusBadge'

/**
 * 🛟 Payload recovery on a transport request: cargo is stuck on a failed robot. No priority to set: a payload recovery
 * always goes before every queued job, and among recoveries the case opened first goes first (#1 is served first).
 */
export function PayloadRecoveryTag({ recovery }: { recovery: PayloadRecoveryBadge }) {
  return (
    <StatusBadge tone="red" withDot>
      {t('🛟 Payload recovery #{n}', { n: recovery.queuePosition })}
    </StatusBadge>
  )
}

function phaseText(recovery: PayloadRecoveryBadge) {
  const phase = recovery.phase ? t(PHASE_LABEL[recovery.phase as RecoveryPhase] ?? recovery.phase) : t('Opened')
  return recovery.rescueRobotAssigned ? `${phase} · ${t('rescue robot assigned')}` : phase
}

/** In the request's detail: why it jumps the queue, and a link to the recovery. */
export function PayloadRecoveryBanner({ recovery }: { recovery: PayloadRecoveryBadge }) {
  const paths = usePaths()
  return (
    <div className="mb-4 flex flex-col gap-1 rounded-md bg-red-soft px-3 py-2.5 text-xs text-red-ink">
      <strong className="text-sm">{t('🛟 Payload recovery #{n} in the queue', { n: recovery.queuePosition })}</strong>
      <span>
        {t('Cargo is stuck on a failed robot (trip {jobNo}). It goes before every queued job; the case opened first goes first.', { jobNo: recovery.jobNo })}
      </span>
      <span className="text-muted">{t('Opened {when}', { when: formatRelativeTime(recovery.openedAt) })} · {phaseText(recovery)}</span>
      <Link className="self-start font-medium underline underline-offset-2" to={paths.job(recovery.jobId)}>{t('Open the recovery')}</Link>
    </div>
  )
}

/** Pinned above the status groups: every request with an open payload recovery, in the order they are served. */
export function PinnedPayloadRecoveries({ items, selectedId, onSelect }: {
  items: PinnedPayloadRecovery[]
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  if (items.length === 0) return null
  return (
    <section className="mb-2 rounded-md bg-red-soft px-2 pt-2 pb-2">
      <header className="flex items-center gap-2 px-2 pb-1.5 text-sm font-medium text-red-ink">
        <span>🛟 {t('Payload recovery · first in the queue')}</span>
        <span className="ml-auto text-xs tabular-nums">{items.length}</span>
      </header>
      <p className="px-2 pb-2 text-[11px] text-red-ink/80">{t('Served before every queued job; the case opened first goes first.')}</p>
      <ol className="flex flex-col gap-1.5">
        {items.map((item) => (
          <li key={`${item.transportRequestId}-${item.recovery.jobId}`}>
            <button
              type="button"
              className={cx(
                'flex w-full items-center gap-2.5 rounded-md bg-container px-3 py-2 text-left text-xs transition-colors duration-200 hover:bg-container-high',
                item.transportRequestId === selectedId && 'ring-2 ring-blue',
              )}
              onClick={() => onSelect(item.transportRequestId)}
            >
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-red text-[11px] font-semibold text-white tabular-nums">
                {item.recovery.queuePosition}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-mono font-medium">{item.requestCode} · {item.recovery.jobNo}</span>
                <span className="truncate text-muted">{formatRelativeTime(item.recovery.openedAt)} · {phaseText(item.recovery)}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  )
}
