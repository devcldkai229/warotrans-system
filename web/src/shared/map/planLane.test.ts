import { describe, expect, it } from 'vitest'
import type { Edge } from '@/shared/api/contracts'
import { checkPlanAgainstLanes, laneLines } from './planLane'

const edge = (code: string, coordinates: [number, number][], widthMeters = 0.6, isActive = true): Edge => ({
  id: code,
  mapVersionId: 'm',
  code,
  name: code,
  geometry: { type: 'LineString', coordinates },
  widthMeters,
  direction: 'ONE_WAY',
  maxSpeed: null,
  isActive,
})

describe('checkPlanAgainstLanes', () => {
  // Lane A runs along y = 0 from x = 0 to 4 (0.6 m wide), lane B up x = 4 from y = 0 to 3.
  const lanes = laneLines([edge('A', [[0, 0], [4, 0]]), edge('B', [[4, 0], [4, 3]]), edge('OFF', [[0, 2], [4, 2]], 0.6, false)])

  it('marks a point by its distance to the nearest lane centre, as the robot planner does', () => {
    const result = checkPlanAgainstLanes(
      [
        { x: 1, y: 0.03 }, // on the centre
        { x: 2, y: 0.2 }, // in the lane, 20 cm off
        { x: 2, y: 0.5 }, // outside (half width 0.3)
        { x: 4.05, y: 1.5 }, // lane B centre
      ],
      lanes,
    )
    expect(result.points.map((p) => p.mark)).toEqual(['centre', 'lane', 'off', 'centre'])
    expect(result.points.map((p) => p.laneCode)).toEqual(['A', 'A', null, 'B'])
    expect(result.onLaneShare).toBe(0.75)
    expect(result.onCentreShare).toBe(0.5)
    expect(result.maxOffsetM).toBeCloseTo(0.2)
    expect(result.laneCodes).toEqual(['A', 'B'])
  })

  it('ignores inactive lanes and sums nothing for an empty plan', () => {
    expect(checkPlanAgainstLanes([{ x: 2, y: 2 }], lanes).points[0].mark).toBe('off')
    const empty = checkPlanAgainstLanes([], lanes)
    expect(empty.onLaneShare).toBe(0)
    expect(empty.meanOffsetM).toBeNull()
  })
})
