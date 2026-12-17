/**
 * 2026-12-14 (operator, review requirement): every endpoint has the heading drawn on the map and the robot must arrive
 * on it; a yaw tolerance of 180 deg means "any heading". Mirrors Endpoint.TypeHasHeading on the backend.
 * (2026-11-29 to 2026-12-14 only parking, charger and queue points had a heading.)
 */
export function endpointHasHeading(_endpointType?: string | null): boolean {
  return true
}
