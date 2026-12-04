import type { AccountRole, AccountStatus } from '@/shared/api/contracts'
import { t } from '@/shared/i18n'
/** Backend AccountRole values. Roles are a code-only enum, not a table (rules/00). */

export const ACCOUNT_ROLES: AccountRole[] = ['ADMIN', 'STAFF', 'TECHNICIAN']

export const ACCOUNT_STATUSES: AccountStatus[] = ['ACTIVE', 'INACTIVE', 'LOCKED']

/** UI copy describing each role. The role is all an account has: what its screens show is what it may do. */
export const ROLE_DESCRIPTIONS: Record<AccountRole, string> = {
  ADMIN: t('Supervises: accounts, maps, workflows, settings, and the decisions nobody else may take (payload recovery exceptions, priorities)'),
  STAFF: t('Floor work in the mobile app: transport requests, handovers, receiving, the cargo of a failed robot; may stop a robot'),
  TECHNICIAN: t('Diagnose, stop, drive and maintain the robots assigned to them, and secure a failed robot; no stock or account rights'),
}
