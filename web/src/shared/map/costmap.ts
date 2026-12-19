/**
 * Costmap overlays for the map: the static masks of the semantic bundle (keep-out, speed) the robots plan with, and
 * the traffic cells each robot holds or was granted. Pure helpers; the image is drawn once per mask.
 */
import type { SemanticMaskLayer } from '../api/fleet'

/** An image in map metres: bottom-left corner at (originX, originY). */
export interface MapCostmapImage {
  id: string
  url: string
  originX: number
  originY: number
  widthM: number
  heightM: number
  opacity?: number
}

/** Square traffic cells (metres) of one robot. */
export interface MapCellSet {
  robotCode: string
  color: string
  kind: 'held' | 'granted'
  size: number
  cells: { x: number; y: number }[]
}

/**
 * One traffic zone a robot holds (Zones model), drawn in that robot's colour:
 * `here` = its body is in it, `ahead` = granted on its way, `waiting` = it asked for it and waits.
 */
export interface MapZoneHold {
  robotCode: string
  color: string
  zoneCode: string
  state: 'here' | 'ahead' | 'waiting'
  ring: { x: number; y: number }[]
}

/** One zone of the bundle's traffic partition: the unit the Zones model reserves (one robot per zone). */
export interface MapTrafficZone {
  code: string
  ring: { x: number; y: number }[]
}

/** How far (m) a robot's body reaches from its pose: a zone this close counts as one it stands in (body + margin). */
export const BODY_REACH_METERS = 0.2

/** Distance from (x, y) to the ring's edge (0 when the ring has fewer than 2 points). */
export function distanceToRing(x: number, y: number, ring: readonly { x: number; y: number }[]): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]
    const b = ring[i]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2)) : 0
    best = Math.min(best, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)))
  }
  return Number.isFinite(best) ? best : 0
}

/** One clearly different colour per robot (by code order), so two robots' reservations never look alike. */
export const ROBOT_COLORS = ['#2563eb', '#ea580c', '#16a34a', '#9333ea', '#db2777']

export function robotColor(code: string, codes: readonly string[]): string {
  const i = Math.max(0, [...codes].sort().indexOf(code))
  return ROBOT_COLORS[i % ROBOT_COLORS.length]
}

/** Ray casting: is (x, y) inside the ring. */
export function pointInRing(x: number, y: number, ring: readonly { x: number; y: number }[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]
    const b = ring[j]
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

export type MaskStyle = 'keepout' | 'speed'

/** RGBA for one mask pixel; transparent where the mask says "nothing here". */
export function maskPixel(style: MaskStyle, value: number, mode: string): [number, number, number, number] {
  if (style === 'keepout') {
    // map_server trinary: dark = occupied (keep-out). Occupied when (255 - v) / 255 > 0.65.
    const occupied = (255 - value) / 255 > 0.65
    return occupied ? [229, 57, 53, 150] : [0, 0, 0, 0]
  }
  // Speed filter (raw mode): value = speed limit in %, 0 = no limit; trinary masks: dark = limited.
  const limit = mode === 'raw' ? value : 255 - value
  if (limit <= 0 || limit >= 100) return [0, 0, 0, 0]
  return [247, 185, 40, Math.round(60 + (1 - limit / 100) * 120)]
}

/** Decodes a base64 PGM-ordered mask (first row = top) into a PNG data URL. */
export function maskToDataUrl(layer: SemanticMaskLayer, style: MaskStyle): string | null {
  if (typeof document === 'undefined') return null
  const bytes = Uint8Array.from(atob(layer.data), (c) => c.charCodeAt(0))
  const canvas = document.createElement('canvas')
  canvas.width = layer.width
  canvas.height = layer.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(layer.width, layer.height)
  let any = false
  for (let i = 0; i < layer.width * layer.height; i++) {
    const [r, g, b, a] = maskPixel(style, bytes[i] ?? 255, layer.mode)
    img.data.set([r, g, b, a], i * 4)
    if (a > 0) any = true
  }
  if (!any) return null
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL('image/png')
}

/** "cell:ix:iy" → the cell's lower-left corner in metres (cell (ix, iy) covers [ix·s, (ix+1)·s)). */
export function cellCorner(resourceId: string, size: number): { x: number; y: number } | null {
  const m = /^cell:(-?\d+):(-?\d+)$/.exec(resourceId)
  if (!m) return null
  return { x: Number(m[1]) * size, y: Number(m[2]) * size }
}

/** One live Nav2 costmap as the robot sends it (rows bottom-up, ROS order; 0..100 cost, 255 unknown). */
export interface LiveCostmapBody {
  robotCode: string
  kind: 'global' | 'local'
  resolution: number
  originX: number
  originY: number
  width: number
  height: number
  rowOrder?: string
  data: string
}

/**
 * RViz "costmap" colours for what blocks a robot: 100 lethal = magenta (wall), 99 inscribed = cyan (the robot's
 * centre may not enter); free and inflation (1..98, a cost the planner may pay) stay transparent.
 * The layer itself is drawn at RViz's default alpha (0.7).
 */
export function costPixel(cost: number): [number, number, number, number] {
  if (cost === 255) return [112, 137, 134, 90]
  if (cost >= 100) return [255, 0, 255, 255]
  if (cost === 99) return [0, 255, 255, 255]
  // Inflation (1..98) is a cost, not a barrier: left out so the map shows only where a robot's centre may not go.
  return [0, 0, 0, 0]
}

/** RViz MapDisplay default alpha for a costmap. */
export const COSTMAP_ALPHA = 0.7

/** A live costmap → PNG data URL, flipped so the image's first row is the top of the map. */
export function liveCostmapToDataUrl(body: LiveCostmapBody): string | null {
  if (typeof document === 'undefined' || body.width <= 0 || body.height <= 0) return null
  const bytes = Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0))
  const canvas = document.createElement('canvas')
  canvas.width = body.width
  canvas.height = body.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(body.width, body.height)
  const bottomUp = (body.rowOrder ?? 'bottom-up') === 'bottom-up'
  for (let row = 0; row < body.height; row++) {
    const src = bottomUp ? body.height - 1 - row : row
    for (let col = 0; col < body.width; col++) {
      img.data.set(costPixel(bytes[src * body.width + col] ?? 0), (row * body.width + col) * 4)
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL('image/png')
}

/** OccupancyGrid value under a map point (rows bottom-up); null outside the grid. */
export function costAtPoint(body: LiveCostmapBody, bytes: Uint8Array, x: number, y: number): number | null {
  const col = Math.floor((x - body.originX) / body.resolution)
  const row = Math.floor((y - body.originY) / body.resolution)
  if (col < 0 || row < 0 || col >= body.width || row >= body.height) return null
  return bytes[row * body.width + col] ?? null
}

/** A robot's centre may not be here: a wall (100) or within the inscribed radius of one (99). */
export function blocksEndpoint(cost: number | null): boolean {
  return cost === 99 || cost === 100
}
