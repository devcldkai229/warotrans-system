import { useEffect, useMemo, useRef, useState } from 'react'
import Hls from 'hls.js'
import { evidenceApi, type PlaybackGrant, type RecordingSpans } from '@/shared/api/evidence'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { Icon, type IconName } from '@/shared/ui/Icon'
import { cameraState, correctDrift, mediaAt, type CameraState } from './replayModel'

interface CameraPlayerProps {
  robotCode: string
  /** The Job this trip of the robot ran: a robot that did two Jobs of the request (or took one over) has two cameras. */
  jobNo?: string | null
  /** This trip took over another robot's Job (REASSIGN). */
  takeover?: boolean
  spans: RecordingSpans | null
  hasRecording: boolean
  cursorMs: number
  playing: boolean
  rate: number
  /** The secondary player starts at the lowest rendition (two streams at once on a modest browser). */
  secondary?: boolean
  /** Why there is no picture at the cursor (a warning with the reason), and where video resumes. */
  hole?: { title: string; reason: string; pending?: boolean; jumpLabel?: string; onJump?: () => void } | null
}

const RENEW_BEFORE_MS = 60_000
/** 2, 4, 8 … 30 s between attempts to get the video back. */
export const retryDelayMs = (attempt: number) => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))

const LOCAL_PLAYBACK = '/api/evidence/local-playback/'

/**
 * The local Recorder's video goes through the page's own origin (/api/evidence is proxied to the Recorder): its absolute
 * URL (http://localhost:5095/...) is another origin with no CORS header, so hls.js failed with manifestLoadError; and
 * from another device on the LAN "localhost" is that device. CloudFront URLs are kept as they are.
 */
export function playbackUrl(masterUrl: string): string {
  const at = masterUrl.indexOf(LOCAL_PLAYBACK)
  return at > 0 ? masterUrl.slice(at) : masterUrl
}

const STATE_LABEL: Record<CameraState, string> = {
  PLAYING: '',
  NO_VIDEO_AT_TIME: t('No video at this time'),
  PROCESSING: t('Video still processing'),
  SYNC_UNCERTAIN: t('Sync uncertain'),
  NO_CAMERA: t('No camera recording'),
}

/**
 * One robot camera, driven by the global UTC cursor (never by another camera): the cursor is mapped through this
 * recording's measured spans to a media time; the player is sought or nudged back onto it. Where no span covers the
 * cursor the video is hidden and the reason shown — never a frozen last frame.
 */
export function CameraPlayer({ robotCode, jobNo = null, takeover = false, spans, hasRecording, cursorMs, playing, rate, secondary = false, hole = null }: CameraPlayerProps) {
  const video = useRef<HTMLVideoElement>(null)
  const hls = useRef<Hls | null>(null)
  const [grant, setGrant] = useState<{ assetId: string; value: PlaybackGrant } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const position = useMemo(() => (spans ? mediaAt(spans.spans, cursorMs) : null), [spans, cursorMs])
  const processing = Boolean(spans?.assets.some((a) => a.status === 'QUEUED' || a.status === 'PROCESSING' || a.status === 'PENDING'))
  const state = error ? null : cameraState(position, processing, hasRecording)
  const assetId = position?.assetId ?? null

  // A grant per asset: short-lived (10 minutes), audited. Taken again a minute before it expires, so watching one video
  // for longer does not end in "Video error", and again after a failure (a network drop is not the end of the video).
  const [retry, setRetry] = useState(0)
  const failures = useRef(0)
  const signedQuery = useRef<string | null>(null)
  useEffect(() => {
    if (!assetId) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const again = (afterMs: number) => {
      timer = setTimeout(() => !cancelled && setRetry((n) => n + 1), afterMs)
    }
    const left = grant?.assetId === assetId ? Date.parse(grant.value.expiresAtUtc) - Date.now() : 0
    if (left > RENEW_BEFORE_MS) again(left - RENEW_BEFORE_MS)
    else {
      evidenceApi
        .grant(assetId)
        .then((value) => {
          if (cancelled) return
          signedQuery.current = value.query
          setGrant({ assetId, value })
        })
        .catch((e: Error) => {
          if (cancelled) return
          setError(e.message)
          again(retryDelayMs(++failures.current))
        })
    }
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [assetId, grant, retry])

  // The player is built per video, not per grant: a renewed signature is used by the next requests, without a reload.
  const masterUrl = grant?.value.masterUrl ?? null
  const cookies = grant?.value.mode === 'cookie'
  useEffect(() => {
    const element = video.current
    if (!element || !masterUrl) return
    setError(null)
    let timer: ReturnType<typeof setTimeout> | undefined
    if (Hls.isSupported()) {
      const instance = new Hls({
        // Every playlist and chunk request carries the signed policy (query mode); cookies travel by themselves.
        xhrSetup: (xhr, url) => {
          const query = signedQuery.current
          if (query) xhr.open('GET', url + (url.includes('?') ? '&' : '?') + query, true)
          xhr.withCredentials = cookies
        },
        startLevel: secondary ? 0 : -1,
      })
      instance.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        if (secondary) {
          const lowest = data.levels.reduce((best, level, i) => (level.height < data.levels[best].height ? i : best), 0)
          instance.autoLevelCapping = lowest
        }
      })
      instance.on(Hls.Events.FRAG_BUFFERED, () => {
        failures.current = 0
      })
      instance.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return
        const attempt = ++failures.current
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && attempt <= 2) {
          instance.recoverMediaError()
          return
        }
        setError(`${data.type}: ${data.details}`)
        // Dropping the grant takes a new one, which builds a new player: an expired signature or a short network loss
        // heals by itself, slower each time.
        timer = setTimeout(() => setGrant(null), retryDelayMs(attempt))
      })
      instance.loadSource(playbackUrl(masterUrl))
      instance.attachMedia(element)
      hls.current = instance
      return () => {
        clearTimeout(timer)
        instance.destroy()
        hls.current = null
      }
    }
    element.src = playbackUrl(masterUrl) + (signedQuery.current ? `?${signedQuery.current}` : '')
    return () => {
      element.removeAttribute('src')
    }
  }, [masterUrl, cookies, secondary])

  // Follow the cursor: seek when far off, nudge the speed when slightly off, pause when there is nothing to show.
  useEffect(() => {
    const element = video.current
    if (!element || !position || grant?.assetId !== position.assetId || state === 'NO_VIDEO_AT_TIME') {
      element?.pause()
      return
    }

    const action = correctDrift(position.seconds, element.currentTime, rate)
    if (action.kind === 'seek') element.currentTime = action.to
    element.playbackRate = action.kind === 'rate' ? action.rate : rate
    if (playing && element.paused) void element.play().catch(() => undefined)
    if (!playing && !element.paused) element.pause()
  }, [position, playing, rate, grant, state])

  const showVideo = state === 'PLAYING' || state === 'SYNC_UNCERTAIN'
  const overlayIcon: IconName = error ? 'alert' : state === 'PROCESSING' ? 'refresh' : state === 'NO_CAMERA' ? 'close' : 'clock'
  return (
    <figure className={cx('group relative overflow-hidden rounded-lg bg-black shadow-sm', secondary && 'ring-1 ring-black/10')}>
      <video ref={video} muted playsInline className={cx('aspect-video w-full', showVideo ? 'opacity-100' : 'opacity-0')} />
      <figcaption className={cx('absolute flex items-center gap-1.5', secondary ? 'left-1.5 top-1.5' : 'left-3 top-3')}>
        <span className={cx('rounded-sm bg-black/65 font-mono font-semibold text-white backdrop-blur-sm', secondary ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-1 text-xs')}>
          {robotCode}
          {jobNo ? <span className="font-normal text-white/80"> · {jobNo}</span> : null}
          {spans?.nominalFovDegrees && !secondary ? <span className="font-normal text-white/70"> · {spans.nominalFovDegrees}°</span> : null}
        </span>
        {takeover ? (
          <span
            className={cx('rounded-sm bg-amber-400/95 font-semibold text-black', secondary ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-1 text-xs')}
            title={t("This robot took over another robot's Job")}
          >
            {t('Took over')}
          </span>
        ) : null}
        {position && !secondary ? (
          <span className="rounded-sm bg-black/65 px-2 py-1 font-mono text-xs text-white/80 backdrop-blur-sm" title={t('Time sync of this frame')}>
            ±{Math.round(position.errorMs)} ms
          </span>
        ) : null}
      </figcaption>
      {state === 'SYNC_UNCERTAIN' ? (
        <span className="absolute right-3 top-3 rounded-sm bg-amber-400/95 px-2 py-1 text-xs font-semibold text-black">{STATE_LABEL.SYNC_UNCERTAIN}</span>
      ) : null}
      {!showVideo && hole && !error ? (
        <div
          role="status"
          data-testid="video-hole"
          className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-b from-slate-800 to-slate-950 p-4 text-center text-white/85"
        >
          <span
            className={cx('inline-flex items-center justify-center rounded-full', secondary ? 'size-7' : 'size-11')}
            style={hole.pending ? { background: 'rgb(96 165 250 / 0.18)', color: '#93c5fd' } : { background: 'rgb(251 191 36 / 0.15)', color: '#fcd34d' }}
          >
            <Icon name={hole.pending ? 'refresh' : 'alert'} size={secondary ? 15 : 22} className={hole.pending ? 'animate-spin' : undefined} />
          </span>
          <span className={cx('font-semibold text-white', secondary ? 'text-[11px]' : 'text-sm')}>{hole.title}</span>
          {!secondary ? <span className="max-w-md text-xs text-white/70">{hole.reason}</span> : null}
          {!secondary && hole.onJump ? (
            <button
              type="button"
              onClick={hole.onJump}
              className="mt-1 inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/20"
            >
              <Icon name="play" size={12} />
              {hole.jumpLabel}
            </button>
          ) : null}
        </div>
      ) : !showVideo ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-b from-slate-800 to-slate-950 p-4 text-center text-white/80">
          <Icon name={overlayIcon} size={secondary ? 18 : 28} className={cx('text-white/60', state === 'PROCESSING' && 'animate-spin')} />
          <span className={secondary ? 'text-[11px]' : 'text-sm'}>{error ? `${t('Video error')}: ${error}` : state ? STATE_LABEL[state] : ''}</span>
        </div>
      ) : null}
    </figure>
  )
}
