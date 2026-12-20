import type { ContainerListItem, InventoryStockItem } from '../../shared/api/warehouseApi';
import { displayCode } from '../../shared/displayCode';

type ContainerLocation = Pick<ContainerListItem,
  'currentStorageLocationId' | 'currentStorageLocationCode' | 'currentEndpointId' | 'currentEndpointCode'>;

export function getContainerLocation(container: ContainerLocation): { key: string; label: string } {
  if (container.currentStorageLocationId || container.currentStorageLocationCode) {
    return {
      key: container.currentStorageLocationId ? `storage:${container.currentStorageLocationId}` : `storage-code:${container.currentStorageLocationCode}`,
      label: displayCode(container.currentStorageLocationCode),
    };
  }
  if (container.currentEndpointId || container.currentEndpointCode) {
    return {
      key: container.currentEndpointId ? `endpoint:${container.currentEndpointId}` : `endpoint-code:${container.currentEndpointCode}`,
      label: displayCode(container.currentEndpointCode),
    };
  }
  return { key: 'UNLOCATED', label: 'Unlocated' };
}

export function containerLocationFilters(containers: ContainerLocation[]): { key: string; label: string; count: number }[] {
  const locations = new Map<string, { key: string; label: string; count: number }>();
  for (const container of containers) {
    const location = getContainerLocation(container);
    const current = locations.get(location.key);
    if (current) current.count++;
    else locations.set(location.key, { ...location, count: 1 });
  }
  return [{ key: 'ALL', label: 'All Locations', count: containers.length }, ...locations.values()];
}

export interface InventoryProduct {
  id: string;
  name: string;
  sku: string;
  containerCount: number;
  locations: InventoryStockItem[];
}

export function groupInventoryByProduct(rows: InventoryStockItem[]): InventoryProduct[] {
  const products = new Map<string, InventoryProduct>();
  for (const row of rows) {
    const product = products.get(row.productId);
    if (product) {
      product.containerCount += row.containerCount;
      product.locations.push(row);
    } else {
      products.set(row.productId, {
        id: row.productId, name: row.productName, sku: row.productSku,
        containerCount: row.containerCount, locations: [row],
      });
    }
  }
  return [...products.values()];
}

export interface WarehouseStockSummary {
  totalContainers: number;
  unallocatedContainers: number;
  allocatedContainers: number;
}

const STATUS_ORDER = [
  'STORED',
  'CREATED',
  'PACKED',
  'IN_TRANSIT',
  'RESERVED',
  'HOLD',
  'OUT_OF_SERVICE',
  'ISSUED',
  'EMPTY',
] as const;

export function containerStatusFilters(
  containers: ReadonlyArray<Pick<ContainerListItem, 'status'>>,
): { key: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of containers) {
    const status = String(item.status || 'UNKNOWN');
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const rank = new Map<string, number>(STATUS_ORDER.map((status, index) => [status, index]));
  const ordered = [...counts.entries()]
    .sort(([a], [b]) => {
      const ra = rank.get(a);
      const rb = rank.get(b);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b);
    })
    .map(([key, count]) => ({ key, count }));
  return [{ key: 'ALL', count: containers.length }, ...ordered];
}

export interface OutboundContainerGroup {
  key: string;
  title: string;
  subtitle: string | null;
  items: ContainerListItem[];
}

export function groupOutboundCandidates(
  items: ReadonlyArray<ContainerListItem>,
  mode: 'shelf' | 'product',
  shelfLabel: (code: string | null | undefined, endpointCode: string | null | undefined) => string,
): OutboundContainerGroup[] {
  const groups = new Map<string, OutboundContainerGroup>();
  for (const item of items) {
    const key =
      mode === 'shelf'
        ? (item.currentStorageLocationId ?? item.currentStorageLocationCode ?? item.currentEndpointId ?? 'other')
        : (item.productId || item.productSku);
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const title =
      mode === 'shelf'
        ? shelfLabel(item.currentStorageLocationCode, item.currentEndpointCode)
        : (item.productName || item.productSku);
    const subtitle = mode === 'shelf' ? null : (item.productSku || null);
    groups.set(key, { key, title, subtitle, items: [item] });
  }
  return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export function summarizeWarehouseStock(
  page: { warehouseContainerCount?: number; unallocatedContainerCount?: number } | undefined,
): WarehouseStockSummary | null {
  if (!page || typeof page.warehouseContainerCount !== 'number') return null;
  const totalContainers = Math.max(0, page.warehouseContainerCount);
  const unallocatedContainers = Math.max(0, Math.min(totalContainers, page.unallocatedContainerCount ?? 0));
  return {
    totalContainers,
    unallocatedContainers,
    allocatedContainers: Math.max(0, totalContainers - unallocatedContainers),
  };
}
