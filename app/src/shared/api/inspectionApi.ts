import { apiFetch } from './client';
import { getIssue, uploadIssuePhoto } from './operationsApi';
import type { IssuePhotoStage } from './operationsApi';
import { ApiError } from './client';
import type { IssuePhotoMimeType } from '../../features/safety/issuePhotoData';
import type { IssueReportResponse } from '../types/contracts';

export type InspectionCaseStatus = 'AWAITING_REPORT' | 'AWAITING_APPROVAL' | 'CLEARED' | 'MOVING' | 'CLOSED';
export type InspectionCaseAction = 'REPORT' | 'APPROVE' | 'REJECT' | 'HAND_CARRY' | 'REDELIVER';

/** A container that failed the quality inspection, from there to its shelf, its gate, or out of the stock. */
export interface InspectionCase {
  id: string;
  status: InspectionCaseStatus;
  transportRequestId: string;
  requestCode: string;
  requestStatus: string;
  containerId: string;
  barcode: string | null;
  contentsQuantity: number | null;
  jobId: string;
  jobNo: string;
  warehouseId: string;
  endpointId: string | null;
  endpointCode: string | null;
  /** Null for a moment after the failure, until its issue exists. */
  issueId: string | null;
  beforePhotos: number;
  afterPhotos: number;
  defects: string[];
  failureNote: string;
  failedByName: string | null;
  failedAt: string;
  allowedDispositions: string[];
  disposition: string | null;
  goodQuantity: number | null;
  reportNote: string | null;
  reportedByName: string | null;
  reportedAt: string | null;
  approvalRequired: boolean;
  decidedByName: string | null;
  decidedAt: string | null;
  rejectionReason: string | null;
  /** The request wanted it on a shelf (inbound); false: at an outbound gate. */
  originalIsShelf: boolean;
  originalStorageLocationCode: string | null;
  originalEndpointCode: string | null;
  destinationCode: string | null;
  redeliveryJobId: string | null;
  redeliveryJobNo: string | null;
  outcome: string | null;
  closedAt: string | null;
  /** The request was cancelled: it may only go to a shelf. */
  shelfOnly: boolean;
  /** What the signed-in person may do now. */
  actions: InspectionCaseAction[];
  version: number;
}

/** The case of a container as its request shows it on its line. */
export interface InspectionCaseSummary {
  id: string;
  status: InspectionCaseStatus;
  issueId: string | null;
  disposition: string | null;
  outcome: string | null;
  redeliveryJobId: string | null;
  redeliveryJobNo: string | null;
}

const BASE = '/api/transportation/inspection-cases';

export interface InspectionCaseQuery {
  status?: InspectionCaseStatus | 'OPEN' | 'ALL';
  transportRequestId?: string;
  containerId?: string;
  take?: number;
}

export async function listInspectionCases(filter: InspectionCaseQuery = {}, signal?: AbortSignal) {
  const query = new URLSearchParams();
  if (filter.status) query.set('status', filter.status);
  if (filter.transportRequestId) query.set('transportRequestId', filter.transportRequestId);
  if (filter.containerId) query.set('containerId', filter.containerId);
  query.set('take', String(filter.take ?? 100));
  const data = await apiFetch<{ total: number; items: InspectionCase[] }>(`${BASE}?${query}`, { signal });
  if (!data || !Array.isArray(data.items)) {
    throw new ApiError(502, 'inspection_case_list_invalid', 'Could not read the inspection cases from the server.');
  }
  return data;
}

export function getInspectionCase(id: string, signal?: AbortSignal) {
  return apiFetch<InspectionCase>(`${BASE}/${encodeURIComponent(id)}`, { signal });
}

const post = <T>(path: string, body: unknown) =>
  apiFetch<T>(`${BASE}/${path}`, { method: 'POST', body: JSON.stringify(body) });

export interface InspectionReportBody {
  disposition: string;
  note: string;
  goodQuantity?: number;
  scannedBarcode?: string;
}

/** 409 `inspection_photo_before_missing` / `inspection_photo_after_missing` until both photos are there. */
export const reportInspectionCase = (id: string, body: InspectionReportBody) => post<InspectionCase>(`${id}/report`, body);
export const approveInspectionCase = (id: string) => post<InspectionCase>(`${id}/approve`, {});
export const rejectInspectionCase = (id: string, reason: string) => post<InspectionCase>(`${id}/reject`, { reason });

export const handCarryInspectionCase = (
  id: string,
  body: { storageLocationId: string; levelNo: number; scannedBarcode: string },
) => post<InspectionCase>(`${id}/hand-carry`, body);

export interface RedeliverBody {
  caseIds: string[];
  destination: 'ORIGINAL' | 'SHELF';
  storageLocationId?: string;
  levelNo?: number;
}

/** A new Job of the same request fetches these containers (of one request) at the inspection point. */
export const redeliverInspectionCases = (body: RedeliverBody) => post<InspectionCase[]>('redeliver', body);

export interface PickedPhoto { photoId: string; bytes: Uint8Array; mimeType: IssuePhotoMimeType; uri: string }

/** Sends one photo to the issue of a case. The photo id is kept, so a retry never adds it twice. */
export async function uploadInspectionPhoto(issueId: string, photo: PickedPhoto, stage: IssuePhotoStage): Promise<IssueReportResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const { version } = await getIssue(issueId);
    try {
      return await uploadIssuePhoto(issueId, photo.photoId, version, photo.bytes, photo.mimeType, stage);
    } catch (failure) {
      // Someone else changed the issue in between: read it again.
      if (attempt >= 2 || !(failure instanceof ApiError) || failure.status !== 409) throw failure;
    }
  }
}

/** The open case of a container, waited for a little: it is written right after the failed result. */
export async function findOpenInspectionCase(
  containerId: string,
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  tries = 6,
): Promise<InspectionCase | null> {
  let found: InspectionCase | null = null;
  for (let i = 0; i < tries; i += 1) {
    if (i > 0) await wait(1000);
    try {
      found = (await listInspectionCases({ status: 'OPEN', containerId, take: 1 })).items[0] ?? null;
    } catch {
      // Transient network hiccup during polling: keep retrying the remaining attempts.
      continue;
    }
    if (found?.issueId) return found;
  }
  return found;
}
