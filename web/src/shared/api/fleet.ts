import { apiFetch, apiResponse, getAccessToken, getApiUrl } from './client'
import type { AccountRole, Robot, RobotStateEventSource, RobotStatus } from './contracts'

export interface ListRobotsParams {
  warehouseId?: string
  status?: RobotStatus
  isEnabled?: boolean
  search?: string
  skip?: number
  take?: number
}

export interface ListRobotsResponse {
  items: Robot[]
  total: number
}

export interface RegisterRobotRequest {
  warehouseId: string
  currentMapVersionId: string
  code: string
  name: string
}

export function listRobots(params: ListRobotsParams = {}) {
  const query = new URLSearchParams()
  if (params.warehouseId) query.set('warehouseId', params.warehouseId)
  if (params.status) query.set('status', params.status)
  if (params.isEnabled !== undefined) query.set('isEnabled', String(params.isEnabled))
  if (params.search) query.set('search', params.search)
  if (params.skip !== undefined) query.set('skip', String(params.skip))
  if (params.take !== undefined) query.set('take', String(params.take))
  const qs = query.toString()
  return apiFetch<ListRobotsResponse>(`/api/fleet/robots${qs ? `?${qs}` : ''}`)
}

export function getRobot(id: string) {
  return apiFetch<Robot>(`/api/fleet/robots/${id}`)
}

export function registerRobot(body: RegisterRobotRequest) {
  return apiFetch<Robot>('/api/fleet/robots', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function enableRobot(id: string) {
  return apiFetch<Robot>(`/api/fleet/robots/${id}/enable`, { method: 'POST' })
}

export function disableRobot(id: string) {
  return apiFetch<Robot>(`/api/fleet/robots/${id}/disable`, { method: 'POST' })
}

export interface RobotCommandIssued {
  commandId: string
  robotId: string
  robotCode: string
  status: string
}

/** Nav2 goal to any pose on the robot's map (metres, yaw in radians). Nav2 plans the path. */
export function navigateRobot(id: string, pose: { x: number; y: number; yaw: number }) {
  return apiFetch<RobotCommandIssued>(`/api/fleet/robots/${id}/commands/navigate`, {
    method: 'POST',
    body: JSON.stringify({ ...pose, frameId: 'map' }),
  })
}

/** Cancels the robot's in-flight navigate command (or `targetCommandId`). */
export function cancelRobotCommand(id: string, targetCommandId?: string) {
  return apiFetch<RobotCommandIssued>(`/api/fleet/robots/${id}/commands/cancel`, {
    method: 'POST',
    body: JSON.stringify({ targetCommandId: targetCommandId ?? null }),
  })
}

/**
 * Manual drive setpoint: linear m/s (+ forward), angular rad/s (+ left). `{0, 0}` stops.
 * Repeat while a direction is held; the robot stops by itself ~0.5 s after the last one.
 */
export function teleopRobot(id: string, linear: number, angular: number, assist = true) {
  return apiFetch<{ robotId: string; robotCode: string; linear: number; angular: number }>(
    `/api/fleet/robots/${id}/teleop`,
    { method: 'POST', body: JSON.stringify({ linear, angular, assist }) },
  )
}

/**
 * MJPEG camera stream of the robot, relayed by the backend, for an `<img src>`.
 * An `<img>` cannot send the Authorization header, so the access token goes in the query (as for SignalR).
 * `nonce` forces a fresh connection on retry.
 */
export function robotCameraStreamUrl(id: string, nonce?: number) {
  const query = new URLSearchParams()
  const token = getAccessToken()
  if (token) query.set('access_token', token)
  if (nonce !== undefined) query.set('n', String(nonce))
  return `${getApiUrl()}/api/fleet/robots/${id}/camera/stream?${query}`
}

/** Cloud Live Camera lease (production): the robot sends frames out only while a viewer holds a lease. */
export interface LiveCameraLease {
  robotCode: string
  leaseUntilUtc: string
  latestFrameAtUtc: string | null
  pollMilliseconds: number
}

/** Takes or renews the viewer lease. 404 `live_relay_off`: the backend uses the LAN MJPEG stream instead. */
export function leaseRobotLiveCamera(id: string) {
  return apiFetch<LiveCameraLease>(`/api/fleet/robots/${id}/camera/live-lease`, { method: 'POST' })
}

export interface LiveCameraFrame {
  blob: Blob
  capturedAt: string | null
  sequence: string | null
}

/** The latest fresh frame (Authorization header, never a token in the URL); null when there is none right now. */
export async function fetchRobotLiveFrame(id: string): Promise<LiveCameraFrame | null> {
  const response = await apiResponse(`/api/fleet/robots/${id}/camera/live-frame`, { cache: 'no-store' })
  if (response.status === 204) return null
  return {
    blob: await response.blob(),
    capturedAt: response.headers.get('X-Frame-Captured-At'),
    sequence: response.headers.get('X-Frame-Sequence'),
  }
}

/** Authoritative SegmentedTrafficCoordinator snapshot (Admin). */
export interface TrafficRobotView {
  robotId: string
  phase: string
  x?: number | null
  y?: number | null
  localizationOk: boolean
  occupiedResourceIds: string[]
  authority?: {
    authorityId: string
    edgeIds: number[]
    graphHash: string
    seq: number
    epoch: number
    planRevision?: number
    semanticMapFingerprint?: string | null
    resourceIds?: string[]
  } | null
  planRevision?: number
  proposedPath?: { x: number; y: number; yaw: number }[]
  /** Leading points of proposedPath inside the traffic grant (0 = still waiting for traffic). */
  grantedPathPoints?: number
  waitingReason: string
  quarantineReason?: string | null
  jobStepId?: string | null
}

export interface TrafficResourceView {
  resourceId: string
  kind: string
  capacity: number
  holders: string[]
  waiters: string[]
  queueLength: number
}

export interface TrafficSnapshot {
  epoch: number
  stateVersion: number
  phase: string
  robots: TrafficRobotView[]
  resources: TrafficResourceView[]
  waits: { robotId: string; resourceId: string; reason: string; blockingOwner?: string | null }[]
  recentEvents: string[]
}

/** One static costmap mask of the semantic bundle (base64 grey values, first row = top). */
export interface SemanticMaskLayer {
  id: string
  label: string
  mode: string
  resolution: number
  originX: number
  originY: number
  width: number
  height: number
  data: string
}

export interface SemanticLayers {
  mapCode?: string | null
  mapVersionId?: string | null
  fingerprint?: string | null
  cellSizeMeters: number
  layers: SemanticMaskLayer[]
  /** The traffic zones of the bundle (Zones model): what a robot holds, drawn instead of its 10 cm cells. */
  trafficZones?: { code: string; kind: string; ring: [number, number][] }[]
}

/** Keep-out / speed masks of the bundle traffic is bound to, and its cell size (admin costmap overlay). */
export function getSemanticLayers() {
  return apiFetch<SemanticLayers>('/api/fleet/traffic/semantic-layers')
}

/** The robot's latest live Nav2 costmap; null when it sends none (204) or it is older than 30 s. */
export async function getRobotLiveCostmap(robotId: string, kind: 'global' | 'local') {
  const res = await apiFetch<{ robotCode: string; kind: string; receivedAt: string; costmap: import('../map/costmap').LiveCostmapBody } | null>(
    `/api/fleet/robots/${robotId}/costmap?kind=${kind}`,
  )
  return res ?? null
}

/** The map's own Nav2 costmap (map.pgm + inflation, optionally + the planner keep-out): no robot, no traffic. */
export function getStaticCostmap(keepout: boolean) {
  return apiFetch<import('../map/costmap').LiveCostmapBody & { source: string; inscribedRadius: number; inflationRadius: number }>(
    `/api/fleet/traffic/static-costmap?keepout=${keepout}`,
  )
}

export function getTrafficSnapshot() {
  return apiFetch<TrafficSnapshot>('/api/fleet/traffic/snapshot')
}

/**
 * WEB-FLEET-06: frees every zone a robot holds, on the operator's word that they checked. The server refuses when the
 * robot can report its pose, still holds a Job or is navigating. Audited with the reason.
 */
export function releaseTrafficAfterClearance(robotId: string, body: { robotCode: string; clearanceConfirmed: boolean; reason: string }) {
  return apiFetch(`/api/fleet/traffic/robots/${robotId}/release-after-clearance`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/** FL-08: an idle, empty robot goes to the nearest free parking place. Returns the Job. */
export function returnRobotToPark(robotId: string) {
  return apiFetch<{ id: string }>(`/api/workflow-execution/robots/${robotId}/return-to-park`, { method: 'POST', body: JSON.stringify({}) })
}

/** FL-08: goes to a charger; a person connects it, there is no auto-dock. Returns the Job. */
export function sendRobotToCharger(robotId: string) {
  return apiFetch<{ id: string }>(`/api/workflow-execution/robots/${robotId}/go-to-charger`, { method: 'POST', body: JSON.stringify({}) })
}

export interface RobotCharging {
  robotId: string
  robotCode: string
  status: string
  batteryPercent?: number | null
  chargingSince?: string | null
  chargeFullAt?: string | null
  fullPercent: number
  /** The robot stands at a charger and this charging Job waits for someone to plug it in. */
  awaitingPlugJobNo?: string | null
}

export function getRobotCharging(robotId: string) {
  return apiFetch<RobotCharging>(`/api/workflow-execution/robots/${robotId}/charging`)
}

/** Manual charging: a person plugged the charger in (completes the robot's charging Job when it waits for it). */
export function confirmChargerPluggedIn(robotId: string) {
  return apiFetch<RobotCharging>(`/api/workflow-execution/robots/${robotId}/charging/plugged-in`, { method: 'POST', body: '{}' })
}

/** A person unplugged the charger; below the full level only with `force` (refused with charge_not_full otherwise). */
export function confirmChargerUnplugged(robotId: string, force = false) {
  return apiFetch<RobotCharging>(`/api/workflow-execution/robots/${robotId}/charging/unplugged`, {
    method: 'POST',
    body: JSON.stringify({ force }),
  })
}

/** Manual rescue: a robot taken out of automatic control to be driven out of a deadlock by hand. */
export interface ManualRescue {
  robotId: string
  active: boolean
  by?: string | null
  since?: string | null
  reason?: string | null
  jobNo?: string | null
}

export function getManualRescue(robotId: string) {
  return apiFetch<ManualRescue>(`/api/workflow-execution/robots/${robotId}/manual-rescue`)
}

/** Its Job's MOVE holds (nothing fails), the NAVIGATE is cancelled, the robot then accepts manual drive (Drive Assist on). */
export function startManualRescue(robotId: string, reason?: string) {
  return apiFetch<ManualRescue>(`/api/workflow-execution/robots/${robotId}/manual-rescue`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

/** Back under traffic control: the held MOVE plans again from where the robot stands. */
export function endManualRescue(robotId: string) {
  return apiFetch<ManualRescue>(`/api/workflow-execution/robots/${robotId}/manual-rescue`, { method: 'DELETE' })
}

/** FLT-02: what this robot can be asked now. An unsupported item must not be offered. */
export type RobotHistoryKind = 'STATE' | 'COMMAND' | 'TICKET'

/** One line of a robot's history: a change of state or a command, whichever happened (BOTH-02). */
export interface RobotHistoryItem {
  kind: RobotHistoryKind
  occurredAt: string
  /** STATE only. `fromStatus` is null for the first state recorded. */
  fromStatus: string | null
  toStatus: string | null
  /** STATE only: a code such as `status`, `online`, `offline`, `motion_held`, `motion_released`, comma-joined when several apply. */
  reason: string | null
  /** STATE only: where the change came from. Commands carry none. */
  source: RobotStateEventSource | null
  jobId: string | null
  /** COMMAND only. */
  commandId: string | null
  commandType: string | null
  commandStatus: string | null
  commandOutcome: string | null
  jobStepId: string | null
  /** STATE only: what was true of the robot then. Null on lines written before this was kept, and on commands. */
  details: RobotHistoryDetails | null
  /** The Job number of `jobId`, when known. */
  jobNo?: string | null
  /** COMMAND: where a MOVE went (endpoint code or "x …, y …"), the STOP mode, the system action. */
  target?: string | null
  /** COMMAND: the robot's refusal / error code. */
  errorCode?: string | null
  /** COMMAND: the operator's reason (STOP). */
  note?: string | null
  completedAt?: string | null
  /** TICKET rows. */
  ticketId?: string | null
  ticketNo?: string | null
  ticketType?: string | null
  ticketTitle?: string | null
  ticketResult?: string | null
  byName?: string | null
}

/** The battery and the error the robot reported when the state was recorded. A battery nobody measured is null, never 0. */
export interface RobotHistoryDetails {
  batteryPercent?: number | null
  errorCode?: string | null
}

export interface RobotHistoryQuery {
  kind?: RobotHistoryKind
  /** Only state changes have a source, so a source leaves commands out. */
  source?: RobotStateEventSource
  /** ISO times, both ends inclusive. */
  from?: string
  to?: string
  skip?: number
  take?: number
}

export interface RobotHistoryResponse {
  items: RobotHistoryItem[]
  /** Everything the filters match, not only this page. */
  total: number
  skip: number
  take: number
}

/** Needs robot.read, and for a Technician the robot must be in their scope. Newest first. */
export function getRobotHistory(robotId: string, params: RobotHistoryQuery = {}) {
  const query = new URLSearchParams()
  if (params.kind) query.set('kind', params.kind)
  if (params.source) query.set('source', params.source)
  if (params.from) query.set('from', params.from)
  if (params.to) query.set('to', params.to)
  if (params.skip !== undefined) query.set('skip', String(params.skip))
  if (params.take !== undefined) query.set('take', String(params.take))
  const qs = query.toString()
  return apiFetch<RobotHistoryResponse>(`/api/fleet/robots/${robotId}/state-history${qs ? `?${qs}` : ''}`)
}

/** One stored point of a robot's movement history (FE-09). Metres and radians, map frame. */
export interface RobotPosePoint {
  at: string
  x: number
  y: number
  yaw: number
  linearVelocity: number | null
  angularVelocity: number | null
  mapVersionCode: string | null
  jobId: string | null
  commandId: string | null
}

export interface RobotPoseHistory {
  robotId: string
  from: string | null
  to: string | null
  jobId: string | null
  /** Points the filters match; `points` holds at most `limit` of them. */
  total: number
  /** More matched than the limit: every n-th point is returned, first and last kept. */
  downsampled: boolean
  /** Measured over every matching point, not only the returned ones. */
  distanceMeters: number
  /** Older points have been deleted. */
  keptSince: string
  points: RobotPosePoint[]
}

export interface RobotPoseHistoryQuery {
  /** ISO times. Without a Job the server defaults to the last hour and allows at most 7 days. */
  from?: string
  to?: string
  /** The whole run of that Job. */
  jobId?: string
  limit?: number
}

/** FE-09 / FE-19: where a robot went, oldest point first. Needs robot.read, and for a Technician a robot in scope. */
export function getRobotPoseHistory(robotId: string, params: RobotPoseHistoryQuery = {}) {
  const query = new URLSearchParams()
  if (params.from) query.set('from', params.from)
  if (params.to) query.set('to', params.to)
  if (params.jobId) query.set('jobId', params.jobId)
  if (params.limit !== undefined) query.set('limit', String(params.limit))
  const qs = query.toString()
  return apiFetch<RobotPoseHistory>(`/api/fleet/robots/${robotId}/pose-history${qs ? `?${qs}` : ''}`)
}

export interface RobotCommandCatalogItem {
  code: 'STOP' | 'PAUSE' | 'RESUME' | 'MANUAL_DRIVE' | 'RESTART_STACK' | 'REBOOT' | 'SHUTDOWN' | 'LOCALIZE' | 'DOCK' | 'CHARGE'
  supported: boolean
  reason: string | null
  /** The roles that may send it. */
  roles: AccountRole[]
  ackTimeoutSeconds: number | null
  resultTimeoutSeconds: number | null
  acknowledgement: 'ACK_AND_RESULT' | 'STATE_FROM_TELEMETRY' | 'LEASE' | 'NONE'
}

export function getRobotCommandCatalog(robotId: string) {
  return apiFetch<{ items: RobotCommandCatalogItem[] }>(`/api/fleet/robots/${robotId}/commands/catalog`)
}

/** FL-03: what a robot may carry and its size. A field left null means not known. */
export function setRobotCapacity(
  robotId: string,
  body: { maxPayloadKg: number | null; maxContainers: number | null; lengthM: number | null; widthM: number | null },
) {
  return apiFetch(`/api/fleet/robots/${robotId}/capacity`, { method: 'PUT', body: JSON.stringify(body) })
}

/**
 * Operating limits: the battery level below which the robot takes no new Job, and its cruise speed (m/s). Null =
 * the fleet default battery / the robot's own tuned speed; the robot never drives faster than its tuned speed.
 */
export function setRobotOperatingLimits(robotId: string, body: { minDispatchBatteryPercent: number | null; maxSpeedMps: number | null }) {
  return apiFetch(`/api/fleet/robots/${robotId}/operating-limits`, { method: 'PUT', body: JSON.stringify(body) })
}

/** RB-03: REQUESTED → ACCEPTED → STOPPED_VERIFIED, or REJECTED / UNKNOWN. Never "stopped" without the robot saying so. */
export type StopStateName = 'NONE' | 'REQUESTED' | 'ACCEPTED' | 'STOPPED_VERIFIED' | 'REJECTED' | 'UNKNOWN'

export interface StopState {
  robotId: string
  state: StopStateName
  motionHeld: boolean
  commandId: string | null
  mode: 'STOP' | 'PAUSE' | null
  commandStatus: string | null
  outcome: string | null
  errorCode: string | null
  issuedAt: string | null
  completedAt: string | null
}

export function stopRobot(id: string, reason?: string, mode: 'STOP' | 'PAUSE' = 'STOP') {
  return apiFetch<StopState>(`/api/fleet/robots/${id}/commands/stop`, { method: 'POST', body: JSON.stringify({ mode, reason }) })
}

/** Admin: the robot now runs on another PUBLISHED map of its warehouse. Its localization becomes UNKNOWN. */
export function changeRobotMap(id: string, mapVersionId: string) {
  return apiFetch<Robot>(`/api/fleet/robots/${id}/map`, { method: 'PUT', body: JSON.stringify({ mapVersionId }) })
}

/** The robot sets its pose estimate to a pose of its map (a suggestion of auto-localize). */
export function localizeRobotAtPose(id: string, pose: { x: number; y: number; yaw: number }) {
  return apiFetch<{ commandId: string }>(`/api/fleet/robots/${id}/commands/localize`, {
    method: 'POST',
    body: JSON.stringify(pose),
  })
}

/** The robot finds where it stands by itself; a turn on the spot only with allowSpin. Follow getAutoLocalize. */
export function autoLocalizeRobot(id: string, allowSpin = false) {
  return apiFetch<{ commandId: string }>(`/api/fleet/robots/${id}/commands/auto-localize`, {
    method: 'POST',
    body: JSON.stringify({ allowSpin }),
  })
}

export type AutoLocalizeState = 'NONE' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'REJECTED' | 'TIMEOUT'

export interface AutoLocalizeSuggestion {
  x: number
  y: number
  yaw: number
  /** 0..1: how well the scan fits the map there. */
  score: number
  endpointCode: string | null
  /** LAST_POSE / HOME / ENDPOINT / GLOBAL (found away from every endpoint) / SPIN */
  source: string
}

/** The latest auto-localize of a robot and what the robot answered. */
export interface AutoLocalizeStatus {
  robotId: string
  commandId: string | null
  state: AutoLocalizeState
  /** CANDIDATE_MATCH / GLOBAL_SPIN / NONE */
  method: string | null
  errorCode: string | null
  rejectReason: string | null
  /** MATCHED / AMBIGUOUS / NO_MATCH / NO_SCAN */
  matchReason: string | null
  score: number | null
  margin: number | null
  endpointCode: string | null
  x: number | null
  y: number | null
  yaw: number | null
  suggestions: AutoLocalizeSuggestion[]
  allowSpin: boolean
  /** OPERATOR / AUTO / MAP_CHANGED */
  trigger: string | null
  detail: string | null
  issuedAt: string | null
  completedAt: string | null
}

export function getAutoLocalize(id: string) {
  return apiFetch<AutoLocalizeStatus>(`/api/fleet/robots/${id}/auto-localize`)
}

/**
 * Semantic traffic: whether the robot's pose was confirmed since the Host or the robot restarted (it stands at its home,
 * its own scan matched, or a person localized it). Until then it takes no new work.
 */
export interface LocalizationCheckView {
  robotId: string
  check: 'NOT_REQUIRED' | 'VERIFIED' | 'VERIFYING' | 'UNVERIFIED'
  /** HOME, AUTO_LOCALIZE or LOCALIZE. */
  method: string | null
  verifiedAt: string | null
  lastAttemptAt: string | null
  lastFailure: string | null
  hostStartedAt: string
}

export function getLocalizationCheck(id: string) {
  return apiFetch<LocalizationCheckView>(`/api/fleet/robots/${id}/localization-check`)
}

/** The robot sets its pose estimate to this endpoint of its map (where it was placed). Watch localizationStatus. */
export function localizeRobot(id: string, endpointId: string) {
  return apiFetch<{ commandId: string }>(`/api/fleet/robots/${id}/commands/localize`, {
    method: 'POST',
    body: JSON.stringify({ endpointId }),
  })
}

export function resumeRobot(id: string) {
  return apiFetch<StopState>(`/api/fleet/robots/${id}/commands/resume`, { method: 'POST' })
}

export function getStopState(id: string) {
  return apiFetch<StopState>(`/api/fleet/robots/${id}/stop-state`)
}

/** RB-04: exclusive manual-drive lease, 30 s, renewed while driving. */
export interface ManualLease {
  robotId: string
  active: boolean
  holderId: string | null
  holderName: string | null
  until: string | null
  heldByMe: boolean
}

export function acquireManualLease(id: string, takeover = false, reason?: string) {
  return apiFetch<ManualLease>(`/api/fleet/robots/${id}/manual/lease`, { method: 'POST', body: JSON.stringify({ takeover, reason }) })
}

export function releaseManualLease(id: string) {
  return apiFetch<void>(`/api/fleet/robots/${id}/manual/lease`, { method: 'DELETE' })
}

/** RB-08 maintenance session. */
export interface MaintenanceChecklist {
  sensorsOk: boolean
  localizationOk: boolean
  stopTestOk: boolean
  trafficClear: boolean
  notes?: string
}

export function startMaintenance(id: string, reason: string) {
  return apiFetch<unknown>(`/api/fleet/robots/${id}/maintenance/start`, { method: 'POST', body: JSON.stringify({ reason }) })
}

export function completeMaintenance(id: string, checklist: MaintenanceChecklist) {
  return apiFetch<unknown>(`/api/fleet/robots/${id}/maintenance/complete`, { method: 'POST', body: JSON.stringify(checklist) })
}

/** RB-10 diagnostics snapshot; STALE when the robot stopped reporting, UNKNOWN for what it cannot measure. */
export interface RobotHealthItem {
  name: string
  level: 'OK' | 'WARN' | 'ERROR' | 'STALE' | 'UNKNOWN'
  value: number | null
  unit: string | null
  message: string | null
  measuredAt: string | null
}

export interface RobotHealth {
  robotId: string
  robotCode: string
  overall: RobotHealthItem['level']
  receivedAt: string | null
  stale: boolean
  items: RobotHealthItem[]
}

export function getRobotHealth(id: string) {
  return apiFetch<RobotHealth>(`/api/fleet/robots/${id}/health`)
}

/** RB-09: only actions the robot announced; it must be stopped and idle; confirmRobotCode repeats the code. */
export type SystemAction = 'RESTART_NAV' | 'RESTART_LOCALIZATION' | 'RESTART_CAMERA' | 'RESTART_STACK' | 'REBOOT' | 'SHUTDOWN'

/** These take the robot off line for a while: the server wants the robot code typed back. */
export const DISRUPTIVE_ACTIONS: readonly SystemAction[] = ['RESTART_STACK', 'REBOOT', 'SHUTDOWN']

export interface EmergencyStopResult {
  robotId: string
  robotCode: string
  robotOnline: boolean
  stopCommandId: string | null
  pausedJobs: string[]
  clearedCommands: number
  message: string
}

/** Stop the robot now, pause its running Jobs and close its open commands (needs robot.stop). */
export function emergencyStopRobot(id: string, reason?: string) {
  return apiFetch<EmergencyStopResult>(`/api/workflow-execution/robots/${id}/emergency-stop`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function robotSystemAction(id: string, action: SystemAction, confirmRobotCode?: string) {
  return apiFetch<{ commandId: string }>(`/api/fleet/robots/${id}/system-actions`, {
    method: 'POST',
    body: JSON.stringify({ action, confirmRobotCode }),
  })
}
