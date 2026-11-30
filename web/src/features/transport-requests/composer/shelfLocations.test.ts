import { describe, expect, it } from 'vitest'
import type { Endpoint } from '@/shared/api/contracts'
import { isShelfLocation, shelfLocations } from './labels'
import type { ComposerStorageLocation } from './types'

const endpoint = (id: string, code: string, endpointType = 'WAYPOINT', isEnabled = true) =>
  ({ id, code, name: code, endpointType, isEnabled }) as unknown as Endpoint

const location = (id: string, endpointId: string, isActive = true): ComposerStorageLocation => ({
  id, warehouseId: 'w', code: id, name: id, endpointId, endpointCode: '', endpointName: '', isActive, levelOptions: [1],
})

describe('places of a movement, as in the staff app', () => {
  const data = {
    endpoints: [
      endpoint('e-a1', 'EP-SHELF-A-1'),
      endpoint('e-in', 'EP-INBOUND'),
      endpoint('e-park', 'EP-PARKING-A', 'PARK'),
      endpoint('e-off', 'EP-SHELF-B-1', 'WAYPOINT', false),
    ],
    storageLocations: [
      location('SHELF-A-1', 'e-a1'),
      location('GATE', 'e-in'),
      location('PARK', 'e-park'),
      location('DISABLED', 'e-off'),
      location('OLD-MAP', 'e-of-another-map'),
      location('INACTIVE', 'e-a1', false),
    ],
  }

  it('offers only active storage locations on a shelf waypoint of this map', () => {
    expect(shelfLocations(data).map((l) => l.id)).toEqual(['SHELF-A-1'])
  })

  it('refuses a location of another map, a station and no location at all', () => {
    expect(isShelfLocation(data, 'SHELF-A-1')).toBe(true)
    expect(isShelfLocation(data, 'OLD-MAP')).toBe(false)
    expect(isShelfLocation(data, 'GATE')).toBe(false)
    expect(isShelfLocation(data, null)).toBe(false)
  })
})
