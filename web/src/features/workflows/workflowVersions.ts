import type { WorkflowListItem } from '@/shared/api/types'

export interface WorkflowVersionGroups {
  /** Per code: the PUBLISHED version and a DRAFT if there is one, in code order. */
  current: WorkflowListItem[]
  /** Versions a newer one replaced, newest first within each code. */
  archived: WorkflowListItem[]
  /** Distinct workflow codes. */
  codes: number
}

/**
 * The list shows what is in use: one PUBLISHED version per code and its DRAFT. Older versions (ARCHIVED) are kept apart.
 * A code whose versions are all archived still shows its newest one, so it does not disappear from the list.
 */
export function groupWorkflowVersions(items: WorkflowListItem[]): WorkflowVersionGroups {
  const byCode = new Map<string, WorkflowListItem[]>()
  for (const item of items) byCode.set(item.code, [...(byCode.get(item.code) ?? []), item])

  const current: WorkflowListItem[] = []
  const archived: WorkflowListItem[] = []
  for (const code of [...byCode.keys()].sort()) {
    const versions = [...byCode.get(code)!].sort((a, b) => b.versionNo - a.versionNo)
    const live = versions.filter((v) => v.status !== 'ARCHIVED')
    const old = versions.filter((v) => v.status === 'ARCHIVED')
    if (live.length === 0 && old.length > 0) {
      current.push(old[0])
      archived.push(...old.slice(1))
    } else {
      current.push(...live)
      archived.push(...old)
    }
  }

  return { current, archived, codes: byCode.size }
}
