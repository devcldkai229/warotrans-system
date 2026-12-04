import type { AccountRole, Capabilities } from '@/shared/api/contracts'

/**
 * The three account roles are all there is: what a role sees on its screens is what it may do. The server checks
 * the same role on every request; hiding an action here only spares a refusal.
 */
export type Role = AccountRole
export type RoleSet = readonly Role[]

export const ROLES = {
  everyone: ['ADMIN', 'STAFF', 'TECHNICIAN'],
  admin: ['ADMIN'],
  adminOrStaff: ['ADMIN', 'STAFF'],
  adminOrTechnician: ['ADMIN', 'TECHNICIAN'],
  technician: ['TECHNICIAN'],
  staff: ['STAFF'],
} as const satisfies Record<string, RoleSet>

/** True when the caller's role is in `roles` (or in any of several sets). Not signed in yet: false. */
export function hasRole(
  capabilities: Capabilities | null | undefined,
  roles: RoleSet | readonly RoleSet[],
): boolean {
  const role = capabilities?.role
  if (!role) return false
  return (roles as readonly (Role | RoleSet)[]).some((entry) =>
    typeof entry === 'string' ? entry === role : entry.includes(role),
  )
}

/**
 * True when the caller's role is in `roles` and, for a Technician, the robot is one assigned to them. The server
 * checks the same on every request; this only hides what would be refused.
 */
export function canActOnRobot(
  capabilities: Capabilities | null | undefined,
  roles: RoleSet,
  robotId: string,
): boolean {
  if (!capabilities || !hasRole(capabilities, roles)) return false
  return capabilities.robotScope.allRobots || capabilities.robotScope.robotIds.includes(robotId)
}

/** The web console is for Admins and Technicians; Staff work in the mobile app. */
export function mayUseConsole(capabilities: Capabilities | null | undefined): boolean {
  return hasRole(capabilities, ROLES.adminOrTechnician)
}
