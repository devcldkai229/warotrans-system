import { ApiError, onSessionChange } from '../api/client';
import { getContainerWithListContext, listStockVouchers, listStorageLocations, resolveProduct } from '../api/warehouseApi';
import { listTransportRequests } from '../api/transportApi';
import { getJobDetail, listJobSummaries } from '../api/executionApi';
import { getOperatingContext } from '../api/operatingContextApi';
import type { ScanApi } from './scanRouter';

const same = (a: string, b: string) => a.trim().toUpperCase() === b.trim().toUpperCase();
const orNull = async <T>(load: () => Promise<T>): Promise<T | null> => {
  try { return await load(); } catch (error) { if (error instanceof ApiError && error.status === 404) return null; throw error; }
};

/** The scan router's lookups on the existing APIs: exact code only, a missing one is null. */
export function createScanApi(): ScanApi {
  let warehouse: { id: string; expiresAt: number } | null = null;
  let inFlightWarehouse: Promise<string> | null = null;
  if (typeof onSessionChange === 'function') {
    onSessionChange(() => {
      warehouse = null;
      inFlightWarehouse = null;
    });
  }
  const warehouseId = async (): Promise<string> => {
    if (warehouse && Date.now() < warehouse.expiresAt) {
      return warehouse.id;
    }
    if (!inFlightWarehouse) {
      inFlightWarehouse = getOperatingContext()
        .then((context) => {
          const id = context.warehouse.id;
          warehouse = { id, expiresAt: Date.now() + 30_000 };
          return id;
        })
        .finally(() => {
          inFlightWarehouse = null;
        });
    }
    return inFlightWarehouse;
  };
  return {
    async container(code) {
      let currentWarehouseId: string | undefined;
      try {
        currentWarehouseId = await warehouseId();
      } catch {
        currentWarehouseId = undefined;
      }
      return orNull(() => getContainerWithListContext(code, currentWarehouseId));
    },
    async voucher(code) {
      const id = await warehouseId();
      const page = await listStockVouchers({ warehouseId: id, search: code, take: 10 });
      const hit = page.items.find(item => same(item.code, code));
      return hit ? { id: hit.id, warehouseId: id } : null;
    },
    async request(code) {
      const page = await listTransportRequests({ search: code, take: 10 });
      const hit = page.items.find(item => same(item.requestCode, code));
      return hit ? { id: hit.id } : null;
    },
    async job(code) {
      const page = await listJobSummaries({ search: code, take: 10 });
      const hit = page.items.find(item => same(item.jobNo, code));
      return hit ? { id: hit.id } : null;
    },
    async location(code) {
      const locations = await listStorageLocations({ warehouseId: await warehouseId(), activeOnly: true });
      const hit = locations.items.find(item => same(item.code, code) || same(item.endpointCode, code));
      return hit ? { id: hit.id } : null;
    },
    async product(code) {
      const found = await orNull(() => resolveProduct({ barcode: code }));
      return found?.exactMatch ? { sku: found.exactMatch.sku } : null;
    },
    async runningJobs() {
      const page = await listJobSummaries({ status: 'RUNNING', take: 25 });
      const details: Awaited<ReturnType<typeof getJobDetail>>[] = [];
      // Batch in groups of 5 to prevent HTTP connection bursts on mobile when scanning containers.
      for (let i = 0; i < page.items.length; i += 5) {
        const batch = await Promise.all(page.items.slice(i, i + 5).map(item => getJobDetail(item.id)));
        details.push(...batch);
      }
      return details;
    },
  };
}
