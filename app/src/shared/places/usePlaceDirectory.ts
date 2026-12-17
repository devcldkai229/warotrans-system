import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../features/auth/authContext';
import { getMapVersionDetail, getOperatingContext, listStorageLocations } from '../api';
import { buildPlaceDirectory, EMPTY_PLACE_DIRECTORY, type PlaceDirectory } from './placeDirectory';

async function loadDirectory(): Promise<PlaceDirectory> {
  const operating = await getOperatingContext();
  const [map, locations] = await Promise.all([
    getMapVersionDetail(operating.map.id),
    listStorageLocations({ warehouseId: operating.warehouse.id, activeOnly: true }),
  ]);
  return buildPlaceDirectory(map.endpoints, locations.items, map.zones ?? []);
}

/** Names and areas of the operating map's places (scoped to the signed-in account; empty until loaded). */
export function usePlaceDirectory(): PlaceDirectory {
  const { session } = useAuth();
  const query = useQuery({
    queryKey: ['place-directory', session?.id],
    queryFn: loadDirectory,
    enabled: Boolean(session?.id),
    staleTime: 5 * 60_000,
    retry: 1,
  });
  return query.data ?? EMPTY_PLACE_DIRECTORY;
}
