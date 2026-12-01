/**
 * 2026-11-29 (operator): parking, charger and queue points have a heading the robot must stand on; every other
 * endpoint (shelf, INBOUND, OUTBOUND, inspection) is a position only. Mirrors Endpoint.TypeHasHeading on the backend.
 */
export function endpointHasHeading(endpointType: string | null | undefined): boolean {
  return endpointType === 'PARK' || endpointType === 'CHARGER' || endpointType === 'QUEUE'
}
