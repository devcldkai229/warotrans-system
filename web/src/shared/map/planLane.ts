import type { Edge, Point } from '@/shared/api/contracts'
import { lineStringToPoints } from './geoJson'

/**
 * Where one point of a robot's Nav2 plan lies against the lanes, by the robot's own rule (LaneAwareNavfn): every lane's
 * polyline is its centre, and a point is inside the lane while it is at most half the lane width from that line.
 * - centre: within {@link LANE_CENTRE_METERS} of the centre line
 * - lane: inside the lane, off its centre
 * - off: inside no lane (rooms, endpoint approaches, crossings, or a plan that left the lane)
 */
export type PlanLaneMark = 'centre' | 'lane' | 'off'

/** Lane check colours: on the centre, in the lane off its centre, outside every lane. */
export const PLAN_LANE_COLOR: Record<PlanLaneMark, string> = { centre: '#16a34a', lane: '#f59e0b', off: '#dc2626' }

/** A plan point this close to a lane's centre line counts as on the centre (the planner's 0.05 m grid plus smoothing). */
export const LANE_CENTRE_METERS = 0.08

export interface PlanLanePoint {
  mark: PlanLaneMark
  /** Distance to the nearest lane centre line (m); null when no lane is near. */
  offsetM: number | null
  /** Code of the nearest lane the point is inside; null when off every lane. */
  laneCode: string | null
}

export interface PlanLaneSummary {
  points: PlanLanePoint[]
  /** Share of the plan's points inside a lane (0–1). */
  onLaneShare: number
  /** Share of the plan's points on a lane centre (0–1). */
  onCentreShare: number
  /** Mean and largest offset from the centre, over the points inside a lane (m); null when none is. */
  meanOffsetM: number | null
  maxOffsetM: number | null
  /** Lanes the plan rides, in the order it enters them. */
  laneCodes: string[]
}

interface LaneLine {
  code: string
  points: Point[]
  halfWidth: number
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const vx = b.x - a.x
  const vy = b.y - a.y
  const len = vx * vx + vy * vy
  const t = len <= 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len))
  return Math.hypot(a.x + t * vx - p.x, a.y + t * vy - p.y)
}

function distanceToLine(p: Point, line: Point[]): number {
  if (line.length === 1) return Math.hypot(line[0].x - p.x, line[0].y - p.y)
  let best = Infinity
  for (let i = 1; i < line.length; i++) best = Math.min(best, distanceToSegment(p, line[i - 1], line[i]))
  return best
}

/** The active lanes as centre lines with their half widths (an edge without a width counts as 0.6 m, MAP-ONE's lane). */
export function laneLines(edges: ReadonlyArray<Edge>): LaneLine[] {
  return edges
    .filter((edge) => edge.isActive)
    .map((edge) => ({ code: edge.code, points: lineStringToPoints(edge.geometry), halfWidth: (edge.widthMeters ?? 0.6) / 2 }))
    .filter((lane) => lane.points.length > 0)
}

/** Marks every point of a plan against the lanes and sums it up. */
export function checkPlanAgainstLanes(plan: ReadonlyArray<Point>, lanes: ReadonlyArray<LaneLine>): PlanLaneSummary {
  const points = plan.map<PlanLanePoint>((p) => {
    let inside: { code: string; d: number } | null = null
    let nearest = Infinity
    for (const lane of lanes) {
      const d = distanceToLine(p, lane.points)
      nearest = Math.min(nearest, d)
      if (d <= lane.halfWidth && (!inside || d < inside.d)) inside = { code: lane.code, d }
    }
    if (!inside) return { mark: 'off', offsetM: Number.isFinite(nearest) ? nearest : null, laneCode: null }
    return { mark: inside.d <= LANE_CENTRE_METERS ? 'centre' : 'lane', offsetM: inside.d, laneCode: inside.code }
  })
  const inLane = points.filter((p) => p.mark !== 'off')
  const offsets = inLane.map((p) => p.offsetM ?? 0)
  const laneCodes: string[] = []
  for (const p of points) {
    if (p.laneCode && laneCodes[laneCodes.length - 1] !== p.laneCode) laneCodes.push(p.laneCode)
  }
  return {
    points,
    onLaneShare: points.length > 0 ? inLane.length / points.length : 0,
    onCentreShare: points.length > 0 ? points.filter((p) => p.mark === 'centre').length / points.length : 0,
    meanOffsetM: offsets.length > 0 ? offsets.reduce((s, d) => s + d, 0) / offsets.length : null,
    maxOffsetM: offsets.length > 0 ? Math.max(...offsets) : null,
    laneCodes: laneCodes.filter((code, i) => laneCodes.indexOf(code) === i),
  }
}
