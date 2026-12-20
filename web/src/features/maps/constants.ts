import type { EdgeDirection, EndpointType, ZoneType } from '@/shared/api/contracts'
import { t } from '@/shared/i18n'
export interface EndpointTemplate {

  type: EndpointType
  title: string
  description: string
}

/** One entry per backend EndpointType; the labels/descriptions are UI copy. */
export const ENDPOINT_TEMPLATES: EndpointTemplate[] = [
  { type: 'WAYPOINT', title: t('Waypoint'), description: t('Waypoint / intermediate point') },
  { type: 'CHARGER', title: t('Charger'), description: t('Charging point') },
  { type: 'PARK', title: t('Park'), description: t('Parking / waiting point') },
  { type: 'QUEUE', title: t('Queue point'), description: t('Queue point: robots wait their turn here') },
]

export interface ZoneTemplate {
  type: ZoneType
  title: string
  description: string
}

/** The zone types people may draw. JUNCTION still exists in the backend and on old maps, but is not offered any more. */
export const ZONE_TEMPLATES: ZoneTemplate[] = [
  { type: 'KEEP_OUT', title: t('Keep-out'), description: t('No-entry area (red diagonal stripes)') },
  { type: 'SPEED', title: t('Speed zone'), description: t('Speed-limited area (yellow)') },
  { type: 'NO_STOP', title: t('No-stop'), description: t('No-stopping area (sky blue)') },
  { type: 'SINGLE_OCCUPANCY', title: t('Single-occupancy'), description: t('Single-vehicle area (purple)') },
]

export interface EdgeTemplate {
  direction: EdgeDirection
  title: string
  description: string
}

/** The edges people may draw. BIDIRECTIONAL still exists in the backend and on old maps, but is not offered any more. */
export const EDGE_TEMPLATES: EdgeTemplate[] = [
  { direction: 'ONE_WAY', title: t('One-way edge'), description: t('Path Robots may travel in one direction only') },
]
