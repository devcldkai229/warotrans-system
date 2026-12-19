import { apiFetch, apiRequest } from './client'
import type { ContainerStatus } from './contracts'

export interface WarehouseListItem {
  id: string
  code: string
  name: string
  address?: string | null
  timezone?: string
  isActive: boolean
  createdAt: string
}

export interface ListWarehousesResponse {
  items: WarehouseListItem[]
  total: number
}

export interface ContainerListItem {
  id: string
  barcode: string
  status: ContainerStatus | string
  productId: string
  productSku: string
  productName: string
  currentStorageLocationId: string | null
  currentStorageLocationCode: string | null
  currentEndpointId: string | null
  currentLevelNo: number | null
  supplierPackageBarcode: string | null
  /** How many goods the box holds; null on old rows that never said. */
  contentsQuantity?: number | null
  updatedAt: string
  /** On an open Transport Request, so it cannot go on a stock voucher right now. */
  inActiveTransport: boolean
  /** The latest stock voucher (not cancelled) the container is on. */
  voucher?: ContainerVoucherRef | null
}

export interface ContainerVoucherRef {
  id: string
  code: string
  type: 'INBOUND' | 'OUTBOUND' | string
  status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED' | string
  createdAt: string
  confirmedAt: string | null
}

export interface ListContainersResponse {
  items: ContainerListItem[]
  total: number
}

export interface StorageLocationListItem {
  id: string
  warehouseId: string
  endpointId: string
  code: string
  name: string
  isActive: boolean
  warehouseName: string
  /** Null when Navigation no longer knows the Endpoint. */
  endpointCode: string | null
  endpointName: string | null
  endpointType: string | null
  createdAt: string
}

export interface ListStorageLocationsResponse {
  items: StorageLocationListItem[]
  total: number
}

export interface InventoryListItem {
  id: string
  productId: string
  productSku: string
  productName: string
  storageLocationId: string
  storageLocationCode: string
  storageLocationName: string
  levelNo: number
  /** Number of Containers, not product units. */
  containerCount: number
  updatedAt: string
}

export interface ListInventoryResponse {
  items: InventoryListItem[]
  total: number
}

export function listWarehouses(params?: { isActive?: boolean; skip?: number; take?: number }) {
  const query = new URLSearchParams()
  if (params?.isActive !== undefined) query.set('isActive', String(params.isActive))
  if (params?.skip !== undefined) query.set('skip', String(params.skip))
  if (params?.take !== undefined) query.set('take', String(params.take))
  const qs = query.toString()
  return apiFetch<ListWarehousesResponse>(`/api/warehouse/warehouses${qs ? `?${qs}` : ''}`)
}

export interface CreateWarehouseBody {
  code: string
  name: string
  timezone?: string | null
  address?: string | null
  isActive?: boolean | null
}

export interface CreateWarehouseResponse {
  id: string
  code: string
  name: string
  address: string | null
  timezone: string
  isActive: boolean
  createdAt: string
}

export function createWarehouse(body: CreateWarehouseBody) {
  return apiRequest<CreateWarehouseResponse>('/api/warehouse/warehouses', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function listContainers(params: {
  warehouseId: string
  search?: string
  eligibleOnly?: boolean
  /** One ContainerStatus name; omitted for every status. */
  status?: string
  /** Only containers on a CONFIRMED voucher of this type, newest voucher first. */
  voucherType?: 'INBOUND' | 'OUTBOUND'
  /** Only containers of this product. */
  productId?: string
  /** Only containers standing at, or counted in the stock of, this location (and `levelNo`). */
  storageLocationId?: string
  levelNo?: number
  skip?: number
  take?: number
}) {
  const query = new URLSearchParams()
  query.set('warehouseId', params.warehouseId)
  if (params.search) query.set('search', params.search)
  if (params.eligibleOnly !== undefined) query.set('eligibleOnly', String(params.eligibleOnly))
  if (params.status) query.set('status', params.status)
  if (params.voucherType) query.set('voucherType', params.voucherType)
  if (params.productId) query.set('productId', params.productId)
  if (params.storageLocationId) query.set('storageLocationId', params.storageLocationId)
  if (params.levelNo !== undefined) query.set('levelNo', String(params.levelNo))
  if (params.skip) query.set('skip', String(params.skip))
  if (params.take !== undefined) query.set('take', String(params.take))
  return apiFetch<ListContainersResponse>(`/api/warehouse/containers?${query}`)
}

export function listInventory(params: { warehouseId: string; search?: string; skip?: number; take?: number }) {
  const query = new URLSearchParams()
  query.set('warehouseId', params.warehouseId)
  if (params.search) query.set('search', params.search)
  if (params.skip !== undefined) query.set('skip', String(params.skip))
  if (params.take !== undefined) query.set('take', String(params.take))
  return apiFetch<ListInventoryResponse>(`/api/warehouse/inventory?${query}`)
}

export function createStorageLocation(body: { warehouseId: string; endpointId: string; code: string; name: string }) {
  return apiFetch<StorageLocationListItem>('/api/warehouse/storage-locations', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/** One product's balance at a location and level. */
export interface StorageLocationStockItem {
  productId: string
  sku: string
  productName: string
  levelNo: number
  containerCount: number
}

export interface StorageLocationDetail {
  location: StorageLocationListItem
  endpointMapVersionId: string | null
  /** False when the Endpoint belongs to an older map version than the published one. */
  onPublishedMap: boolean
  /** Containers standing at the location now. */
  heldContainers: number
  /** Open Transport Request lines going to or from the location: its Endpoint cannot change meanwhile. */
  activeTransports: number
  stock: StorageLocationStockItem[]
}

export function getStorageLocation(id: string) {
  return apiFetch<StorageLocationDetail>(`/api/warehouse/storage-locations/${id}`)
}

/** The code cannot change. Rejects with `endpoint_already_used`, `endpoint_not_on_published_map`, `endpoint_disabled` or `storage_location_in_transport`. */
export function updateStorageLocation(id: string, body: { name: string; endpointId: string }) {
  return apiFetch<StorageLocationListItem>(`/api/warehouse/storage-locations/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function setStorageLocationStatus(id: string, isActive: boolean) {
  return apiFetch<StorageLocationListItem>(`/api/warehouse/storage-locations/${id}/status`, {
    method: 'POST',
    body: JSON.stringify({ isActive }),
  })
}

/* ------------------------------------------------------------------------------------------ stock vouchers */

/** INBOUND = phiếu nhập (PN-), OUTBOUND = phiếu xuất (PX-). */
export type StockVoucherType = 'INBOUND' | 'OUTBOUND'
/**
 * DRAFT → CONFIRMED by people; CONFIRMED → COMPLETED by itself when its last Container is done (on a shelf for inbound,
 * issued at an Outbound gate for outbound), or by people closing it short. Robot progress is `doneCount`.
 */
export type StockVoucherStatus = 'DRAFT' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED'

export interface StockVoucherListItem {
  id: string
  code: string
  type: StockVoucherType
  status: StockVoucherStatus
  referenceNo: string | null
  note: string | null
  createdBy: string
  createdAt: string
  confirmedAt: string | null
  updatedAt: string
  /** The voucher quantity: one line per Container. */
  containerCount: number
  /** Containers already on a shelf (inbound) or issued (outbound). */
  doneCount: number
  completedAt?: string | null
  /** Lines dropped when the voucher was closed short. */
  closedShortCount?: number
}

export interface StockVoucherLine {
  id: string
  lineNo: number
  containerId: string
  containerBarcode: string
  containerStatus: ContainerStatus
  productId: string
  productSku: string
  productName: string
  currentStorageLocationId: string | null
  currentStorageLocationCode: string | null
  currentEndpointId: string | null
  currentLevelNo: number | null
  done: boolean
  /** The voucher was closed short before this Container got done: it left the voucher. */
  closedShort?: boolean
}

export interface StockVoucherProductSummary {
  productId: string
  productSku: string
  productName: string
  containerCount: number
  doneCount: number
}

export interface StockVoucherDetail extends StockVoucherListItem {
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  confirmedBy: string | null
  cancelledBy: string | null
  cancelledAt: string | null
  closedShortAt?: string | null
  closedShortReason?: string | null
  products: StockVoucherProductSummary[]
  lines: StockVoucherLine[]
}

export function listStockVouchers(params: {
  warehouseId: string
  type?: StockVoucherType
  status?: StockVoucherStatus
  search?: string
  take?: number
}) {
  const query = new URLSearchParams()
  query.set('warehouseId', params.warehouseId)
  if (params.type) query.set('type', params.type)
  if (params.status) query.set('status', params.status)
  if (params.search) query.set('search', params.search)
  if (params.take !== undefined) query.set('take', String(params.take))
  return apiRequest<{ items: StockVoucherListItem[]; total: number }>(`/api/warehouse/stock-vouchers?${query}`)
}

export function getStockVoucher(id: string) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}`)
}

/**
 * Opens a voucher. With `containerIds` they are added in the same call; `confirm: true` also confirms it, so it is
 * born CONFIRMED. Inbound takes received Containers (CREATED/PACKED); outbound takes Containers STORED on a shelf.
 */
export function createStockVoucher(body: {
  warehouseId: string
  type: StockVoucherType
  referenceNo?: string
  note?: string
  containerIds?: string[]
  confirm?: boolean
}) {
  return apiRequest<StockVoucherDetail>('/api/warehouse/stock-vouchers', { method: 'POST', body: JSON.stringify(body) })
}

/** Rejects with `voucher_container_on_other_voucher` (409), `voucher_container_not_on_shelf`, `voucher_not_draft` (400). */
export function addStockVoucherLines(id: string, body: { containerIds: string[] }) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}/lines`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function removeStockVoucherLine(id: string, lineId: string) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}/lines/${lineId}`, { method: 'DELETE' })
}

/** Rejects with `voucher_lines_required` or `voucher_container_not_eligible` (400). */
export function confirmStockVoucher(id: string) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}/confirm`, { method: 'POST' })
}

/** Codes for pre-printed container labels; no container exists until a label is scanned with a product. */
export function issueContainerLabels(count: number) {
  return apiRequest<{ codes: string[]; issuedAt: string }>('/api/warehouse/container-labels', { method: 'POST', body: JSON.stringify({ count }) })
}

/** Only a DRAFT can be cancelled; a CONFIRMED voucher is closed short instead. */
export function cancelStockVoucher(id: string) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}/cancel`, { method: 'POST' })
}

/**
 * Stops waiting for the Containers of a CONFIRMED voucher that are not done: their lines close and they leave the
 * voucher. COMPLETED when at least one line is done, CANCELLED otherwise. 409 `voucher_container_in_transport` /
 * `voucher_container_in_transit` while one is still moving or recorded on a robot.
 */
export function closeStockVoucherShort(id: string, reason: string) {
  return apiRequest<StockVoucherDetail>(`/api/warehouse/stock-vouchers/${id}/close-short`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

/** WH-01: names the shelf of an IN_TRANSIT or HOLD Container. 409 `container_in_active_transport` while a request moves it. */
export function recoverContainer(id: string, body: { storageLocationId: string; levelNo: number; note?: string }) {
  return apiRequest<unknown>(`/api/warehouse/containers/${id}/recover`, { method: 'POST', body: JSON.stringify(body) })
}

export interface PutAwayResult {
  stored: number
  storageLocationCode: string
  /** `remaining`: containers of the voucher still waiting to be put away. */
  vouchers: { id: string; code: string; status: string; done: number; total: number; remaining: number }[]
}

/**
 * Admin: puts received containers on a shelf by hand, without a robot. Each must be CREATED on a CONFIRMED inbound
 * voucher and on no active request; they count as done on it. All of them or none.
 */
export function putAwayContainers(body: { containerIds: string[]; storageLocationId: string; note?: string }) {
  return apiRequest<PutAwayResult>('/api/warehouse/containers/put-away', { method: 'POST', body: JSON.stringify(body) })
}

/** FL-03: measured weight and size. A field left null means not known. */
export interface ContainerPhysical {
  weightKg: number | null
  lengthM: number | null
  widthM: number | null
}

export function getContainerPhysical(id: string) {
  return apiRequest<ContainerPhysical>(`/api/warehouse/containers/${id}/physical`)
}

export function setContainerPhysical(id: string, body: ContainerPhysical) {
  return apiRequest<ContainerPhysical>(`/api/warehouse/containers/${id}/physical`, { method: 'PUT', body: JSON.stringify(body) })
}

export function listStorageLocations(params: { warehouseId: string; activeOnly?: boolean }) {
  const query = new URLSearchParams()
  query.set('warehouseId', params.warehouseId)
  if (params.activeOnly !== undefined) query.set('activeOnly', String(params.activeOnly))
  return apiFetch<ListStorageLocationsResponse>(`/api/warehouse/storage-locations?${query}`)
}
