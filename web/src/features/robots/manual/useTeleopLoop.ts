import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { teleopRobot } from '@/shared/api/fleet'

/** Setpoints repeat this often while the operator holds a direction; the robot stops ~0.5 s after the last one. */
const REPEAT_MS = 200

const errorText = (err: unknown) => (err instanceof ApiError || err instanceof Error ? err.message : String(err))

/** These answers stay the same for the next setpoint (lease lost, motion held, not allowed); a lost request may not. */
export const isRefusal = (err: unknown) => err instanceof ApiError && [400, 401, 403, 404, 409].includes(err.status)

/**
 * One teleop stream for every input (joystick, arrow buttons, keyboard, gamepad): `set(linear, angular)` with the
 * latest command, `{0, 0}` to stop. While non-zero it is re-sent every 200 ms; the change to zero is sent at once.
 * Stops on unmount, window blur and tab hide, so a lost pointer-up never leaves the robot driving.
 */
export function useTeleopLoop(robotId: string | null, assist: boolean) {
  const target = useRef<[number, number]>([0, 0])
  const timer = useRef<number | null>(null)
  /** The server refused this hold (lease lost, motion held…): nothing more is sent until the operator lets go. */
  const refused = useRef(false)
  const assistRef = useRef(assist)
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    assistRef.current = assist
  }, [assist])

  const send = useCallback(
    (linear: number, angular: number) => {
      if (!robotId) return
      teleopRobot(robotId, linear, angular, assistRef.current).then(
        () => setError(null),
        (err) => {
          if (isRefusal(err) && (linear !== 0 || angular !== 0)) {
            refused.current = true
            if (timer.current !== null) {
              window.clearInterval(timer.current)
              timer.current = null
            }
            setMoving(false)
          }
          setError(errorText(err))
        },
      )
    },
    [robotId],
  )

  const set = useCallback(
    (linear: number, angular: number) => {
      const [prevLinear, prevAngular] = target.current
      target.current = [linear, angular]
      const nowMoving = linear !== 0 || angular !== 0
      if (!nowMoving) {
        if (timer.current !== null) {
          window.clearInterval(timer.current)
          timer.current = null
        }
        if (!refused.current && (prevLinear !== 0 || prevAngular !== 0)) send(0, 0)
        refused.current = false
        setMoving(false)
        return
      }
      if (refused.current) return
      if (linear !== prevLinear || angular !== prevAngular) send(linear, angular)
      if (timer.current === null) {
        timer.current = window.setInterval(() => send(...target.current), REPEAT_MS)
      }
      setMoving(true)
    },
    [send],
  )

  const stop = useCallback(() => set(0, 0), [set])

  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && stop()
    window.addEventListener('blur', stop)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('blur', stop)
      document.removeEventListener('visibilitychange', onHide)
      stop()
    }
  }, [stop])

  return { set, stop, moving, error, clearError: () => setError(null) }
}
