import { describe, expect, it } from 'vitest'
import type { Capabilities } from '@/shared/api/contracts'
import { canActOnRobot, hasRole, mayUseConsole, ROLES } from './roles'

function caps(partial: Partial<Capabilities>): Capabilities {
  return {
    accountId: 'a',
    role: 'ADMIN',
    mustChangePassword: false,
    robotScope: { allRobots: true, robotIds: [] },
    ...partial,
  }
}

describe('roles', () => {
  it('grants nothing without capabilities', () => {
    expect(hasRole(null, ROLES.everyone)).toBe(false)
    expect(mayUseConsole(undefined)).toBe(false)
  })

  it('checks the role against the set, or any of several sets', () => {
    expect(hasRole(caps({ role: 'STAFF' }), ROLES.admin)).toBe(false)
    expect(hasRole(caps({ role: 'STAFF' }), ROLES.adminOrStaff)).toBe(true)
    expect(hasRole(caps({ role: 'TECHNICIAN' }), [ROLES.admin, ROLES.technician])).toBe(true)
  })

  it('lets only admins and technicians into the console', () => {
    expect(mayUseConsole(caps({ role: 'ADMIN' }))).toBe(true)
    expect(mayUseConsole(caps({ role: 'TECHNICIAN' }))).toBe(true)
    expect(mayUseConsole(caps({ role: 'STAFF' }))).toBe(false)
  })

  it('limits a technician to the robots in scope', () => {
    const technician = caps({ role: 'TECHNICIAN', robotScope: { allRobots: false, robotIds: ['r1'] } })
    expect(canActOnRobot(technician, ROLES.adminOrTechnician, 'r1')).toBe(true)
    expect(canActOnRobot(technician, ROLES.adminOrTechnician, 'r2')).toBe(false)
    expect(canActOnRobot(technician, ROLES.admin, 'r1')).toBe(false)
  })
})
