import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom'
import { useAuth } from '@/features/auth/authContext'
import { evidenceApi, type EvidenceEvent, type PlanResponse, type RecordingSpans, type ReplayRecording, type ReplayRun, type TrajectoryResponse } from '@/shared/api/evidence'
import { getMapVersionDetail } from '@/shared/api/navigation'
import { hasRole, ROLES } from '@/shared/auth/roles'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatDateTimeFull, humanize } from '@/shared/lib/format'
import { WarehouseMap, type MapCallout, type MapRobot, type MapTrail } from '@/shared/map/WarehouseMap'
import { mapDetailToGeometry } from '@/shared/map/mapVersionGeometry'
import { usePaths } from '@/shared/routing/usePaths'
import { Button } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { Icon, type IconName } from '@/shared/ui/Icon'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { InvestigateWithAiButton } from './InvestigateWithAiButton'
import { EVIDENCE_LABEL, EVIDENCE_TONE, SEVERITY_LABEL, SEVERITY_TONE } from './journalTones'
import { CameraPlayer } from './replay/CameraPlayer'
import { EventTicker } from './replay/EventTicker'
import { JourneyTimeline, NOTE_COLOR, SEVERITY_COLOR, STEP_OTHER_COLOR, STEP_TYPE_COLOR, stepColor, stepsOfRun } from './replay/JourneyTimeline'
import {
  cameraState,
  clipWindow,
  currentEventId,
  eventJump,
  filterEvents,
  foldRepeats,
  formatElapsed,
  incidents,
  isFailure,
  isFleetingRun,
  mediaAt,
  ms,
  pathUntil,
  planAt,
  poseAt,
  activityAt,
  holeAt,
  lastVideoMs,
  runOfRobotAt,
  stepAt,
  stepJump,
  stepTimeline,
  videoHoles,
  PENDING_HOLE_REASONS,
  type Activity,
  type EventLevel,
  type FoldedEvent,
  type StepSpan,
  type VideoHole,
} from './replay/replayModel'

const COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed']
const RATES = [0.5, 1, 2, 4]
const SKIP_MS = 5000
/** How often an unfinished journal is read again: the replay follows a trip that is still running. */
const LIVE_MS = 10_000
/** Video normally arrives about a minute behind; later than this, the robot or its network has a problem. */
const LATE_MS = 180_000
const HOLE_LATE =
  'This part is late: the robot is offline or its network is slow. The recording is kept on the robot and is sent when it is connected again.'

/**
 * How often the playing clock redraws the page. The video plays on its own; 60 redraws a second of the whole page (map,
 * timeline, hundreds of events) made long journeys stutter.
 */
const TICK_MS = 50

/** The data of each query; the list itself only changes when some data does. */
const dataOf = <T,>(results: { data: T | undefined }[]): (T | undefined)[] => results.map((r) => r.data)

/** ?t= of a link, or null when it is missing or not a time. */
function linkTime(value: string | null): number | null {
  const time = value ? Number(value) : Number.NaN
  return Number.isFinite(time) ? time : null
}

interface Camera {
  run: ReplayRun
  rec: ReplayRecording | null
}

type Tab = 'events' | 'notes' | 'details'

const CAMERA_TEXT: Record<string, string> = {
  PLAYING: 'Video',
  NO_VIDEO_AT_TIME: 'No video at this time',
  PROCESSING: 'Video still processing',
  SYNC_UNCERTAIN: 'Sync uncertain',
  NO_CAMERA: 'No camera recording',
}

/** Opens the journal of a transport request (links from the trip and request screens). */
export function JournalByRequestRedirect() {
  const { transportRequestId = '' } = useParams()
  const paths = usePaths()
  const journal = useQuery({ queryKey: ['evidence-journal-by-request', transportRequestId], queryFn: () => evidenceApi.journalByRequest(transportRequestId) })
  if (journal.data) return <Navigate to={paths.journals(journal.data.id)} replace />
  return <div className="p-10 text-sm text-ink-2">{journal.isError ? t('No evidence journal for this request yet.') : t('Loading…')}</div>
}

/**
 * Journey Replay (spec §11.3–11.5): every robot of a transport request on one UTC timeline. One global cursor drives
 * the main camera, the map (path so far, plan of the moment, the robot where it really was) and the event list.
 * Keyboard: Space plays / pauses, ← → move 5 s, [ ] jump to the previous / next incident.
 * Deep link: ?t=<ms>&run=<id>, or &robot=<code> when the link does not know the run; &play=1 starts playing.
 *
 * It works while the request is still open: robots send video in pieces of about a minute, and the path, events and
 * video are read again every few seconds. When the cursor reaches a part that has not arrived yet, the clock waits there
 * and goes on by itself once the video is in.
 */
export function JournalReplayPage() {
  const { journalId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const { capabilities } = useAuth()
  const paths = usePaths()
  const queryClient = useQueryClient()
  const manifestQuery = useQuery({ queryKey: ['evidence-replay', journalId], queryFn: () => evidenceApi.replay(journalId), refetchInterval: (q) => (stillArriving(q.state.data) ? LIVE_MS : 60_000) })
  const manifest = manifestQuery.data
  const live = stillArriving(manifest)
  const refetchInterval = live ? LIVE_MS : (false as const)
  const runs = useMemo(() => manifest?.runs ?? [], [manifest])
  const fromMs = ms(manifest?.fromUtc) ?? 0
  const toMs = Math.max(ms(manifest?.toUtc) ?? 0, fromMs + 1000)

  const [cursor, setCursor] = useState<number | null>(() => linkTime(params.get('t')))
  const [playing, setPlaying] = useState(params.get('play') === '1')
  const [rate, setRate] = useState(1)
  const [pickedRun, setMainRun] = useState<string | null>(params.get('run'))
  // The link's own moment and robot, read once: the address bar is rewritten as the cursor moves.
  const [link] = useState(() => ({ robot: params.get('robot'), atMs: linkTime(params.get('t')) }))
  const mainRun = pickedRun ?? runOfRobotAt(runs, link.robot, link.atMs)
  // An incident clip being watched: 10 s before to 10 s after one event, on that robot's camera; play stops at its end.
  const [clip, setClip] = useState<{ eventId: string; atMs: number; startMs: number; endMs: number; label: string } | null>(null)
  const clipEnd = useRef<number | null>(null)
  useEffect(() => {
    clipEnd.current = clip?.endMs ?? null
  }, [clip])
  const [tab, setTab] = useState<Tab>('events')
  const trajectories = useQueries({
    queries: runs.map((run) => ({
      queryKey: ['evidence-trajectory', run.id],
      queryFn: () => evidenceApi.trajectory(run.id),
      enabled: run.trajectoryAvailable,
      staleTime: 60_000,
      // A run that is over and settled is not read again.
      refetchInterval,
    })),
    combine: dataOf<TrajectoryResponse>,
  })
  const plans = useQueries({
    queries: runs.map((run) => ({ queryKey: ['evidence-plans', run.id], queryFn: () => evidenceApi.plans(run.id), enabled: run.planCount > 0, staleTime: 60_000, refetchInterval })),
    combine: dataOf<PlanResponse[]>,
  })
  const recordings = useMemo(() => runs.flatMap((run) => run.recordings), [runs])
  const spans = useQueries({
    queries: recordings.map((r) => ({ queryKey: ['evidence-spans', r.id], queryFn: () => evidenceApi.spans(r.id), refetchInterval: live ? LIVE_MS : 60_000 })),
    combine: dataOf<RecordingSpans>,
  })
  const spansByRecording = useMemo(() => {
    const out: Record<string, RecordingSpans | undefined> = {}
    recordings.forEach((r, i) => (out[r.id] = spans[i]))
    return out
  }, [recordings, spans])
  // Until the technician moves it (or a deep link sets it), the cursor sits on the first frame of video: the journal
  // opens a moment before the camera starts, and opening on "No video at this time" looked broken.
  const firstFootageMs = useMemo(() => {
    const starts = Object.values(spansByRecording).flatMap((r) => (r?.spans ?? []).map((sp) => Date.parse(sp.utcStart)))
    const first = starts.length > 0 ? Math.min(...starts) : null
    return first != null && first > fromMs && first < toMs ? first : fromMs
  }, [spansByRecording, fromMs, toMs])
  const cursorMs = Math.min(Math.max(cursor ?? firstFootageMs, fromMs), toMs)

  // Every stretch of a run without picture, with its reason (camera late, robot stopped recording, no video at all…).
  // Unknown while a recording's spans are still loading: no warning rather than a wrong one.
  const holesByRun = useMemo(() => {
    const out: Record<string, VideoHole[]> = {}
    for (const run of runs) {
      const runStart = ms(run.startedAtUtc)
      if (runStart == null) continue
      const loaded = run.recordings.map((rec) => spansByRecording[rec.id])
      if (loaded.some((x) => !x)) continue
      out[run.id] = videoHoles(
        loaded.flatMap((x) => x!.spans),
        loaded.flatMap((x) => x!.gaps),
        runStart,
        ms(run.endedAtUtc) ?? toMs,
        run.endedAtUtc == null,
      )
    }
    return out
  }, [runs, spansByRecording, toMs])
  const selectedRunId = mainRun ?? runs[0]?.id ?? null
  const cursorHole = holeAt(holesByRun[selectedRunId ?? ''] ?? [], cursorMs)
  // Playing has reached video that is still on its way: the clock stands still until it arrives, then goes on.
  const waitingForVideo = playing && cursorHole != null && PENDING_HOLE_REASONS.has(cursorHole.reason)

  // The global clock: real time × rate while playing. It belongs to the page, never to a video player.
  const last = useRef<number | null>(null)
  useEffect(() => {
    if (!playing || waitingForVideo) {
      last.current = null
      return
    }
    let frame = 0
    const step = (now: number) => {
      const before = last.current ?? now
      if (last.current != null && now - before < TICK_MS) {
        frame = requestAnimationFrame(step)
        return
      }
      last.current = now
      setCursor((c) => {
        const current = c ?? firstFootageMs
        const next = current + (now - before) * rate
        const stopAt = clipEnd.current
        if (stopAt != null && current < stopAt && next >= stopAt) {
          setPlaying(false)
          return stopAt
        }
        if (next >= toMs) {
          // The end of what is known so far is not the end of a trip that still runs: wait there for the rest.
          if (!live) setPlaying(false)
          return toMs
        }
        return next
      })
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [playing, waitingForVideo, live, rate, fromMs, toMs, firstFootageMs])

  // Deep link kept current (rounded to 100 ms, written at most twice a second).
  useEffect(() => {
    const id = setTimeout(() => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current)
          next.set('t', String(Math.round(cursorMs / 100) * 100))
          if (mainRun) next.set('run', mainRun)
          next.delete('robot')
          next.delete('play')
          return next
        },
        { replace: true },
      )
    }, 500)
    return () => clearTimeout(id)
  }, [cursorMs, mainRun, setParams])

  const eventsQuery = useQuery({ queryKey: ['evidence-events', journalId], queryFn: () => evidenceApi.events(journalId), enabled: Boolean(manifest), refetchInterval })
  const notesQuery = useQuery({ queryKey: ['evidence-notes', journalId], queryFn: () => evidenceApi.annotations(journalId), enabled: Boolean(manifest) })
  const mapVersionId = runs.find((r) => r.mapVersionId)?.mapVersionId ?? null
  const mapQuery = useQuery({ queryKey: ['map-detail', mapVersionId], queryFn: () => getMapVersionDetail(mapVersionId!), enabled: Boolean(mapVersionId), staleTime: 300_000 })
  const geometry = useMemo(() => mapDetailToGeometry(mapQuery.data), [mapQuery.data])
  const events = useMemo(() => eventsQuery.data ?? [], [eventsQuery.data])
  const steps = useMemo(() => stepTimeline(events), [events])

  const seek = useCallback((time: number) => setCursor(Math.min(Math.max(time, fromMs), toMs)), [fromMs, toMs])
  const [eventLevel, setEventLevel] = useState<EventLevel>('incidents')
  const [eventRun, setEventRun] = useState<string | null>(null)
  // [ ] and the incident buttons go through what the list shows (only failures when "Errors" is picked), never INFO.
  const jumpable = useMemo(() => filterEvents(events, eventLevel === 'all' ? 'incidents' : eventLevel, eventRun), [events, eventLevel, eventRun])
  const showEventRobot = useCallback((runId: string | null) => {
    if (runId && runs.some((r) => r.id === runId)) setMainRun(runId)
  }, [runs])
  const jump = useCallback(
    (direction: 1 | -1) => {
      const target = eventJump(jumpable, cursorMs, direction)
      if (!target) return
      showEventRobot(target.runId)
      seek(Date.parse(target.occurredAtUtc) - 3000)
    },
    [jumpable, cursorMs, seek, showEventRobot],
  )
  const playClip = useCallback(
    (e: EvidenceEvent) => {
      const atMs = Date.parse(e.occurredAtUtc)
      const window = clipWindow(atMs, fromMs, toMs)
      showEventRobot(e.runId)
      setClip({ eventId: e.id, atMs, ...window, label: e.message ?? humanize(e.eventType) })
      setRate(1)
      seek(window.startMs)
      setPlaying(true)
    },
    [fromMs, toMs, seek, showEventRobot],
  )
  const jumpStep = useCallback(
    (direction: 1 | -1, among: StepSpan[] = steps) => {
      const target = stepJump(among, cursorMs, direction)
      if (target != null) seek(target)
    },
    [steps, cursorMs, seek],
  )

  // Keyboard shortcuts, except while typing a note.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      if (event.key === ' ') {
        event.preventDefault()
        setPlaying((p) => !p)
      } else if (event.key === 'ArrowRight' && target?.getAttribute('role') !== 'slider') seek(cursorMs + (event.shiftKey ? 1000 : SKIP_MS))
      else if (event.key === 'ArrowLeft' && target?.getAttribute('role') !== 'slider') seek(cursorMs - (event.shiftKey ? 1000 : SKIP_MS))
      else if (event.key === ']') jump(1)
      else if (event.key === '[') jump(-1)
      else if (event.key === '.') jumpStep(1)
      else if (event.key === ',') jumpStep(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cursorMs, seek, jump, jumpStep])

  const addNote = useMutation({
    mutationFn: (body: { category: string; note: string }) =>
      evidenceApi.addAnnotation(journalId, { atUtc: new Date(cursorMs).toISOString(), runId: selectedRunId, ...body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['evidence-notes', journalId] }),
  })
  const [noteText, setNoteText] = useState('')
  const [noteCategory, setNoteCategory] = useState('OBSERVATION')

  const robots: MapRobot[] = []
  const trails: MapTrail[] = []
  const callouts: MapCallout[] = []
  runs.forEach((run, i) => {
    const color = COLORS[i % COLORS.length]
    const points = trajectories[i]?.points ?? []
    trails.push({ segments: pathUntil(points, cursorMs), color, joinGaps: false })
    const plan = planAt(plans[i] ?? [], cursorMs)
    if (plan) trails.push({ segments: [plan.pathPoints.map(([x, y]) => ({ x, y }))], color, dashed: true })
    const pose = poseAt(points, cursorMs)
    const active = (ms(run.startedAtUtc) ?? 0) <= cursorMs && cursorMs <= (ms(run.endedAtUtc) ?? Number.POSITIVE_INFINITY)
    if (pose) robots.push({ code: run.robotCode, status: 'EXECUTING', x: pose.x, y: pose.y, yaw: pose.yaw })
    else if (active && points.length > 0) {
      const lastValid = [...points].reverse().find((p) => p[0] <= cursorMs && p[4] === 1)
      // An invalid sample = the robot said it was not localized; no sample at all = the robot sent no position here.
      const lastSample = [...points].reverse().find((p) => p[0] <= cursorMs)
      const why = lastSample && lastSample[4] === 0 ? t('Position unknown (localization gap)') : t('No position data at this moment')
      if (lastValid) callouts.push({ x: lastValid[1], y: lastValid[2], tone: 'warn', lines: [run.robotCode, why] })
    }
  })

  const selectedIndex = Math.max(0, runs.findIndex((r) => r.id === selectedRunId))
  const selectedRun = runs[selectedIndex]
  const cameras: Camera[] = runs.flatMap((run): Camera[] => (run.recordings.length > 0 ? run.recordings.map((rec) => ({ run, rec })) : [{ run, rec: null }]))
  // The camera of a run that covers the cursor; when a run has several recordings (reboot) the one holding the cursor.
  const pickRecording = (runId: string) => {
    const options = cameras.filter((c) => c.run.id === runId && c.rec)
    return options.find((c) => c.rec && spansByRecording[c.rec.id] && mediaAt(spansByRecording[c.rec.id]!.spans, cursorMs)) ?? options[0] ?? null
  }
  const others = runs.filter((run) => run.id !== selectedRunId && !isFleetingRun(run))
  const holeFor = (run: ReplayRun): { title: string; reason: string; pending: boolean; jumpLabel?: string; onJump?: () => void } | null => {
    const hole = holeAt(holesByRun[run.id] ?? [], cursorMs)
    if (!hole) return null
    const span = hole.reason === 'NO_RECORDING' || PENDING_HOLE_REASONS.has(hole.reason) ? '' : ` · ${clockOf(hole.fromMs)} → ${clockOf(hole.toMs)} (${formatElapsed(Math.round((hole.toMs - hole.fromMs) / 1000) * 1000)})`
    const pending = PENDING_HOLE_REASONS.has(hole.reason)
    // For video still on its way the useful place to go is the newest piece that is here.
    const newest = pending ? lastVideoMs(run.recordings.flatMap((rec) => spansByRecording[rec.id]?.spans ?? [])) : null
    const latestMs = newest != null ? Math.max(newest - 20_000, ms(run.startedAtUtc) ?? fromMs) : null
    const title = pending ? (playing && run.id === selectedRunId ? 'Waiting for the video: it starts here by itself' : 'Video not here yet') : hole.reason === 'NO_RECORDING' ? 'No video for this trip' : 'No video at this moment'
    return {
      title: `${t(title)}${span}`,
      reason: t(pending && manifestQuery.dataUpdatedAt - cursorMs > LATE_MS ? HOLE_LATE : HOLE_REASON[hole.reason] ?? 'No video was received for this part'),
      pending,
      jumpLabel: latestMs != null && newest != null
        ? t('Watch the newest video (up to {time})', { time: clockOf(newest) })
        : hole.nextVideoMs != null ? t('Go to the next video ({time})', { time: clockOf(hole.nextVideoMs) }) : undefined,
      onJump: latestMs != null ? () => seek(latestMs) : hole.nextVideoMs != null ? () => seek(hole.nextVideoMs!) : undefined,
    }
  }
  const selectedSteps = selectedRun ? stepsOfRun(steps, selectedRun, runs.length) : []
  const currentStep = stepAt(selectedSteps, cursorMs)
  const activeEvent = currentEventId(events, cursorMs)
  const visibleRows = useMemo(() => foldRepeats(filterEvents(events, eventLevel, eventRun)), [events, eventLevel, eventRun])
  const incidentCount = useMemo(() => incidents(events).length, [events])
  const failureCount = useMemo(() => events.filter(isFailure).length, [events])
  const notes = notesQuery.data ?? []
  const seekEvent = useCallback(
    (e: EvidenceEvent) => {
      showEventRobot(e.runId)
      seek(Date.parse(e.occurredAtUtc) - 3000)
    },
    [seek, showEventRobot],
  )
  const exportPacket = useMutation({ mutationFn: (requestCode: string) => evidenceApi.exportPacket(journalId, requestCode) })

  // One failed background read (every 10 s while the trip runs) must not throw away the page being watched.
  if (!manifest) {
    return manifestQuery.isError
      ? <div className="p-10 text-sm text-red-ink">{(manifestQuery.error as Error).message}</div>
      : <div className="p-10 text-sm text-ink-2">{t('Loading…')}</div>
  }

  const selectedPose = selectedRun ? poseAt(trajectories[selectedIndex]?.points ?? [], cursorMs) : null
  const selectedPlan = selectedRun ? planAt(plans[selectedIndex] ?? [], cursorMs) : null
  const legStart = currentStep && selectedRun ? poseAt(trajectories[selectedIndex]?.points ?? [], currentStep.startMs + 300) : null
  const activity = activityAt(selectedSteps, currentStep, legStart, geometry.endpoints.map((e) => ({ code: e.code, name: e.name, x: e.x, y: e.y })))
  const selectedCam = selectedRun ? pickRecording(selectedRun.id) : null
  const selectedSpans = selectedCam?.rec ? spansByRecording[selectedCam.rec.id] ?? null : null
  const selectedCamState = cameraState(
    selectedSpans ? mediaAt(selectedSpans.spans, cursorMs) : null,
    Boolean(selectedSpans?.assets.some((a) => a.status !== 'READY' && a.status !== 'FAILED')),
    Boolean(selectedCam?.rec),
  )
  const canAnnotate = hasRole(capabilities, ROLES.adminOrTechnician)
  const canExport = hasRole(capabilities, ROLES.adminOrTechnician)
  const duration = toMs - fromMs
  const atEnd = cursorMs >= toMs

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto flex max-w-[1600px] flex-col gap-4 px-4 pt-5 pb-16 sm:px-6">
        {/* Header */}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Link to={paths.journals()} className="inline-flex items-center gap-1.5 rounded-sm px-2 py-1 text-sm text-ink-2 hover:bg-container-high hover:text-ink">
            <Icon name="arrowLeft" size={14} />
            {t('Transport journals')}
          </Link>
          <div className="flex min-w-0 flex-col">
            <h1 className="truncate text-xl font-semibold">{manifest.requestCode}</h1>
            <span className="text-xs text-ink-2">
              {formatDateTimeFull(manifest.fromUtc)} · {formatElapsed(duration)} · {t('{count} containers', { count: manifest.requestedContainerCount })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone="grey">{`${t('Request')}: ${manifest.sourceTransportStatus ? humanize(manifest.sourceTransportStatus) : '—'}`}</StatusBadge>
            <StatusBadge tone={EVIDENCE_TONE[manifest.evidenceStatus] ?? 'grey'}>
              {`${t('Evidence')}: ${t(EVIDENCE_LABEL[manifest.evidenceStatus] ?? manifest.evidenceStatus)}`}
            </StatusBadge>
            {incidentCount > 0 ? <StatusBadge tone="amber">{t('{count} incidents', { count: incidentCount })}</StatusBadge> : null}
          </div>
          <span className="ml-auto" />
          {hasRole(capabilities, ROLES.adminOrTechnician) ? <InvestigateWithAiButton journalId={journalId} /> : null}
          {canExport ? (
            <Button size="sm" variant="outline" disabled={exportPacket.isPending} onClick={() => exportPacket.mutate(manifest.requestCode)}>
              <Icon name="download" size={14} />
              {t('Export evidence')}
            </Button>
          ) : null}
        </header>
        {exportPacket.isError ? <p role="alert" className="rounded-sm bg-red-soft px-3 py-2 text-sm text-red-ink">{exportPacket.error.message}</p> : null}

        {live && runs.length > 0 ? (
          <LiveNotice
            rows={runs.filter((run) => !isFleetingRun(run)).map((run) => ({
              id: run.id,
              robot: run.robotCode,
              job: run.sourceJobNo,
              running: run.endedAtUtc == null,
              newestMs: lastVideoMs(run.recordings.flatMap((rec) => spansByRecording[rec.id]?.spans ?? [])),
              pending: (holesByRun[run.id] ?? []).some((h) => PENDING_HOLE_REASONS.has(h.reason)),
            }))}
            onWatch={(runId, newest) => {
              setMainRun(runId)
              seek(newest - 20_000)
              setPlaying(true)
            }}
          />
        ) : null}

        <EvidenceNotice status={manifest.evidenceStatus} runs={runs} holesByRun={holesByRun} onSeek={seek} />

        {runs.length === 0 ? (
          <div className="rounded-lg bg-container p-8 text-center text-sm text-ink-2">{t('No robot has taken a trip of this request yet.')}</div>
        ) : (
          <>
            {/* Camera + map */}
            <div className="grid gap-4 xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
              <section className="flex flex-col gap-3">
                {clip ? (
                  <ClipBar
                    clip={clip}
                    cursorMs={cursorMs}
                    playing={playing}
                    onReplay={() => {
                      seek(clip.startMs)
                      setPlaying(true)
                    }}
                    onClose={() => setClip(null)}
                  />
                ) : null}
                {selectedRun ? (
                  <CameraPlayer
                    robotCode={selectedRun.robotCode}
                    jobNo={selectedRun.sourceJobNo}
                    takeover={selectedRun.startReason === 'REASSIGN'}
                    spans={selectedSpans}
                    hasRecording={Boolean(selectedCam?.rec)}
                    cursorMs={cursorMs}
                    playing={playing}
                    rate={rate}
                    hole={holeFor(selectedRun)}
                  />
                ) : null}
                {selectedRun ? (
                  <CurrentStepBar
                    steps={selectedSteps}
                    current={currentStep}
                    cursorMs={cursorMs}
                    color={COLORS[selectedIndex % COLORS.length]!}
                    onSeek={seek}
                    onJump={(direction) => jumpStep(direction, selectedSteps)}
                  />
                ) : null}
                <EventTicker events={events} cursorMs={cursorMs} onSeek={seek} />
                {others.length > 0 ? (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {others.map((run) => {
                      const cam = pickRecording(run.id)
                      return (
                        <button key={run.id} type="button" className="text-left" onClick={() => setMainRun(run.id)} title={t('Show this camera large')}>
                          <CameraPlayer
                            robotCode={run.robotCode}
                            jobNo={run.sourceJobNo}
                            takeover={run.startReason === 'REASSIGN'}
                            spans={cam?.rec ? spansByRecording[cam.rec.id] ?? null : null}
                            hasRecording={Boolean(cam?.rec)}
                            cursorMs={cursorMs}
                            playing={playing}
                            rate={rate}
                            secondary
                            hole={holeFor(run)}
                          />
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </section>

              <section className="flex flex-col gap-3">
                <div className="relative h-[360px] overflow-hidden rounded-lg border border-outline-soft bg-container xl:h-[420px]">
                  <WarehouseMap
                    yawUnit="rad"
                    endpoints={geometry.endpoints}
                    edges={geometry.edges}
                    zones={geometry.zones}
                    bounds={geometry.bounds}
                    occupancyImageUrl={geometry.occupancyImageUrl}
                    layers={{ occupancy: true }}
                    labels="focus"
                    robots={robots}
                    trails={trails}
                    callouts={callouts}
                    focusRobotCodes={selectedRun ? [selectedRun.robotCode] : []}
                  />
                </div>
                <div className="-mt-1 flex flex-wrap gap-4 px-1 text-[11px] text-ink-2">
                  <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 rounded" style={{ background: COLORS[selectedIndex % COLORS.length] }} />{t('Driven path')}</span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-0 w-5 border-t-2 border-dashed" style={{ borderColor: COLORS[selectedIndex % COLORS.length] }} />
                    {t('Planned route')}
                  </span>
                </div>
                {selectedRun ? (
                  <dl className="grid grid-cols-2 gap-2 text-xs">
                    <Fact icon="crosshair" label={t('Position')} mono>
                      {selectedPose ? `${selectedPose.x.toFixed(2)}, ${selectedPose.y.toFixed(2)} · ${((selectedPose.yaw * 180) / Math.PI).toFixed(0)}°` : t('Unknown')}
                    </Fact>
                    <Fact icon="route" label={t('What the robot is doing')}>
                      <span className="block">{activityText(activity)}</span>
                      {selectedPlan ? (
                        <span className="block text-[11px] font-normal text-muted">
                          {t('Nav2 route #{version}', { version: selectedPlan.planVersion })}
                          {selectedPlan.reason === 'replan' ? ` · ${t('recalculated on the way')}` : selectedPlan.reason === 'initial' ? ` · ${t('first plan of the leg')}` : ''}
                        </span>
                      ) : null}
                    </Fact>
                    <Fact icon="play" label={t('Camera')}>{t(CAMERA_TEXT[selectedCamState] ?? selectedCamState)}</Fact>
                    <Fact icon="clock" label={t('Clock sync')}>
                      {selectedRun.timeSyncErrorBoundMs == null
                        ? t('Unknown')
                        : selectedRun.timeSyncErrorBoundMs > 1e6
                          ? t('Not synchronized')
                          : `±${Math.round(selectedRun.timeSyncErrorBoundMs)} ms`}
                    </Fact>
                  </dl>
                ) : null}
              </section>
            </div>

            {/* Player controls + timeline */}
            <section className="rounded-lg border border-outline-soft bg-container p-3 sm:p-4" aria-label={t('Player')}>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <ControlButton icon="undo" label={t('Back 5 s')} shortcut="←" onClick={() => seek(cursorMs - SKIP_MS)} />
                <button
                  type="button"
                  onClick={() => {
                    if (atEnd) seek(fromMs)
                    setPlaying((p) => !p)
                  }}
                  className="inline-flex size-10 items-center justify-center rounded-full bg-primary text-white shadow-sm transition-colors hover:bg-primary-hover"
                  aria-label={playing ? t('Pause') : t('Play')}
                  title={`${playing ? t('Pause') : t('Play')} (Space)`}
                >
                  <Icon name={playing ? 'pause' : 'play'} size={18} />
                </button>
                <ControlButton icon="redo" label={t('Forward 5 s')} shortcut="→" onClick={() => seek(cursorMs + SKIP_MS)} />
                <div className="mx-1 h-6 w-px bg-outline-variant" />
                <ControlButton icon="chevronLeft" label={t('Previous incident')} shortcut="[" onClick={() => jump(-1)} disabled={eventJump(jumpable, cursorMs, -1) == null} />
                <ControlButton icon="chevronRight" label={t('Next incident')} shortcut="]" onClick={() => jump(1)} disabled={eventJump(jumpable, cursorMs, 1) == null} />
                <div className="ml-1 flex items-baseline gap-2">
                  <span className="font-mono text-sm font-semibold tabular-nums">{formatElapsed(cursorMs - fromMs)}</span>
                  <span className="font-mono text-xs text-muted tabular-nums">/ {formatElapsed(duration)}</span>
                  <span className="hidden font-mono text-xs text-ink-2 tabular-nums sm:inline">
                    {new Date(cursorMs).toLocaleTimeString(undefined, { hour12: false })}.{String(Math.floor(cursorMs % 1000)).padStart(3, '0')}
                  </span>
                </div>
                <div className="ml-auto flex items-center rounded-full bg-surface p-0.5" role="radiogroup" aria-label={t('Speed')}>
                  {RATES.map((r) => (
                    <button
                      key={r}
                      type="button"
                      role="radio"
                      aria-checked={rate === r}
                      onClick={() => setRate(r)}
                      className={cx(
                        'h-7 min-w-10 rounded-full px-2 font-mono text-xs transition-colors',
                        rate === r ? 'bg-primary text-white' : 'text-ink-2 hover:text-ink',
                      )}
                    >
                      {r}×
                    </button>
                  ))}
                </div>
              </div>
              <JourneyTimeline
                fromMs={fromMs}
                toMs={toMs}
                cursorMs={cursorMs}
                runs={runs}
                colors={COLORS}
                spansByRecording={spansByRecording}
                events={events}
                annotations={notes}
                steps={steps}
                activeStepId={currentStep?.stepId ?? null}
                holesByRun={holesByRun}
                selectedRunId={selectedRunId}
                onSelectRun={setMainRun}
                onSeek={seek}
              />
              <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
                <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm bg-ink-2/70" />{t('Video')}</span>
                <span className="flex items-center gap-1.5"><span className="h-1 w-4 rounded-full bg-ink-2/30" />{t('Trip')}</span>
                <span className="flex items-center gap-1.5"><span className="size-2 rotate-45" style={{ background: SEVERITY_COLOR.WARNING }} />{t('Incident')}</span>
                <span className="flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: NOTE_COLOR }} />{t('Note')}</span>
                {steps.length > 0 ? (
                  <>
                    <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-[2px]" style={{ background: COLORS[selectedIndex % COLORS.length] }} />{t('Driving step')}</span>
                    <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-[2px]" style={{ background: STEP_TYPE_COLOR.HUMAN_INTERACTION }} />{t('Waiting for staff')}</span>
                    <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-[2px]" style={{ background: STEP_OTHER_COLOR }} />{t('Other step')}</span>
                  </>
                ) : null}
                <span className="ml-auto">{t('Local time; recorded in UTC')} · {t('Space: play / pause · ← →: 5 s · [ ]: incidents · , .: steps')}</span>
              </p>
            </section>

            {/* Events / notes / details */}
            <section className="rounded-lg border border-outline-soft bg-container">
              <div className="flex flex-wrap items-center gap-1 border-b border-outline-variant px-3 pt-2" role="tablist">
                {(
                  [
                    ['events', t('Events'), incidentCount],
                    ['notes', t('Notes'), notes.length],
                    ['details', t('Trip details'), null],
                  ] as [Tab, string, number | null][]
                ).map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    onClick={() => setTab(key)}
                    className={cx(
                      '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors',
                      tab === key ? 'border-primary font-semibold text-ink' : 'border-transparent text-ink-2 hover:text-ink',
                    )}
                  >
                    {label}
                    {count ? <span className="rounded-full bg-container-high px-1.5 text-[11px] tabular-nums">{count}</span> : null}
                  </button>
                ))}
                {tab === 'events' ? (
                  <div className="ml-auto flex flex-wrap items-center gap-2 pb-1.5">
                    <div className="flex items-center rounded-full bg-surface p-0.5" role="radiogroup" aria-label={t('Show')}>
                      {(
                        [
                          ['errors', t('Errors'), failureCount],
                          ['incidents', t('Warnings & errors'), incidentCount],
                          ['all', t('Everything'), null],
                        ] as [EventLevel, string, number | null][]
                      ).map(([key, label, count]) => (
                        <button
                          key={key}
                          type="button"
                          role="radio"
                          aria-checked={eventLevel === key}
                          onClick={() => setEventLevel(key)}
                          className={cx(
                            'h-7 rounded-full px-3 text-xs transition-colors',
                            eventLevel === key ? 'bg-primary text-white' : 'text-ink-2 hover:text-ink',
                          )}
                        >
                          {label}
                          {count != null ? <span className="ml-1 tabular-nums opacity-80">{count}</span> : null}
                        </button>
                      ))}
                    </div>
                    {runs.length > 1 ? (
                      <select
                        className={cx(controlClass(), 'h-8 w-auto py-0 text-xs')}
                        aria-label={t('Robot / Job')}
                        value={eventRun ?? ''}
                        onChange={(e) => setEventRun(e.target.value || null)}
                      >
                        <option value="">{t('All robots')}</option>
                        {runs.map((run) => (
                          <option key={run.id} value={run.id}>
                            {`${run.robotCode} · ${run.sourceJobNo ?? '—'}${run.startReason === 'REASSIGN' ? ` (${t('took over')})` : ''}`}
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className="p-3 sm:p-4">
                {tab === 'events' ? (
                  <EventList
                    rows={visibleRows}
                    runs={runs}
                    activeId={activeEvent}
                    clipEventId={clip?.eventId ?? null}
                    onSeek={seekEvent}
                    onClip={playClip}
                    empty={eventLevel === 'all' ? t('Nothing recorded.') : eventLevel === 'errors' ? t('No errors on this journey.') : t('No warnings or errors on this journey.')}
                  />
                ) : null}

                {tab === 'notes' ? (
                  <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                    <ol className="flex max-h-[320px] flex-col gap-2 overflow-auto text-sm">
                      {notes.length === 0 ? <li className="text-ink-2">{t('No notes yet. Pause at a moment and write what you see.')}</li> : null}
                      {notes.map((n) => (
                        <li key={n.id}>
                          <button type="button" className="w-full rounded-sm px-2 py-1.5 text-left hover:bg-surface" onClick={() => seek(Date.parse(n.atUtc))}>
                            <div className="flex items-center gap-2 text-xs text-ink-2">
                              <span className="font-mono">{new Date(n.atUtc).toLocaleTimeString(undefined, { hour12: false })}</span>
                              <StatusBadge tone="purple">{t(humanize(n.category))}</StatusBadge>
                              <span>{n.authorName ?? ''}</span>
                            </div>
                            <p className="mt-0.5">{n.note}</p>
                          </button>
                        </li>
                      ))}
                    </ol>
                    {canAnnotate ? (
                      <form
                        className="flex flex-col gap-2"
                        onSubmit={(event) => {
                          event.preventDefault()
                          if (noteText.trim()) addNote.mutate({ category: noteCategory, note: noteText.trim() }, { onSuccess: () => setNoteText('') })
                        }}
                      >
                        <span className="text-xs text-ink-2">
                          {t('Note at {time}', { time: new Date(cursorMs).toLocaleTimeString(undefined, { hour12: false }) })}
                        </span>
                        <select className={controlClass()} aria-label={t('Kind')} value={noteCategory} onChange={(e) => setNoteCategory(e.target.value)}>
                          <option value="NOTE">{t('Note')}</option>
                          <option value="OBSERVATION">{t('Observation')}</option>
                          <option value="ROOT_CAUSE">{t('Root cause')}</option>
                          <option value="ACTION">{t('Action')}</option>
                        </select>
                        <textarea
                          className={controlClass('area')}
                          rows={3}
                          maxLength={4000}
                          placeholder={t('What happened at this moment?')}
                          value={noteText}
                          onChange={(e) => setNoteText(e.target.value)}
                        />
                        {addNote.isError ? <p role="alert" className="text-xs text-red-ink">{addNote.error.message}</p> : null}
                        <Button type="submit" size="sm" variant="primary" disabled={addNote.isPending || !noteText.trim()}>
                          {t('Add note at the cursor')}
                        </Button>
                      </form>
                    ) : null}
                  </div>
                ) : null}

                {tab === 'details' ? (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {runs.map((run, i) => (
                      <dl key={run.id} className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-sm bg-surface p-3 text-sm">
                        <dt className="col-span-2 mb-1 flex items-center gap-2 font-semibold">
                          <span className="size-2.5 rounded-full" style={{ background: COLORS[i % COLORS.length] }} />
                          <span className="font-mono">{run.robotCode}</span>
                        </dt>
                        <dt className="text-ink-2">{t('Trip')}</dt>
                        <dd>
                          {run.sourceJobNo ?? '—'}
                          {run.startReason === 'REASSIGN' ? <span className="ml-1.5 text-xs text-amber-ink">{t('took over')}</span> : null}
                        </dd>
                        <dt className="text-ink-2">{t('Trip status')}</dt>
                        <dd>{run.sourceRunStatus ? humanize(run.sourceRunStatus) : '—'}</dd>
                        <dt className="text-ink-2">{t('Containers')}</dt>
                        <dd>{run.assignedContainerIds.length}</dd>
                        <dt className="text-ink-2">{t('Evidence')}</dt>
                        <dd>{t(EVIDENCE_LABEL[run.evidenceStatus] ?? humanize(run.evidenceStatus))}</dd>
                        <dt className="text-ink-2">{t('Map')}</dt>
                        <dd>{run.mapVersion ?? '—'}</dd>
                        <dt className="text-ink-2">{t('Started')}</dt>
                        <dd>{run.startedAtUtc ? formatDateTimeFull(run.startedAtUtc) : '—'}</dd>
                        <dt className="text-ink-2">{t('Camera')}</dt>
                        <dd>
                          {run.recordings.length === 0
                            ? t('No camera recording')
                            : run.recordings.map((r) => `${r.cameraModel}${r.nominalFovDegrees ? ` · ${r.nominalFovDegrees}°` : ''}`).join(', ')}
                        </dd>
                      </dl>
                    ))}
                  </div>
                ) : null}
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  )
}

function Fact({ icon, label, mono, children }: { icon: IconName; label: string; mono?: boolean; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-sm bg-container px-3 py-2">
      <Icon name={icon} size={14} className="mt-0.5 shrink-0 text-ink-2" />
      <div className="min-w-0">
        <dt className="text-muted">{label}</dt>
        <dd className={cx('truncate text-ink', mono && 'font-mono')}>{children}</dd>
      </div>
    </div>
  )
}

function ControlButton({ icon, label, shortcut, onClick, disabled }: { icon: IconName; label: string; shortcut: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={`${label} (${shortcut})`}
      className="inline-flex size-9 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-container-high hover:text-ink disabled:pointer-events-none disabled:opacity-35"
    >
      <Icon name={icon} size={16} />
    </button>
  )
}

/** Evidence may still arrive: the request is open, or its last pieces are being uploaded and processed. */
function stillArriving(manifest: { evidenceStatus: string } | undefined): boolean {
  return manifest?.evidenceStatus === 'OPEN' || manifest?.evidenceStatus === 'FINALIZING'
}

/** While the request is open: how far each robot's video has come, and a way to watch the newest piece now. */
function LiveNotice({
  rows,
  onWatch,
}: {
  rows: { id: string; robot: string; job: string | null; running: boolean; newestMs: number | null; pending: boolean }[]
  onWatch: (runId: string, newestMs: number) => void
}) {
  const shown = rows.filter((r) => r.running || r.pending)
  if (shown.length === 0) return null
  return (
    <div role="status" data-testid="live-notice" className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg bg-blue-soft px-4 py-2.5 text-sm">
      <span className="font-semibold text-blue-ink">{t('This request is still recording. You can watch what has arrived.')}</span>
      {shown.map((r) => (
        <span key={r.id} className="inline-flex items-center gap-2">
          <span className="font-mono font-semibold">{r.robot}</span>
          {r.job ? <span className="text-xs text-ink-2">{r.job}</span> : null}
          {r.newestMs != null ? (
            <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => onWatch(r.id, r.newestMs!)}>
              {t('video up to {time}', { time: clockOf(r.newestMs) })}
            </button>
          ) : (
            <span className="text-ink-2">{t('first video in about a minute')}</span>
          )}
        </span>
      ))}
    </div>
  )
}

const clockOf = (time: number) =>
  new Date(time).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** Why there is no picture, in plain words (reasons from the Recorder's spans, plus the page's own). */
const HOLE_REASON: Record<string, string> = {
  NOT_YET_RECORDED: 'The camera had not started recording yet.',
  NO_VIDEO: 'No video was received for this part.',
  PROCESSING: 'This part of the video is still being processed.',
  RECORDING: 'The robot is still recording: video arrives in one-minute pieces and appears here by itself.',
  UPLOAD_PENDING: 'The robot recorded this part and is sending it. It appears here by itself; nothing is lost if the network is slow or down.',
  FRAME_GAP: 'The robot was too busy to keep recording, frames were skipped.',
  CAMERA_LOST: 'The camera stopped sending pictures.',
  REBOOT: 'The robot restarted.',
  CLOCK_UNCERTAIN: "The robot's clock could not be trusted here.",
  INPUT_LIMIT: 'This part was longer than one processing job allows.',
  RECORDING_STOPPED: 'The robot stopped recording here and started again later.',
  AFTER_RECORDING: 'The recording ended before the trip was closed.',
  NO_RECORDING: 'The robot sent no video for this trip: its camera or recording agent was not running or could not reach the Recorder.',
}

const ACTIVITY_TEXT: Record<Activity['kind'], string> = {
  TO_PICKUP: 'Going to pick up',
  TO_DROPOFF: 'Going to deliver',
  MOVING: 'Driving',
  AT_PICKUP: 'Waiting for staff to load',
  AT_DROPOFF: 'Waiting for staff to unload',
  AT_STOP: 'Waiting for staff',
  IDLE: 'Not on a trip step',
}

/** "Going to deliver: Shelf B-2 → Shelf C-1" / "Waiting for staff to load at Shelf B-2". */
function activityText(a: Activity): string {
  const what = t(ACTIVITY_TEXT[a.kind])
  if (a.kind === 'IDLE') return what
  if (a.from && a.to) return `${what}: ${a.from} → ${a.to}`
  if (a.to) return a.kind.startsWith('AT_') ? `${what} · ${t('at {place}', { place: a.to })}` : `${what} → ${a.to}`
  return what
}

/**
 * Why the evidence is not complete, per robot, above the player: a run without any video or path, and the stretches
 * of a run without picture (click to go there). Nothing when every run is fully recorded.
 */
function EvidenceNotice({
  status,
  runs,
  holesByRun,
  onSeek,
}: {
  status: string
  runs: ReplayRun[]
  holesByRun: Record<string, VideoHole[]>
  onSeek: (t: number) => void
}) {
  const lines = runs.flatMap((run) => {
    // Video still on its way or being processed is not missing evidence: the camera says so, the notice does not.
    const holes = (holesByRun[run.id] ?? []).filter((h) => h.toMs - h.fromMs >= 1000 && !PENDING_HOLE_REASONS.has(h.reason))
    if (holes.some((h) => h.reason === 'NO_RECORDING')) {
      return [{
        key: run.id,
        robot: run.robotCode,
        text: run.trajectoryAvailable
          ? t('No video for this trip; the path on the map is there.')
          : t('Neither video nor path reached the Recorder: the camera / recording agent of this robot was not running or not connected during the trip.'),
        holes: [] as VideoHole[],
      }]
    }
    if (holes.length === 0) return []
    const total = holes.reduce((sum, h) => sum + (h.toMs - h.fromMs), 0)
    return [{
      key: run.id,
      robot: run.robotCode,
      text: t('{count} stretches without video, {seconds} s in all (amber on the timeline).', { count: holes.length, seconds: Math.round(total / 1000) }),
      holes,
    }]
  })
  if (lines.length === 0 && (status === 'FINALIZED' || status === 'OPEN' || status === 'FINALIZING')) return null
  const partial = status === 'PARTIAL'
  return (
    <div
      role="note"
      data-testid="evidence-notice"
      className="flex gap-3 rounded-lg border px-4 py-3 text-sm"
      style={{ borderColor: 'rgb(245 158 11 / 0.45)', background: 'rgb(245 158 11 / 0.08)' }}
    >
      <span style={{ color: '#d97706' }}><Icon name="alert" size={18} /></span>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-semibold">
          {partial ? t('Evidence is incomplete (PARTIAL): the trip happened, but part of its record is missing.') : t('Some moments of this journey have no video.')}
        </span>
        {lines.map((line) => (
          <span key={line.key} className="text-ink-2">
            <span className="font-mono font-semibold text-ink">{line.robot}</span> — {line.text}
            {line.holes.slice(0, 4).map((h) => (
              <button
                key={h.fromMs}
                type="button"
                onClick={() => onSeek(h.fromMs)}
                className="ml-2 rounded-sm px-1.5 py-0.5 font-mono text-xs underline-offset-2 hover:underline"
                style={{ background: 'rgb(245 158 11 / 0.15)' }}
                title={t(HOLE_REASON[h.reason] ?? 'No video was received for this part.')}
              >
                {clockOf(h.fromMs)} · {formatElapsed(Math.round((h.toMs - h.fromMs) / 1000) * 1000)}
              </button>
            ))}
          </span>
        ))}
      </div>
    </div>
  )
}

type StepTone = 'blue' | 'amber' | 'green' | 'red' | 'grey'

const STEP_STATUS: Record<string, { label: string; tone: StepTone }> = {
  EXECUTING: { label: 'Running', tone: 'blue' },
  READY: { label: 'Running', tone: 'blue' },
  WAITING: { label: 'Waiting', tone: 'amber' },
  PAUSED: { label: 'Paused', tone: 'amber' },
  COMPLETED: { label: 'Done', tone: 'green' },
  FAILED: { label: 'Failed', tone: 'red' },
  CANCELLED: { label: 'Cancelled', tone: 'grey' },
  SKIPPED: { label: 'Skipped', tone: 'grey' },
}

const STEP_TYPE_ICON: Record<string, IconName> = { MOVE: 'route', HUMAN_INTERACTION: 'user', NOTIFY: 'bell' }

/**
 * "Where is the trip at this second": the step under the cursor, its target, how long it has run and a dot per step.
 * Follows the cursor on every frame, so dragging the timeline or playing the video moves it with the picture.
 */
function CurrentStepBar({
  steps,
  current,
  cursorMs,
  color,
  onSeek,
  onJump,
}: {
  steps: StepSpan[]
  current: StepSpan | null
  cursorMs: number
  color: string
  onSeek: (t: number) => void
  onJump: (direction: 1 | -1) => void
}) {
  if (steps.length === 0) {
    return <p className="rounded-lg border border-dashed border-outline-variant px-3 py-2 text-xs text-ink-2">{t('This journal has no step data.')}</p>
  }
  const index = current ? steps.indexOf(current) : -1
  const before = !current && cursorMs < steps[0]!.startMs
  // The status the step had at the cursor: a step that later completed is still running before its end.
  const status = current ? (current.endMs != null && cursorMs < current.endMs && current.status === 'COMPLETED' ? 'EXECUTING' : current.status) : null
  const shown = status ? (STEP_STATUS[status] ?? { label: status, tone: 'grey' as const }) : null
  const position =
    current?.position != null && current.count != null ? `${current.position}/${current.count}` : index >= 0 ? `${index + 1}/${steps.length}` : null
  const target = current?.targetCode
    ? current.targetName && current.targetName !== current.targetCode
      ? `${current.targetName} (${current.targetCode})`
      : current.targetCode
    : null
  return (
    <div
      className="flex items-center gap-3 rounded-lg border border-outline-soft bg-container px-3 py-2"
      data-testid="current-step"
      data-step-id={current?.stepId ?? ''}
    >
      <span
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-full text-white"
        style={{ background: current ? stepColor(current.type, color) : STEP_OTHER_COLOR }}
      >
        <Icon name={(current?.type && STEP_TYPE_ICON[current.type]) || 'list'} size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-[11px] font-medium tracking-wide text-muted uppercase">{t('Step now')}</span>
          {position ? <span className="font-mono text-xs text-ink-2">{position}</span> : null}
          {shown ? <StatusBadge tone={shown.tone}>{t(shown.label)}</StatusBadge> : null}
        </div>
        <p className="truncate text-sm font-semibold" data-testid="current-step-name">
          {current ? current.name : before ? t('Before the first step') : t('Between steps')}
          {target ? <span className="font-normal text-ink-2"> · {target}</span> : null}
        </p>
        {/* One dot per step; the current one is wide. Click to go to that step. */}
        <div className="mt-1 flex flex-wrap items-center gap-1" aria-label={t('Steps')}>
          {steps.map((s, i) => (
            <button
              key={s.stepId}
              type="button"
              onClick={() => onSeek(s.startMs)}
              title={`${i + 1}. ${s.name}${s.targetCode ? ` · ${s.targetCode}` : ''}`}
              aria-label={`${i + 1}. ${s.name}`}
              className={cx('h-1.5 rounded-full transition-all', s === current ? 'w-5' : 'w-1.5 opacity-50 hover:opacity-90')}
              style={{ background: s.startMs <= cursorMs ? stepColor(s.type, color) : 'var(--color-outline-variant)' }}
            />
          ))}
        </div>
      </div>
      {current ? (
        <span className="hidden shrink-0 text-right font-mono text-xs text-ink-2 tabular-nums sm:block">
          {formatElapsed(cursorMs - current.startMs)}
          {current.endMs != null ? <span className="text-muted"> / {formatElapsed(current.endMs - current.startMs)}</span> : null}
        </span>
      ) : null}
      <div className="flex shrink-0 items-center">
        <ControlButton icon="chevronLeft" label={t('Previous step')} shortcut="," onClick={() => onJump(-1)} />
        <ControlButton
          icon="chevronRight"
          label={t('Next step')}
          shortcut="."
          onClick={() => onJump(1)}
          disabled={!steps.some((s) => s.startMs > cursorMs + 250)}
        />
      </div>
    </div>
  )
}

const EventList = memo(function EventList({
  rows,
  runs,
  activeId,
  clipEventId,
  onSeek,
  onClip,
  empty,
}: {
  rows: FoldedEvent<EvidenceEvent>[]
  runs: ReplayRun[]
  activeId: string | null
  clipEventId: string | null
  onSeek: (e: EvidenceEvent) => void
  onClip: (e: EvidenceEvent) => void
  empty: string
}) {
  const list = useRef<HTMLOListElement>(null)
  // Keep the event under the cursor in view while playing: only this list scrolls. scrollIntoView also scrolled the
  // page itself, so the page slid down on its own during playback.
  useEffect(() => {
    const box = list.current
    const item = activeId && box ? box.querySelector<HTMLElement>(`[data-event="${activeId}"]`) : null
    if (!box || !item) return
    const frame = box.getBoundingClientRect()
    const row = item.getBoundingClientRect()
    if (row.top < frame.top) box.scrollTop += row.top - frame.top
    else if (row.bottom > frame.bottom) box.scrollTop += row.bottom - frame.bottom
  }, [activeId])
  const runOf = (runId: string | null) => runs.find((r) => r.id === runId) ?? null

  if (rows.length === 0) return <p className="text-sm text-ink-2">{empty}</p>
  return (
    <ol ref={list} className="flex max-h-[360px] flex-col gap-0.5 overflow-auto text-sm">
      {rows.map(({ event: e, count, lastAtMs }) => {
        const run = runOf(e.runId)
        const failure = isFailure(e)
        return (
          <li
            key={e.id}
            data-event={e.id}
            className={cx(
              'group flex items-start gap-1 rounded-sm transition-colors hover:bg-surface',
              e.id === activeId && 'bg-primary/10 ring-1 ring-primary/30',
              e.id === clipEventId && 'ring-1 ring-amber',
            )}
          >
            <button
              type="button"
              onClick={() => onSeek(e)}
              className="grid min-w-0 flex-1 grid-cols-[72px_88px_minmax(0,1fr)] items-start gap-3 px-2 py-1.5 text-left sm:grid-cols-[72px_88px_128px_minmax(0,1fr)]"
            >
              <span className="font-mono text-xs text-ink-2 tabular-nums">{new Date(e.occurredAtUtc).toLocaleTimeString(undefined, { hour12: false })}</span>
              <span>
                <StatusBadge tone={failure && e.severity === 'WARNING' ? 'red' : SEVERITY_TONE[e.severity] ?? 'grey'}>
                  {failure && e.severity === 'WARNING' ? t('Fault') : t(SEVERITY_LABEL[e.severity] ?? e.severity)}
                </StatusBadge>
              </span>
              <span className="hidden min-w-0 truncate font-mono text-xs text-ink-2 sm:inline" title={run ? `${run.robotCode} · ${run.sourceJobNo ?? ''}` : undefined}>
                {run ? (
                  <>
                    {run.robotCode}
                    {run.sourceJobNo ? <span className="text-muted"> · {run.sourceJobNo}</span> : null}
                  </>
                ) : (
                  humanize(e.sourceSystem)
                )}
              </span>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5">
                  <span className="truncate">{e.message ?? humanize(e.eventType)}</span>
                  {count > 1 ? (
                    <span
                      className="shrink-0 rounded-full bg-container-high px-1.5 text-[11px] tabular-nums text-ink-2"
                      title={t('Reported {count} times until {time}', { count, time: new Date(lastAtMs).toLocaleTimeString(undefined, { hour12: false }) })}
                    >
                      ×{count}
                    </span>
                  ) : null}
                </span>
                <span className="block truncate text-xs text-muted">{e.eventType}</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => onClip(e)}
              className="mt-1 mr-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs text-ink-2 opacity-70 transition hover:bg-container-high hover:text-ink group-hover:opacity-100"
              title={t('Play 10 s before to 10 s after this event on its robot camera')}
            >
              <Icon name="play" size={12} />
              ±10 s
            </button>
          </li>
        )
      })}
    </ol>
  )
})

/** The incident clip being watched: where it is, a progress bar, replay and close. */
function ClipBar({
  clip,
  cursorMs,
  playing,
  onReplay,
  onClose,
}: {
  clip: { atMs: number; startMs: number; endMs: number; label: string }
  cursorMs: number
  playing: boolean
  onReplay: () => void
  onClose: () => void
}) {
  const span = Math.max(1, clip.endMs - clip.startMs)
  const progress = Math.min(1, Math.max(0, (cursorMs - clip.startMs) / span))
  const marker = (clip.atMs - clip.startMs) / span
  const offset = Math.round((cursorMs - clip.atMs) / 1000)
  const done = !playing && cursorMs >= clip.endMs - 50
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-amber/60 bg-amber-soft px-3 py-2 text-xs text-amber-ink" role="status">
      <div className="flex items-center gap-2">
        <Icon name="alert" size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold">{t('Incident clip')}</span>
          {` · ${clockOf(clip.atMs)} · ${clip.label}`}
        </span>
        <span className="shrink-0 font-mono tabular-nums">{offset === 0 ? '0 s' : `${offset > 0 ? '+' : ''}${offset} s`}</span>
        <button type="button" onClick={onReplay} className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 hover:bg-amber/20">
          <Icon name={done ? 'refresh' : 'undo'} size={12} />
          {t('Replay')}
        </button>
        <button type="button" onClick={onClose} className="inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-amber/20" aria-label={t('Close')}>
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="relative h-1.5 overflow-hidden rounded-full bg-amber/20">
        <div className="absolute inset-y-0 left-0 rounded-full bg-amber" style={{ width: `${progress * 100}%` }} />
        <div className="absolute inset-y-[-2px] w-0.5 bg-red-600" style={{ left: `${marker * 100}%` }} title={t('Moment of the event')} />
      </div>
    </div>
  )
}
