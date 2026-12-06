import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/authContext'
import { ApiError } from '@/shared/api/client'
import type { Robot } from '@/shared/api/contracts'
import { setRobotOperatingLimits } from '@/shared/api/fleet'
import { canActOnRobot, ROLES } from '@/shared/auth/roles'
import { Button } from '@/shared/ui/Button'
import { t } from '@/shared/i18n'

const toText = (value: number | null | undefined) => (value == null ? '' : String(value))
const toNumber = (value: string) => (value.trim() === '' ? null : Number(value))

/** Highest speed anyone may set on any robot (m/s); the backend refuses more. */
export const MAX_SPEED_MPS = 0.4

/** This robot's ceiling: the fleet's, or lower when its drive needs it (RBT-002 0.30 m/s, 70 % of its 8 V motors). */
export function speedCeiling(robot: Pick<Robot, 'maxSpeedLimitMps'>): number {
  const own = robot.maxSpeedLimitMps
  return own != null && own > 0 ? Math.min(own, MAX_SPEED_MPS) : MAX_SPEED_MPS
}
export const MAX_BATTERY_PERCENT = 95

/** What the field may hold while typing: never a minus sign, never above `max` (a larger figure becomes `max`). */
export function clampInput(value: string, max: number): string {
  const cleaned = value.replace(/-/g, '')
  if (cleaned.trim() === '') return ''
  const n = Number(cleaned)
  if (Number.isNaN(n)) return ''
  return n > max ? String(max) : cleaned
}

/** One line: the robot's own limits, or that it follows the fleet default / its current speed. */
export function limitsText(robot: Pick<Robot, 'minDispatchBatteryPercent' | 'maxSpeedMps'>): string {
  const battery = robot.minDispatchBatteryPercent == null
    ? t('fleet default')
    : `${robot.minDispatchBatteryPercent} %`
  const speed = robot.maxSpeedMps == null ? t("robot's own speed") : `${robot.maxSpeedMps} m/s`
  return t('Takes new Jobs from battery {battery}. Speed {speed}.', { battery, speed })
}

/**
 * Operating limits of one robot (Admin, Technician): below the minimum battery it takes no new Job (the Job it runs is
 * not stopped); the speed (at most 0.4 m/s, lower on a robot with its own ceiling) travels with every navigation. Empty = as before (fleet default battery,
 * the robot's own tuned speed).
 */
export function RobotOperatingLimitsCard({ robot }: { robot: Robot }) {
  const { capabilities } = useAuth()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [battery, setBattery] = useState(toText(robot.minDispatchBatteryPercent))
  const [speed, setSpeed] = useState(toText(robot.maxSpeedMps))
  const ceiling = speedCeiling(robot)
  const save = useMutation({
    mutationFn: () =>
      setRobotOperatingLimits(robot.id, { minDispatchBatteryPercent: toNumber(battery), maxSpeedMps: toNumber(speed) }),
    onSuccess: () => {
      setOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['robot', robot.id] })
    },
  })

  if (!canActOnRobot(capabilities, ROLES.adminOrTechnician, robot.id)) return null
  if (!open) {
    return (
      <div className="mb-4 flex items-center gap-3 text-sm text-ink-2">
        <span>{limitsText(robot)}</span>
        <Button variant="ghost" onClick={() => setOpen(true)}>
          {t('Edit')}
        </Button>
      </div>
    )
  }

  return (
    <section className="mb-4 flex flex-col gap-3 rounded-md border border-outline-soft p-4 text-sm">
      <div className="flex flex-wrap gap-3">
        <label className="flex flex-col gap-1">
          {t('Minimum battery for new Jobs (%)')}
          <input className="w-28 rounded-md border border-outline-soft bg-surface p-2" type="number" min={0} max={MAX_BATTERY_PERCENT} step={1}
            placeholder={t('fleet default')} value={battery} onChange={(e) => setBattery(clampInput(e.target.value, MAX_BATTERY_PERCENT))} />
        </label>
        <label className="flex flex-col gap-1">
          {t('Speed (m/s, at most {max})', { max: ceiling })}
          <input className="w-28 rounded-md border border-outline-soft bg-surface p-2" type="number" min={0} max={ceiling} step={0.01}
            placeholder={t("robot's own speed")} value={speed} onChange={(e) => setSpeed(clampInput(e.target.value, ceiling))} />
        </label>
      </div>
      <p className="text-xs text-ink-2">
        {t("Leave a field empty to keep the fleet default battery or the robot's current speed. A new speed applies from its next navigation.")}
      </p>
      <div className="flex gap-2">
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>
          {t('Save')}
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          {t('Cancel')}
        </Button>
      </div>
      {save.error ? <p className="text-xs text-red-ink">{save.error instanceof ApiError ? save.error.message : t('It could not be saved.')}</p> : null}
    </section>
  )
}
