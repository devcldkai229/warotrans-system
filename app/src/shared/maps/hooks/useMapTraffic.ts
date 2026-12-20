import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { getTrafficSnapshot } from '../../api/fleetApi';
import type { RobotResponse } from '../../types/contracts';
import { buildPlannedPaths, type MapPlannedPath } from '../mapTraffic';

const NO_PATHS: MapPlannedPath[] = [];

/**
 * Polls the authoritative traffic coordinator snapshot ONLY when `enabled` is true
 * (caller has `ROLES.everyone`, i.e., Admin/Technician). Staff users never fire this request.
 */
export function useMapTraffic({
  enabled,
  robots,
  mapId,
}: {
  enabled: boolean;
  robots: readonly RobotResponse[];
  mapId: string;
}): { plannedPaths: MapPlannedPath[]; isFetching: boolean } {
  const [active, setActive] = useState(
    AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', state => setActive(state === 'active'));
    return () => sub.remove();
  }, []);

  const query = useQuery({
    queryKey: ['map-traffic-snapshot'],
    queryFn: ({ signal }) => getTrafficSnapshot(signal),
    enabled: enabled && active && !!mapId,
    refetchInterval: enabled && active && !!mapId ? 2_500 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  // Only which robots are on the map matters here, not where they are: a new pose must not redraw every lane.
  const robotsRef = useRef(robots);
  robotsRef.current = robots;
  const roster = robots.map(r => `${r.id}:${r.code}:${r.currentMapVersionId}:${r.isOnline}`).join('|');
  const plannedPaths = useMemo(() => {
    const paths = enabled ? buildPlannedPaths(query.data, robotsRef.current, mapId) : NO_PATHS;
    return paths.length ? paths : NO_PATHS;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, query.data, roster, mapId]);

  return { plannedPaths, isFetching: query.isFetching };
}
