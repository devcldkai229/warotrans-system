/** Vietnamese translations, keyed by the English sentence. One file per area under ./vi/. */
import { vi_ai_investigation } from './vi/ai-investigation'
import { vi_dashboard_jobs } from './vi/dashboard-jobs'
import { vi_dispatch } from './vi/dispatch'
import { vi_enums } from './vi/enums'
import { vi_failures } from './vi/failures'
import { vi_inspections } from './vi/inspections'
import { vi_journals } from './vi/journals'
import { vi_management } from './vi/management'
import { vi_maps } from './vi/maps'
import { vi_notifications } from './vi/notifications'
import { vi_technician } from './vi/technician'
import { vi_recovery } from './vi/recovery'
import { vi_operations_robots } from './vi/operations-robots'
import { vi_requests } from './vi/requests'
import { vi_roles } from './vi/roles'
import { vi_shell } from './vi/shell'
import { vi_technical } from './vi/technical'
import { vi_lab } from './vi/lab'
import { vi_workflows } from './vi/workflows'

export const vi: Record<string, string> = {
  ...vi_dashboard_jobs,
  ...vi_dispatch,
  ...vi_enums,
  ...vi_failures,
  ...vi_inspections,
  ...vi_journals,
  ...vi_ai_investigation,
  ...vi_management,
  ...vi_maps,
  ...vi_notifications,
  ...vi_technician,
  ...vi_recovery,
  ...vi_operations_robots,
  ...vi_requests,
  ...vi_roles,
  ...vi_shell,
  ...vi_technical,
  ...vi_lab,
  ...vi_workflows,
}
