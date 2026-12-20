import { AI_ENABLED } from '@/shared/api/ai'
import { LAB_ENABLED } from '@/shared/api/lab'
import { ROLES, type RoleSet } from '@/shared/auth/roles'
import { t } from '@/shared/i18n'

export interface NavItem {
  label: string
  to: string
  /** Shown only to these roles (the API would refuse the screen's calls for any other). */
  requires: RoleSet
}

export interface NavGroup {
  label: string
  /** Route prefix: the group is active on every screen under it. */
  to: string
  requires?: RoleSet
  items?: NavItem[]
}

export const ADMIN_NAV: NavGroup[] = [
  {
    label: t('Monitor'),
    to: '/monitor',
    items: [
      { label: t('Fleet'), to: '/monitor/fleet', requires: ROLES.everyone },
      { label: t('Transport requests'), to: '/monitor/requests', requires: ROLES.everyone },
      { label: t('Jobs'), to: '/monitor/jobs', requires: ROLES.everyone },
      { label: t('Transport journals'), to: '/monitor/journals', requires: ROLES.adminOrTechnician },
    ],
  },
  {
    label: t('Configure'),
    to: '/configure',
    items: [
      { label: t('Facility'), to: '/configure/facility', requires: ROLES.everyone },
      { label: t('Workflows'), to: '/configure/workflows', requires: ROLES.everyone },
    ],
  },
  {
    label: t('Operations'),
    to: '/operations',
    items: [
      { label: t('Issues'), to: '/operations/issues', requires: ROLES.everyone },
      { label: t('Held at the inspection'), to: '/operations/inspections', requires: ROLES.admin },
      { label: t('Technical tickets'), to: '/operations/tickets', requires: ROLES.everyone },
      { label: t('Payload recovery'), to: '/operations/recovery', requires: ROLES.admin },
      { label: t('Notifications'), to: '/operations/notifications', requires: ROLES.everyone },
      { label: t('Robot history'), to: '/operations/robot-history', requires: ROLES.everyone },
      { label: t('Audit log'), to: '/operations/audit', requires: ROLES.admin },
    ],
  },
  { label: t('Statistics'), to: '/dashboard', requires: ROLES.admin },
]


/** Technician portal (/tech): robot screens only. Each item is shown only to its roles, like the admin menu. */
export const TECH_NAV: NavGroup[] = [
  { label: t('Robots'), to: '/tech/fleet', requires: ROLES.everyone },
  { label: t('Payload recovery'), to: '/tech/recovery', requires: ROLES.everyone },
  { label: t('Technical tickets'), to: '/tech/tickets', requires: ROLES.everyone },
  { label: t('Issues'), to: '/tech/issues', requires: ROLES.everyone },
  { label: t('Robot history'), to: '/tech/robot-history', requires: ROLES.everyone },
  { label: t('Transport journals'), to: '/tech/journals', requires: ROLES.adminOrTechnician },
  ...(AI_ENABLED ? [{ label: t('AI incidents'), to: '/tech/incidents', requires: ROLES.adminOrTechnician }] : []),
  ...(LAB_ENABLED ? [{ label: t('Fault Injection Lab'), to: '/lab', requires: ROLES.admin }] : []),
  { label: t('Notifications'), to: '/tech/notifications', requires: ROLES.everyone },
]
