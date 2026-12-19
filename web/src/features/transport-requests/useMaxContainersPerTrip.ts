import { useQuery } from '@tanstack/react-query'
import { listRobots } from '@/shared/api/fleet'
import { DEFAULT_CONTAINERS_PER_TRIP } from './constants'

/** The size of one trip: what the largest enabled robot (on this map, when given) carries. The backend plans the same way. */
export function useMaxContainersPerTrip(mapVersionId?: string | null): number {
  const robots = useQuery({
    queryKey: ['fleet-robots', 'trip-size'],
    queryFn: () => listRobots({ take: 100 }),
    staleTime: 30_000,
  })
  const capacities = (robots.data?.items ?? [])
    .filter((robot) => robot.isEnabled && (!mapVersionId || robot.currentMapVersionId === mapVersionId))
    .map((robot) => robot.maxContainers ?? DEFAULT_CONTAINERS_PER_TRIP)
  return capacities.length > 0 ? Math.max(...capacities) : DEFAULT_CONTAINERS_PER_TRIP
}
