import type { ComposerContainer, ComposerData, MovementDraft } from './types'

export function containerById(data: ComposerData, id: string) {
  return data.containers.find((item) => item.id === id)
}

export function locationById(data: ComposerData, id: string | null | undefined) {
  if (!id) return null
  return data.storageLocations.find((item) => item.id === id) ?? null
}

/** Station endpoints (gates, inspection, charger, parking): never a place to store a Container. Same rule as the staff app. */
const STATION_CODE = /(^|[-_ ])(INBOUND|OUTBOUND|INSPECTION|CHARGER|CHARGE|PARK|PARKING|QUEUE)($|[-_ ])/i

/**
 * The storage locations a movement may start or end at, as the staff app offers them: active, on a shelf waypoint of the
 * chosen map (enabled), never a station. A location still bound to an endpoint of another map is left out.
 */
export function shelfLocations(data: Pick<ComposerData, 'storageLocations' | 'endpoints'>) {
  return data.storageLocations.filter((location) => {
    if (!location.isActive) return false
    const endpoint = data.endpoints.find((item) => item.id === location.endpointId)
    return !!endpoint && endpoint.isEnabled && endpoint.endpointType === 'WAYPOINT' && !STATION_CODE.test(endpoint.code)
  })
}

export function isShelfLocation(data: Pick<ComposerData, 'storageLocations' | 'endpoints'>, locationId: string | null | undefined) {
  return !!locationId && shelfLocations(data).some((location) => location.id === locationId)
}

export function endpointById(data: ComposerData, id: string | undefined) {
  if (!id) return null
  return data.endpoints.find((item) => item.id === id) ?? null
}

export function shortPlace(
  data: ComposerData,
  storageLocationId: string | null,
  endpointId: string,
  levelNo: number | null,
): string {
  const location = locationById(data, storageLocationId)
  if (location) {
    const level = levelNo != null ? ` / L${levelNo}` : ''
    return `${location.code}${level}`
  }
  const endpoint = endpointById(data, endpointId)
  return endpoint?.name ?? '—'
}

export function movementCollapseLine(data: ComposerData, movement: MovementDraft, container?: ComposerContainer) {
  const code = container?.barcode ?? '—'
  const from = shortPlace(data, movement.sourceStorageLocationId, movement.sourceEndpointId, movement.sourceLevelNo)
  const to = shortPlace(
    data,
    movement.destinationStorageLocationId,
    movement.destinationEndpointId,
    movement.destinationLevelNo,
  )
  return { code, from, to }
}

export function newLocalId() {
  return `mv-${crypto.randomUUID().slice(0, 8)}`
}
