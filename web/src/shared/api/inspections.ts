import { apiRequest, apiResponse } from './client'
import { getIssue, type ContainerOutcome, type Issue } from './operations'

export type InspectionCaseStatus = 'AWAITING_REPORT' | 'AWAITING_APPROVAL' | 'CLEARED' | 'MOVING' | 'CLOSED'
export type InspectionCaseAction = 'REPORT' | 'APPROVE' | 'REJECT' | 'HAND_CARRY' | 'REDELIVER'
export type PhotoStage = 'BEFORE' | 'AFTER'

/** A container that failed the quality inspection, from there to its shelf, its gate, or out of the stock. */
export interface InspectionCase {
  id: string
  status: InspectionCaseStatus
  transportRequestId: string
  requestCode: string
  requestStatus: string
  containerId: string
  barcode: string | null
  contentsQuantity: number | null
  jobId: string
  jobNo: string
  warehouseId: string
  endpointId: string | null
  endpointCode: string | null
  issueId: string | null
  beforePhotos: number
  afterPhotos: number
  defects: string[]
  failureNote: string
  failedByName: string | null
  failedAt: string
  allowedDispositions: string[]
  disposition: string | null
  goodQuantity: number | null
  reportNote: string | null
  reportedByName: string | null
  reportedAt: string | null
  approvalRequired: boolean
  decidedByName: string | null
  decidedAt: string | null
  rejectionReason: string | null
  /** The request wanted it on a shelf (inbound); false: at an outbound gate. */
  originalIsShelf: boolean
  originalStorageLocationCode: string | null
  originalEndpointCode: string | null
  destinationCode: string | null
  redeliveryJobId: string | null
  redeliveryJobNo: string | null
  outcome: string | null
  closedAt: string | null
  /** The request was cancelled: it may only go to a shelf. */
  shelfOnly: boolean
  /** What the signed-in person may do now. */
  actions: InspectionCaseAction[]
  version: number
}

/** The case of a container as its request shows it on its line. */
export interface InspectionCaseSummary {
  id: string
  status: InspectionCaseStatus
  issueId: string | null
  disposition: string | null
  outcome: string | null
  redeliveryJobId: string | null
  redeliveryJobNo: string | null
}

const BASE = '/api/transportation/inspection-cases'

export interface InspectionCaseQuery {
  status?: InspectionCaseStatus | 'OPEN' | 'ALL'
  transportRequestId?: string
  issueId?: string
  take?: number
  skip?: number
}

export function listInspectionCases(params: InspectionCaseQuery = {}) {
  const query = new URLSearchParams()
  if (params.status) query.set('status', params.status)
  if (params.transportRequestId) query.set('transportRequestId', params.transportRequestId)
  if (params.issueId) query.set('issueId', params.issueId)
  query.set('take', String(params.take ?? 50))
  if (params.skip) query.set('skip', String(params.skip))
  return apiRequest<{ total: number; items: InspectionCase[] }>(`${BASE}?${query}`)
}

export function getInspectionCase(id: string) {
  return apiRequest<InspectionCase>(`${BASE}/${id}`)
}

const post = <T>(path: string, body?: unknown) =>
  apiRequest<T>(`${BASE}/${path}`, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })

export interface InspectionReport {
  disposition: ContainerOutcome
  note: string
  goodQuantity?: number
  scannedBarcode?: string
}

/** 409 `inspection_photo_before_missing` / `inspection_photo_after_missing` until both photos are there. */
export const reportInspectionCase = (id: string, body: InspectionReport) => post<InspectionCase>(`${id}/report`, body)
export const approveInspectionCase = (id: string) => post<InspectionCase>(`${id}/approve`)
export const rejectInspectionCase = (id: string, reason: string) => post<InspectionCase>(`${id}/reject`, { reason })

export function handCarryInspectionCase(id: string, body: { storageLocationId: string; levelNo: number; scannedBarcode: string }) {
  return post<InspectionCase>(`${id}/hand-carry`, body)
}

export interface RedeliverBody {
  caseIds: string[]
  destination: 'ORIGINAL' | 'SHELF'
  storageLocationId?: string
  levelNo?: number
}

/** A new Job of the same request fetches these containers (of one request) at the inspection point. */
export const redeliverInspectionCases = (body: RedeliverBody) => post<InspectionCase[]>('redeliver', body)

const MAX_PHOTO_BYTES = 2 * 1024 * 1024
const MAX_PHOTO_SIDE = 1600

/** A phone photo is several MB: scaled down to a JPEG the server takes. */
async function toJpeg(file: File): Promise<Blob> {
  if (file.type === 'image/jpeg' && file.size <= MAX_PHOTO_BYTES) return file
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return await new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The photo could not be read.'))), 'image/jpeg', 0.82),
  )
}

export async function uploadIssuePhoto(issueId: string, file: File, stage?: PhotoStage): Promise<Issue> {
  const photo = await toJpeg(file)
  const { version } = await getIssue(issueId)
  const query = new URLSearchParams({ photoId: crypto.randomUUID(), expectedVersion: String(version) })
  if (stage) query.set('stage', stage)
  return apiRequest<Issue>(`/api/operations/issues/${issueId}/evidence/photos?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: photo,
  })
}

/** An issue photo needs the sign-in, so an `<img src>` cannot load it by itself. */
export async function fetchIssuePhoto(uri: string): Promise<Blob> {
  return (await apiResponse(uri)).blob()
}
