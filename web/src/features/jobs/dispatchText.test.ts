import { describe, expect, it } from 'vitest'
import type { DispatchCandidate, DispatchDecision } from '@/shared/api/contracts'
import { blockingReasonText, decisionSourceText, distanceText, explainDecision, isWaitable, outcomeText } from './dispatchText'

const candidate = (over: Partial<DispatchCandidate>): DispatchCandidate => ({
  robotId: 'r1', robotCode: 'RBT-001', eligible: true, reasons: [], overridable: false, batteryPercent: 80,
  batteryState: 'OK', distanceMeters: 2.9, idleSeconds: 600, score: 3.1, status: 'AVAILABLE', isOnline: true, ...over,
})

const decision = (over: Partial<DispatchDecision>): DispatchDecision => ({
  id: 'd', jobId: 'j', selectedRobotId: 'r2', type: 'SELECTED', trigger: 'START', actorId: null, overrideReason: null,
  createdAt: '2026-11-30T10:00:00Z',
  candidates: [candidate({ robotId: 'r1', robotCode: 'RBT-001' }), candidate({ robotId: 'r2', robotCode: 'RBT-002' })],
  ...over,
})

describe('dispatch texts', () => {
  it('says who chose: the system, or a person who named the robot', () => {
    expect(decisionSourceText({ source: 'SYSTEM', actorId: null })).toBe('Chosen by the system')
    expect(decisionSourceText({ source: 'OPERATOR', actorId: 'a' })).toBe('Named by a person')
  })

  it('explains a robot that is not the lowest score by the work the lower one went to', () => {
    const text = explainDecision(decision({
      explanation: {
        code: 'BATCH',
        params: { lowerRobot: 'RBT-001', lowerScore: '3', chosenScore: '3.1', otherJob: 'J-2', otherScore: '1', total: '4.1', alternativeTotal: '8' },
      },
    }))
    expect(text).toContain('RBT-001')
    expect(text).toContain('J-2')
    expect(text).toContain('4.1')
    expect(text).toContain('8')
  })

  it('explains the next trip of the same request', () => {
    expect(explainDecision(decision({ explanation: { code: 'SAME_REQUEST', params: { previousJob: 'J-1' } } })))
      .toBe('RBT-002 had just delivered J-1 of the same request, so it takes the next trip.')
  })

  it('marks a straight-line distance as such', () => {
    expect(distanceText({ distanceMeters: 3.1, distanceKind: 'STRAIGHT' })).toBe('≈ 3.10 m (straight line)')
    expect(distanceText({ distanceMeters: 2.9, distanceKind: 'PATH' })).toBe('2.90 m')
    expect(distanceText({ distanceMeters: null, distanceKind: null })).toBe('—')
  })

  it('tells what became of each robot', () => {
    expect(outcomeText(candidate({ outcome: 'ASSIGNED_TO_OTHER', outcomeRef: 'J-2' }))).toBe('Went to J-2')
    expect(outcomeText(candidate({ outcome: 'REFUSED_AT_START', outcomeDetail: 'robot_localization_verifying' })))
      .toBe('Refused at the start: Confirming its pose after a restart')
  })

  it('a robot only busy for now may be named and waited for', () => {
    expect(isWaitable({ eligible: false, reasons: ['robot_busy'] })).toBe(true)
    expect(isWaitable({ eligible: false, reasons: ['robot_busy', 'battery_low'] })).toBe(false)
    expect(isWaitable({ eligible: true, reasons: [] })).toBe(false)
  })

  it('words why a queued Job waits', () => {
    expect(blockingReasonText('waits_for_robot: RBT-001 (robot_busy)')).toBe('Waits for the named robot RBT-001 (Running another job)')
    expect(blockingReasonText('robots_taken: RBT-001 → J-2')).toBe('The robots went to other work: RBT-001 → J-2')
    expect(blockingReasonText('no_robot_available: RBT-001 robot_offline')).toBe('No robot can take it now: RBT-001 Offline')
  })
})
