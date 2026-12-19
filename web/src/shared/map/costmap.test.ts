import { describe, expect, it } from 'vitest'
import { cellCorner, maskPixel, BODY_REACH_METERS, distanceToRing, pointInRing, robotColor } from './costmap'

describe('costmap helpers', () => {
  it('turns a traffic cell id into its lower-left corner in metres', () => {
    expect(cellCorner('cell:3:-12', 0.1)).toEqual({ x: 0.30000000000000004, y: -1.2000000000000002 })
    expect(cellCorner('zone:ZONE-AREA-INBOUND', 0.1)).toBeNull()
  })

  it('paints keep-out where map_server reads the pixel as occupied, nothing elsewhere', () => {
    expect(maskPixel('keepout', 0, 'trinary')[3]).toBeGreaterThan(0)
    expect(maskPixel('keepout', 254, 'trinary')[3]).toBe(0)
  })

  it('paints a speed limit darker when slower and leaves "no limit" transparent', () => {
    expect(maskPixel('speed', 0, 'raw')[3]).toBe(0)
    expect(maskPixel('speed', 100, 'raw')[3]).toBe(0)
    expect(maskPixel('speed', 30, 'raw')[3]).toBeGreaterThan(maskPixel('speed', 70, 'raw')[3])
  })
})

import { costPixel } from './costmap'

describe('live Nav2 costmap colours (RViz "costmap" scheme)', () => {
  it('shows only what blocks: 100 magenta, 99 cyan; free and inflation transparent', () => {
    expect(costPixel(0)[3]).toBe(0)
    expect(costPixel(99)).toEqual([0, 255, 255, 255])
    expect(costPixel(100)).toEqual([255, 0, 255, 255])
    expect(costPixel(10)[3]).toBe(0)
    expect(costPixel(98)[3]).toBe(0)
    expect(costPixel(255)[3]).toBeLessThan(255)
  })
})

describe('zone reservation helpers', () => {
  const square = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ]

  it('tells inside from outside', () => {
    expect(pointInRing(0.5, 0.5, square)).toBe(true)
    expect(pointInRing(1.2, 0.5, square)).toBe(false)
  })

  it('measures the distance to the zone edge, so a body straddling the edge counts as in it', () => {
    expect(distanceToRing(1.15, 0.5, square)).toBeCloseTo(0.15)
    expect(distanceToRing(1.15, 0.5, square)).toBeLessThanOrEqual(BODY_REACH_METERS)
    expect(distanceToRing(1.5, 1.5, square)).toBeCloseTo(Math.SQRT1_2)
  })

  it('gives each robot its own colour', () => {
    const codes = ['RBT-002', 'RBT-001']
    expect(robotColor('RBT-001', codes)).not.toBe(robotColor('RBT-002', codes))
  })
})
