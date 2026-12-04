import type { UserSession } from '../types/contracts';

/**
 * The three account roles are all there is: a screen or button is shown to the roles that may use it, and the
 * server checks the same role on every request.
 */
export type Role = 'ADMIN' | 'STAFF' | 'TECHNICIAN';
export type RoleSet = readonly Role[];

export const ROLES = {
  everyone: ['ADMIN', 'STAFF', 'TECHNICIAN'],
  admin: ['ADMIN'],
  staff: ['STAFF'],
  technician: ['TECHNICIAN'],
  adminOrStaff: ['ADMIN', 'STAFF'],
  /** Robot care (return to park, charger, manual drive, restart): the robot side and its supervisor. */
  adminOrTechnician: ['ADMIN', 'TECHNICIAN'],
} as const satisfies Record<string, RoleSet>;

/** True when the session's role is in `roles`. Nothing is granted without a session. */
export function sessionIs(session: UserSession | null | undefined, roles: RoleSet): boolean {
  const role = session?.role;
  return role != null && (roles as readonly string[]).includes(role);
}

/** Initials for the avatar: first letters of the first two words. */
export function initialsFor(fullName: string): string {
  return fullName.split(' ').map(part => part[0]).join('').slice(0, 2).toUpperCase() || 'OP';
}
