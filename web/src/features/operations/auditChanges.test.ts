import { describe, expect, it } from 'vitest'
import { auditChangeSummary, auditFieldChanges } from './auditChanges'

describe('audit entry changes', () => {
  it('lists every field before and after, a removed one with a dash instead of "undefined"', () => {
    const entry = {
      before: { status: 'CHARGING', chargingSince: '2026-11-30T14:42:34Z' },
      after: { status: 'AVAILABLE', batteryPercent: 87 },
    }
    expect(auditFieldChanges(entry).map((c) => [c.key, c.hasBefore, c.hasAfter])).toEqual([
      ['status', true, true],
      ['chargingSince', true, false],
      ['batteryPercent', false, true],
    ])
    const summary = auditChangeSummary(entry)
    expect(summary).toContain('status: "CHARGING" → "AVAILABLE"')
    expect(summary).toContain('batteryPercent: 87')
    expect(summary).not.toContain('undefined')
  })

  it('is empty when nothing was recorded', () => {
    expect(auditChangeSummary({ before: null, after: null })).toBe('')
  })
})
