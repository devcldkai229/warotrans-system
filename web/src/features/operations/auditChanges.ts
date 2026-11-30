import type { AuditLogEntry } from '@/shared/api/operations'
import { jsonText } from '@/shared/lib/format'

/** One changed field: its value before and after the action (missing on one side when added or removed). */
export interface AuditFieldChange {
  key: string
  before: unknown
  after: unknown
  hasBefore: boolean
  hasAfter: boolean
}

export function auditFieldChanges(entry: Pick<AuditLogEntry, 'before' | 'after'>): AuditFieldChange[] {
  const keys = new Set([...Object.keys(entry.before ?? {}), ...Object.keys(entry.after ?? {})])
  return [...keys].map((key) => ({
    key,
    before: entry.before?.[key],
    after: entry.after?.[key],
    hasBefore: entry.before != null && key in entry.before,
    hasAfter: entry.after != null && key in entry.after,
  }))
}

/** "status: "A" → "B" · battery: 87" for the one-line summary of the table. */
export function auditChangeSummary(entry: Pick<AuditLogEntry, 'before' | 'after'>): string {
  return auditFieldChanges(entry)
    .map((c) =>
      !c.hasBefore
        ? `${c.key}: ${jsonText(c.after)}`
        : `${c.key}: ${jsonText(c.before)} → ${c.hasAfter && c.after !== undefined ? jsonText(c.after) : '—'}`,
    )
    .join(' · ')
}
