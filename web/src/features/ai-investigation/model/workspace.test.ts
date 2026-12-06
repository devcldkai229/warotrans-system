import { describe, expect, it } from 'vitest'
import type { CaseView, StateDiagramSpec } from '@/shared/api/ai'
import { isoMs } from './labels'
import { buildStory, finalStates, isStale, shortEntity, statePath } from './workspace'

const item = (id: string, at: string, summary = id) => ({ id, kind: 'COMMAND', at, source: 'host', summary, robot: 'RBT-002', subject: null, attributes: {}, untrusted_text: null })

function view(overrides: Partial<CaseView['result']> = {}, sha = 'a'): CaseView {
  return {
    case: { id: 'c', fingerprint: 'f', title: 'x', group: 'B_NAVIGATION_TRAFFIC', severity: 'S3_FUNCTIONAL', status: 'DIAGNOSED', loopStage: 'DIAGNOSE', robots: ['RBT-002'], subjects: [], detector_codes: [], occurrences: 1, issue_report_id: null, version: 1, created_at: '', updated_at: '', window_from: null, window_to: null },
    loopStages: [],
    availableActions: [],
    result: {
      run_id: 'r', status: 'OK', manifest_sha256: 'a', detectors: [], investigation: null, diagnosis: null, resolution: null, visualizations: [], issues: [], cost_usd: 0, tokens: 0, seconds: 0,
      ...overrides,
    },
    runs: [],
    chat: [],
    evidence: { items: [item('e1', '2026-12-05T05:02:10Z'), item('e2', '2026-12-05T05:02:29Z', 'plan refused'), item('e3', '2026-12-05T05:02:40Z', 'goal cancelled')], series: [], windowFrom: '2026-12-05T05:02:00Z', windowTo: '2026-12-05T05:03:00Z', robots: [], missing: [], clockQuality: 'GOOD', manifestSha256: sha },
  }
}

describe('incident workspace model', () => {
  it('shortens UUIDs and long hex ids but keeps codes', () => {
    expect(shortEntity('Job 3f2a9c1e-1234-4abc-8def-0123456789ab')).toBe('Job 3f2a9c…')
    expect(shortEntity('RBT-002 gate')).toBe('RBT-002 gate')
  })

  it('tells the story in time order: onset, rules, facts, then cited evidence not told yet', () => {
    const story = buildStory(view({
      detectors: [
        { code: 'ROBOT_QUARANTINED', title: 'Traffic quarantined a robot', group: 'B', subsystem: 's', severity: 'S3', start: '2026-12-05T05:02:29Z', end: '2026-12-05T05:02:50Z', robots: ['RBT-002'], evidence_ids: ['e2'], detail: '' },
        { code: 'ROBOT_QUARANTINED', title: 'Traffic quarantined a robot', group: 'B', subsystem: 's', severity: 'S3', start: '2026-12-05T05:02:29Z', end: '2026-12-05T05:02:50Z', robots: ['RBT-002'], evidence_ids: ['e2'], detail: '' },
      ],
      investigation: { is_anomalous: true, anomaly: 'a', onset_at: '2026-12-05T05:02:10Z', onset_evidence_ids: ['e1'], onset_description: 'starts', facts: [{ claim: 'goal cancelled', evidence_ids: ['e3'] }], missing_evidence: [], ordering_notes: '' },
      diagnosis: { hypotheses: [{ id: 'h', rank: 1, title: 'h', group: 'B', subsystem: 's', mechanism: '', supports: ['e1', 'e2', 'e3', 'unknown'], refutes: [], unknowns: [], test_to_confirm: '' }], severity: 'S3', owner: 'DEVELOPER', needs_more_evidence: false, reasoning_summary: '' },
    }))
    expect(story.map((e) => e.kind)).toEqual(['ONSET', 'RULE', 'OBSERVED'])   // duplicate rule once; evidence already told
    expect(story[2].at).toBe('2026-12-05T05:02:40Z')
  })

  it('draws the path actually taken and the untaken next states as options, never as a chain', () => {
    const spec: StateDiagramSpec = {
      kind: 'STATE_DIAGRAM', title: 'Job', entity: 'Job 1', current_state: 'PAUSED', states: [],
      transitions: [
        { source: 'RUNNING', target: 'PAUSED', observed: true, expected: true, evidence_ids: ['e2'] },
        { source: 'PAUSED', target: 'COMPLETED', observed: false, expected: true, evidence_ids: [] },
        { source: 'PAUSED', target: 'CANCELLED', observed: false, expected: true, evidence_ids: [] },
        { source: 'CANCELLED', target: 'PARTIALLY_COMPLETED', observed: false, expected: true, evidence_ids: [] },
      ],
    }
    const { path, possible } = statePath(spec)
    expect(path.map((p) => p.state)).toEqual(['RUNNING', 'PAUSED'])
    expect(possible.get('PAUSED')).toEqual(['COMPLETED', 'CANCELLED'])
    expect(possible.get('CANCELLED')).toEqual(['PARTIALLY_COMPLETED'])   // shown only if CANCELLED is on the path
  })

  it('marks an analysis stale when the case now holds another evidence snapshot', () => {
    expect(isStale(view({}, 'a'))).toBe(false)
    expect(isStale(view({}, 'b'))).toBe(true)
  })

  it('takes the last state of every lane as the impact at the window end', () => {
    expect(finalStates({ kind: 'STATE_TIMELINE', title: '', markers: [], lanes: [{ name: 'RBT-002', segments: [
      { start: '2026-12-05T05:02:00Z', end: '2026-12-05T05:02:29Z', state: 'ONLINE', evidence_ids: [] },
      { start: '2026-12-05T05:02:29Z', end: '2026-12-05T05:03:00Z', state: 'QUARANTINED', evidence_ids: [] },
    ] }] })).toEqual([{ lane: 'RBT-002', state: 'QUARANTINED', since: '2026-12-05T05:02:29Z' }])
  })

  it('reads a time without a zone as UTC, like every evidence time', () => {
    expect(isoMs('2026-12-05T05:02:29')).toBe(Date.parse('2026-12-05T05:02:29Z'))
    expect(isoMs('2026-12-05T05:02:29.1Z')).toBe(Date.parse('2026-12-05T05:02:29.1Z'))
    expect(isoMs('2026-12-05T12:02:29+07:00')).toBe(Date.parse('2026-12-05T05:02:29Z'))
  })
})
