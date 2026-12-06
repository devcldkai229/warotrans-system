import type { TransportRequestListDetail } from '../../shared/api/transportApi';
import type { RequestInputField } from '../../shared/api/workflowApi';
import type { PlaceDirectory } from '../../shared/places/placeDirectory';
import { formatPlaceDisplayName } from '../jobs/jobData';
import { transportRequestProgress } from './transportRequestData';

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const VI_MONTHS = [
  'Thg 1', 'Thg 2', 'Thg 3', 'Thg 4', 'Thg 5', 'Thg 6',
  'Thg 7', 'Thg 8', 'Thg 9', 'Thg 10', 'Thg 11', 'Thg 12',
] as const;

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatWorkflowDisplayName(
  workflowName?: string | null,
  workflowCode?: string | null,
): string {
  const raw = workflowName?.trim() || workflowCode?.trim() || 'Transport Movement';
  const base = raw.split('(')[0].trim() || raw;
  if (/[A-Z]/.test(base) && !/[a-z]/.test(base)) {
    return base
      .replace(/[_-]+/g, ' ')
      .toLowerCase()
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }
  return base;
}

export function formatDispatchTimestamp(
  iso: string | null | undefined,
  now: Date = new Date(),
  language: 'en' | 'vi' = 'en',
): string {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';

  const date = new Date(parsed);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const clock = `${hh}:${mm}`;

  const todayKey = localDayKey(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayKey = localDayKey(yesterday);
  const targetKey = localDayKey(date);

  if (targetKey === todayKey) {
    return clock;
  }
  if (targetKey === yesterdayKey) {
    return language === 'vi' ? `Hôm qua · ${clock}` : `Yesterday · ${clock}`;
  }

  const day = date.getDate();
  const monthLabel = language === 'vi' ? VI_MONTHS[date.getMonth()] : EN_MONTHS[date.getMonth()];
  if (date.getFullYear() === now.getFullYear()) {
    return `${day} ${monthLabel} · ${clock}`;
  }
  return language === 'vi'
    ? `${day} ${monthLabel}, ${date.getFullYear()}`
    : `${day} ${monthLabel} ${date.getFullYear()}`;
}

export function formatDispatchRoute(
  details: ReadonlyArray<
    Pick<
      TransportRequestListDetail,
      'sourceEndpointCode' | 'sourceEndpointId' | 'destinationEndpointCode' | 'destinationEndpointId'
    >
  >,
  places: Pick<PlaceDirectory, 'name'>,
): { source: string; destination: string } {
  const sourceKeys = [
    ...new Set(details.map((d) => d.sourceEndpointCode || d.sourceEndpointId).filter(Boolean)),
  ];
  const destKeys = [
    ...new Set(details.map((d) => d.destinationEndpointCode || d.destinationEndpointId).filter(Boolean)),
  ];

  const formatSide = (keys: string[], fallback: string) => {
    if (!keys.length) return fallback;
    const base = formatPlaceDisplayName(places, keys[0], fallback);
    return keys.length > 1 ? `${base} (+${keys.length - 1})` : base;
  };

  return {
    source: formatSide(sourceKeys, 'Pickup'),
    destination: formatSide(destKeys, 'Drop-off'),
  };
}

export function formatDispatchContainerSummary(
  details: ReadonlyArray<Pick<TransportRequestListDetail, 'containerBarcode' | 'containerId' | 'status'>>,
  requestStatus: string,
): { label: string; total: number; completed: number; showProgress: boolean } {
  const progress = transportRequestProgress(details);
  const firstCode = details[0]?.containerBarcode || details[0]?.containerId || 'Container';
  const label = details.length > 1 ? `${firstCode} (+${details.length - 1})` : firstCode;
  const showProgress =
    progress.total > 1 &&
    ((progress.completed > 0 && progress.completed < progress.total) ||
      requestStatus === 'IN_PROGRESS' ||
      requestStatus === 'PARTIALLY_COMPLETED');

  return {
    label,
    total: progress.total,
    completed: progress.completed,
    showProgress,
  };
}

export function formatPlaceLabel(name: string | null | undefined, fallback = ''): string {
  if (!name || !name.trim()) return fallback;
  const trimmed = name.trim();
  if (/[A-Z]/.test(trimmed) && !/[a-z]/.test(trimmed)) {
    return trimmed
      .replace(/^EP[-_\s]+/i, '')
      .replace(/_/g, ' ')
      .replace(/[A-Za-z]{3,}/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
  }
  return trimmed;
}

export function staffInputDefaults(fields: RequestInputField[], values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(fields.flatMap(field => {
    const value = values[field.key];
    return ['string', 'boolean', 'number'].includes(typeof value) ? [[field.key, String(value)]] : [];
  }));
}

/** Request progress alone does not identify a waiting handover or recovery job. */
export function requestStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    SUBMITTED: 'Submitted', QUEUED: 'Queued', IN_PROGRESS: 'In Progress',
    PARTIALLY_COMPLETED: 'Partially Completed', COMPLETED: 'Completed',
    CANCELLING: 'Cancelling', CANCELLED: 'Cancelled', REJECTED: 'Rejected', FAILED: 'Failed',
  };
  return labels[status] || status;
}

/** Parse only the staff fields declared by the selected server workflow. */
export function parseStaffInputs(fields: RequestInputField[], values: Record<string, string>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const value = (values[field.key] || '').trim();
    if (!value) {
      if (field.required) {
        // A yes/no question is answered, not filled in: ask for the choice (e.g. "Check Quality?").
        if (field.dataType === 'BOOLEAN') throw new Error(`Choose Yes or No for: ${field.label || field.key}`);
        throw new Error(`${field.label || field.key} is required.`);
      }
      continue;
    }
    switch (field.dataType) {
      case 'INTEGER':
      case 'DECIMAL': {
        const number = Number(value);
        if (!Number.isFinite(number) || (field.dataType === 'INTEGER' && !Number.isInteger(number))) {
          throw new Error(`${field.label} must be a valid ${field.dataType.toLowerCase()}.`);
        }
        result[field.key] = number;
        break;
      }
      case 'BOOLEAN':
        if (!['true', 'false'].includes(value.toLowerCase())) throw new Error(`${field.label} must be true or false.`);
        result[field.key] = value.toLowerCase() === 'true';
        break;
      case 'UUID':
        if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value) || /^0{8}(?:-0{4}){3}-0{12}$/.test(value)) {
          throw new Error(`${field.label} must be a valid ID.`);
        }
        result[field.key] = value;
        break;
      case 'DATETIME':
        if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`${field.label} must be an ISO date and time.`);
        result[field.key] = new Date(value).toISOString();
        break;
      case 'STRING': result[field.key] = value; break;
      default: throw new Error(`The server field type ${field.dataType} is not supported.`);
    }
  }
  return result;
}
