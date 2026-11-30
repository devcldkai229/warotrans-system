import { describe, expect, it } from 'vitest'
import type { WorkflowListItem, WorkflowStatus } from '@/shared/api/types'
import { groupWorkflowVersions } from './workflowVersions'

const wf = (code: string, versionNo: number, status: WorkflowStatus): WorkflowListItem => ({
  id: `${code}-${versionNo}`, code, versionNo, name: code, status, createdAt: '2026-11-30T00:00:00Z',
})

describe('groupWorkflowVersions', () => {
  it('keeps the published version and its draft in front, older versions apart', () => {
    const groups = groupWorkflowVersions([
      wf('INBOUND', 2, 'ARCHIVED'), wf('INBOUND', 4, 'PUBLISHED'), wf('INBOUND', 3, 'ARCHIVED'), wf('INBOUND', 5, 'DRAFT'),
      wf('CHARGE', 1, 'PUBLISHED'),
    ])
    expect(groups.current.map((w) => w.id)).toEqual(['CHARGE-1', 'INBOUND-5', 'INBOUND-4'])
    expect(groups.archived.map((w) => w.id)).toEqual(['INBOUND-3', 'INBOUND-2'])
    expect(groups.codes).toBe(2)
  })

  it('shows the newest version of a code whose versions are all archived', () => {
    const groups = groupWorkflowVersions([wf('OLD', 1, 'ARCHIVED'), wf('OLD', 2, 'ARCHIVED')])
    expect(groups.current.map((w) => w.id)).toEqual(['OLD-2'])
    expect(groups.archived.map((w) => w.id)).toEqual(['OLD-1'])
  })
})
