import type { TransportRequestStatus } from '@/shared/api/contracts'

/** Display order of the Request status groups: the life of a request, start to end. Only backend TransportRequestStatus values. */
export const REQUEST_STATUS_GROUPS: TransportRequestStatus[] = [
  'SUBMITTED',
  'QUEUED',
  'IN_PROGRESS',
  'CANCELLING',
  'COMPLETED',
  'PARTIALLY_COMPLETED',
  'FAILED',
  'CANCELLED',
  'REJECTED',
]

/** Backend RobotLoad.DefaultMaxContainers: what a robot carries while nobody has entered its capacity. */
export const DEFAULT_CONTAINERS_PER_TRIP = 3
