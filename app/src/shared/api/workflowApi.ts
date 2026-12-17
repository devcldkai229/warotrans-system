import { apiFetch } from './client';
import { normalizeWorkflowDisplayName } from './warehouseApi';

export interface RequestInputField {
  key: string;
  dataType: 'STRING' | 'INTEGER' | 'DECIMAL' | 'BOOLEAN' | 'UUID' | 'DATETIME' | string;
  required: boolean;
  label: string;
  description: string | null;
}

export interface WorkflowRequestInputSchema {
  workflowId: string;
  workflowInputs: RequestInputField[];
  movementInputs: RequestInputField[];
  fixedPickupEndpointId?: string | null;
  fixedDropoffEndpointId?: string | null;
}

export interface WorkflowListItem {
  id: string;
  code: string;
  name: string;
  versionNo?: number;
  version?: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED' | string;
  description?: string | null;
  staffVisible?: boolean;
  createdAt?: string;
  publishedAt?: string | null;
  updatedAt?: string;
}

export interface ListWorkflowsResponse {
  items: WorkflowListItem[];
  total: number;
}

export interface WorkflowDetail {
  id: string;
  code: string;
  name: string;
  versionNo?: number;
  version?: number;
  status: string;
  description?: string | null;
  staffVisible?: boolean;
  variables: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  createdAt: string;
  publishedAt?: string | null;
  updatedAt?: string;
}

export async function listPublishedWorkflows(params?: { code?: string }) {
  const query = new URLSearchParams();
  query.set('status', 'PUBLISHED');
  if (params?.code) query.set('code', params.code);
  const qs = query.toString();
  const res = await apiFetch<ListWorkflowsResponse>(
    `/api/workflow-execution/workflows${qs ? `?${qs}` : ''}`,
  );
  if (res?.items) {
    return {
      ...res,
      items: res.items.map((w) => ({
        ...w,
        name: normalizeWorkflowDisplayName(w.code, w.name),
      })),
    };
  }
  return res;
}

export async function getWorkflow(id: string) {
  const res = await apiFetch<WorkflowDetail>(`/api/workflow-execution/workflows/${id}`);
  return res ? { ...res, name: normalizeWorkflowDisplayName(res.code, res.name) } : res;
}

export function getWorkflowRequestInputSchema(id: string, mapVersionId?: string | null) {
  const query = mapVersionId ? `?mapVersionId=${encodeURIComponent(mapVersionId)}` : '';
  return apiFetch<WorkflowRequestInputSchema>(
    `/api/workflow-execution/workflows/${id}/request-input-schema${query}`,
  );
}
