import { describe, expect, it } from 'vitest'
import type { JobRecovery } from '@/shared/api/jobs'
import { actionState, BROKEN_PARTS, matchScan, reasonText, recoverySteps, scansOf } from './recoveryModel'

const base: JobRecovery = {
  id: 'case', jobId: 'job', status: 'OPEN', reason: 'robot_offline', fromRobotId: 'a', toRobotId: null, recoveryEndpointId: null,
  containerIds: ['c1', 'c2'], robotArrived: false, confirmedBy: null, confirmedAt: null, note: null, createdAt: '2026-11-26T03:00:00Z',
  resolvedAt: null, claimedBy: null, version: 2,
  containers: [
    { containerId: 'c1', barcode: 'BC-0001', holderType: 'ROBOT', holderId: 'a' },
    { containerId: 'c2', barcode: null, holderType: 'STAFF', holderId: 'u' },
  ],
  availableActions: [
    { action: 'OVERRIDE_ROBOT', allowed: false, reason: 'recovery_source_not_secured' },
    { action: 'ASSESS', allowed: true, reason: null },
  ],
  buttonArmed: false, confirmedByRobotId: null, phase: 'ASSESSMENT_REQUIRED', recoveryMode: null, fault: null, assessment: null,
  verifiedLocation: null, sourceEndpointId: null, sourceArrived: false, sourceSecuredAt: null, sourceSecuredBy: null,
}

describe('recoveryModel', () => {
  it('reads what the server allows and why not', () => {
    expect(actionState(base, 'ASSESS')).toEqual({ allowed: true, reason: null })
    expect(actionState(base, 'OVERRIDE_ROBOT')).toEqual({ allowed: false, reason: 'recovery_source_not_secured' })
    expect(actionState(base, 'UNLOAD')).toEqual({ allowed: false, reason: null })
    expect(reasonText('recovery_source_not_secured')).toBe('Carry the failed robot to a parking place first (step 4)')
    expect(reasonText('some_new_code')).toBe('some new code')
  })

  it('walks the one flow: confirm, claim, unload, carry, send, load, resume', () => {
    const states = (r: JobRecovery, status = 'RECOVERY_REQUIRED') => recoverySteps(r, { status } as never).map((s) => `${s.key}:${s.state}`)
    expect(states(base)).toEqual(['ASSESS:current', 'CLAIM:todo', 'UNLOAD:todo', 'CARRY:todo', 'SEND:todo', 'LOAD:todo', 'RESUME:todo'])

    const assessed: JobRecovery = {
      ...base, phase: 'ASSESSED',
      assessment: { result: 'MANUAL_RECOVERY_REQUIRED', assessedBy: 't', assessedAt: 'x', checklist: [], note: null },
      availableActions: [{ action: 'RELEASE', allowed: true }],
    }
    expect(recoverySteps(assessed).find((s) => s.state === 'current')?.key).toBe('UNLOAD')

    const unloaded: JobRecovery = { ...assessed, containers: base.containers.map((c) => ({ ...c, holderType: 'STAFF', holderId: 'u' })) }
    expect(recoverySteps(unloaded).find((s) => s.state === 'current')?.key).toBe('CARRY')

    // Someone else holds the case (staff), the technician looks: step 2 is done and the carry step is the current one.
    const othersCase: JobRecovery = {
      ...unloaded, claimedBy: 'staff', availableActions: [{ action: 'RELEASE', allowed: false, reason: 'recovery_claimed' }],
    }
    expect(recoverySteps(othersCase).find((s) => s.state === 'current')?.key).toBe('CARRY')

    const carried: JobRecovery = { ...unloaded, phase: 'SOURCE_SECURED', sourceSecuredAt: 'x', sourceEndpointId: 'park' }
    expect(recoverySteps(carried).find((s) => s.state === 'current')?.key).toBe('SEND')
    // On its way: still the send step (no second send, only "call back"); arrived: load.
    const onItsWay: JobRecovery = { ...carried, status: 'TARGET_ASSIGNED', toRobotId: 'b', robotArrived: false }
    expect(recoverySteps(onItsWay).find((s) => s.state === 'current')?.key).toBe('SEND')
    expect(recoverySteps({ ...onItsWay, robotArrived: true }).find((s) => s.state === 'current')?.key).toBe('LOAD')

    const transferred: JobRecovery = { ...onItsWay, robotArrived: true, status: 'TRANSFERRED', resolvedAt: 'x' }
    expect(states(transferred, 'PAUSED').at(-1)).toBe('RESUME:current')
    expect(states(transferred, 'RUNNING').every((s) => s.endsWith(':done'))).toBe(true)
  })

  it('offers the technician a list of parts that can break', () => {
    expect(BROKEN_PARTS.length).toBeGreaterThanOrEqual(4)
  })

  it('matches a scanned label to its container and builds the scans', () => {
    expect(matchScan(base.containers, ' bc-0001 ')?.containerId).toBe('c1')
    expect(matchScan(base.containers, 'nope')).toBeNull()
    expect(scansOf(base.containers, new Set(['c1', 'c2']))).toEqual([{ containerId: 'c1', barcode: 'BC-0001' }])
  })
})
