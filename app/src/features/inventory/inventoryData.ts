import type { ContainerListItem, InventoryStockItem } from '../../shared/api/warehouseApi';

type ContainerLocation = Pick<ContainerListItem,
  'currentStorageLocationId' | 'currentStorageLocationCode' | 'currentEndpointId' | 'currentEndpointCode'>;

export function getContainerLocation(container: ContainerLocation): { key: string; label: string } {
  if (container.currentStorageLocationId || container.currentStorageLocationCode) {
    return {
      key: container.currentStorageLocationId ? `storage:${container.currentStorageLocationId}` : `storage-code:${container.currentStorageLocationCode}`,
      label: container.currentStorageLocationCode || container.currentStorageLocationId!,
    };
  }
  if (container.currentEndpointId || container.currentEndpointCode) {
    return {
      key: container.currentEndpointId ? `endpoint:${container.currentEndpointId}` : `endpoint-code:${container.currentEndpointCode}`,
      label: container.currentEndpointCode || container.currentEndpointId!,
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
