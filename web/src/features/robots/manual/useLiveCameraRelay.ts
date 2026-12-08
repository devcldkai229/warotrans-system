import { useEffect, useState } from 'react'
import { ApiError } from '@/shared/api/client'
import { fetchRobotLiveFrame, leaseRobotLiveCamera } from '@/shared/api/fleet'

export type LiveCameraMode = 'detecting' | 'relay' | 'mjpeg'

/** A frame older than this is shown as "no recent frame", never as live (the Recorder's TTL is 3 s). */
export const LIVE_FRAME_STALE_MS = 3_000
const LEASE_RENEW_MS = 8_000
const RETRY_MS = 2_000

/**
 * Cloud Live Camera (production): holds the viewer lease and pulls the latest JPEG through the backend with the
 * Authorization header. The robot sends frames only while a lease is held, so closing the panel (inactive) stops the
 * robot's upload once the lease runs out. A backend without the relay answers `live_relay_off`: mode becomes
 * `mjpeg` and the panel uses the LAN stream (development).
 */
export function useLiveCameraRelay(robotId: string, active: boolean, nonce: number) {
  const [mode, setMode] = useState<LiveCameraMode>('detecting')
  const [src, setSrc] = useState<string | null>(null)
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null)
  const [error, setError] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    let stopped = false
    let objectUrl: string | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let renewAt = 0
    let poll = 400
    let lastSequence: string | null = null
    setMode('detecting')
    setError(false)
    setSrc(null)
    setLastFrameAt(null)

    const tick = async () => {
      if (stopped) return
      try {
        if (Date.now() >= renewAt) {
          const lease = await leaseRobotLiveCamera(robotId)
          poll = Math.max(250, lease.pollMilliseconds)
          renewAt = Date.now() + LEASE_RENEW_MS
          if (!stopped) setMode('relay')
        }
        const frame = await fetchRobotLiveFrame(robotId)
        if (frame && frame.sequence !== lastSequence && !stopped) {
          lastSequence = frame.sequence
          const url = URL.createObjectURL(frame.blob)
          if (objectUrl) URL.revokeObjectURL(objectUrl)
          objectUrl = url
          setSrc(url)
          setLastFrameAt(Date.now())
        }
        if (!stopped) setError(false)
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404 && cause.code === 'live_relay_off') {
          if (!stopped) setMode('mjpeg')
          return
        }
        if (!stopped) setError(true)
        renewAt = 0
        poll = RETRY_MS
      }
      if (!stopped) timer = setTimeout(() => void tick(), poll)
    }

    void tick()
    const clock = setInterval(() => setNow(Date.now()), 1_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      clearInterval(clock)
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [robotId, active, nonce])

  const stale = lastFrameAt === null || now - lastFrameAt > LIVE_FRAME_STALE_MS
  return { mode, src, lastFrameAt, stale, error }
}
