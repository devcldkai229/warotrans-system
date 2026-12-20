import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Navigate, Route, Routes, useParams } from 'react-router-dom'
import { AppShell } from '@/app/AppShell'
import { TECH_NAV } from '@/app/nav'
import { RequirePortal } from '@/features/auth/RequirePortal'
import { PortalScope } from '@/shared/routing/portal'
import { t } from '@/shared/i18n'
import { ChangePasswordPage } from '@/features/auth/ChangePasswordPage'
import { LoginPage } from '@/features/auth/LoginPage'
import { RequireAuth } from '@/features/auth/RequireAuth'
import { RequireRoles as Guard } from '@/features/auth/RequireRoles'
import { ROLES } from '@/shared/auth/roles'
import { DashboardPage } from '@/features/dashboard/DashboardPage'
import { PeriodReportPage } from '@/features/dashboard/PeriodReportPage'
import { JobDetailPage } from '@/features/jobs/JobDetailPage'
import { JobsPage } from '@/features/jobs/JobsPage'
import { ManagementPage } from '@/features/management/ManagementPage'
import { AuditLogPage } from '@/features/operations/AuditLogPage'
import { IssuesPage } from '@/features/operations/IssuesPage'
import { RobotHistoryPage } from '@/features/operations/RobotHistoryPage'
import { NotificationsPage } from '@/features/notifications/NotificationsPage'
import { FacilityPage } from '@/features/maps/FacilityPage'
import { MapEditorPage } from '@/features/maps/MapEditorPage'
import { MappingPage } from '@/features/maps/mapping/MappingPage'
import { FleetPage } from '@/features/robots/FleetPage'
import { RobotManualPage } from '@/features/robots/manual/RobotManualPage'
import { RobotTechnicalPage } from '@/features/robots/technical/RobotTechnicalPage'
import { InspectionCasesPage } from '@/features/inspections/InspectionCasesPage'
import { TicketsPage } from '@/features/tickets/TicketsPage'
import { RecoveryInboxPage } from '@/features/jobs/RecoveryInboxPage'
import { RecoveryAdminPage } from '@/features/recovery-admin/RecoveryAdminPage'
import { JournalListPage } from '@/features/journals/JournalListPage'
import { IncidentCasePage } from '@/features/ai-investigation/pages/IncidentCasePage'
import { IncidentFromJournalPage } from '@/features/ai-investigation/pages/IncidentFromJournalPage'
import { IncidentInboxPage } from '@/features/ai-investigation/pages/IncidentInboxPage'
import { LabPage } from '@/features/lab/LabPage'
import { LAB_ENABLED } from '@/shared/api/lab'
import { AI_ENABLED } from '@/shared/api/ai'
import { JournalByRequestRedirect, JournalReplayPage } from '@/features/journals/JournalReplayPage'
import { TransportRequestsPage } from '@/features/transport-requests/TransportRequestsPage'
import { WorkflowEditorPage } from '@/features/workflows/workflow-editor-page'
import { WorkflowsListPage } from '@/features/workflows/workflows-list-page'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
})

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/change-password" element={<ChangePasswordPage />} />
        <Route element={<RequireAuth />}>
          {/* Fault Injection Lab: its own full page; Admin or Technician only (the Host serves /api/lab only with
              Lab:Enabled, never in Production, and requires the same roles). */}
          {LAB_ENABLED && <Route path="/lab" element={<Guard roles={ROLES.adminOrTechnician}><LabPage /></Guard>} />}
          {/* Technician portal: robot screens only, same look as the admin console. TECHNICIAN only: one portal per role. */}
          <Route path="/tech" element={<RequirePortal portal="tech" />}>
            <Route element={<PortalScope portal="tech" />}>
              <Route element={<AppShell nav={TECH_NAV} home="/tech/fleet" portalLabel={t('Technician')} />}>
                <Route index element={<Navigate to="/tech/fleet" replace />} />
                <Route path="fleet" element={<Guard roles={ROLES.everyone}><FleetPage /></Guard>} />
                <Route path="fleet/:robotCode" element={<Guard roles={ROLES.everyone}><FleetPage /></Guard>} />
                <Route path="fleet/:robotCode/technical" element={<Guard roles={ROLES.everyone}><RobotTechnicalPage /></Guard>} />
                <Route path="jobs/:jobId" element={<Guard roles={ROLES.everyone}><JobDetailPage /></Guard>} />
                <Route path="recovery" element={<Guard roles={ROLES.everyone}><RecoveryInboxPage /></Guard>} />
                <Route path="tickets" element={<Guard roles={ROLES.everyone}><TicketsPage /></Guard>} />
                <Route path="tickets/:ticketId" element={<Guard roles={ROLES.everyone}><TicketsPage /></Guard>} />
                <Route path="issues" element={<Guard roles={ROLES.everyone}><IssuesPage /></Guard>} />
                <Route path="issues/:issueId" element={<Guard roles={ROLES.everyone}><IssuesPage /></Guard>} />
                <Route path="robot-history" element={<Guard roles={ROLES.everyone}><RobotHistoryPage /></Guard>} />
                <Route path="journals" element={<Guard roles={ROLES.adminOrTechnician}><JournalListPage /></Guard>} />
                <Route path="journals/by-request/:transportRequestId" element={<Guard roles={ROLES.adminOrTechnician}><JournalByRequestRedirect /></Guard>} />
                <Route path="journals/:journalId" element={<Guard roles={ROLES.adminOrTechnician}><JournalReplayPage /></Guard>} />
                {AI_ENABLED && <Route path="incidents" element={<Guard roles={ROLES.adminOrTechnician}><IncidentInboxPage /></Guard>} />}
                {LAB_ENABLED && <Route path="lab" element={<Navigate to="/lab" replace />} />}
                {AI_ENABLED && <Route path="incidents/from-journal/:journalId" element={<Guard roles={ROLES.adminOrTechnician}><IncidentFromJournalPage /></Guard>} />}
                {AI_ENABLED && <Route path="incidents/:caseId" element={<Guard roles={ROLES.adminOrTechnician}><IncidentCasePage /></Guard>} />}
                <Route path="notifications" element={<Guard roles={ROLES.everyone}><NotificationsPage /></Guard>} />
                <Route path="*" element={<Navigate to="/tech/fleet" replace />} />
              </Route>
              {/* Full-screen manual control of one robot (map + joystick console). */}
              <Route path="fleet/:robotCode/manual" element={<Guard roles={ROLES.adminOrTechnician}><RobotManualPage /></Guard>} />
            </Route>
          </Route>

          <Route element={<RequirePortal portal="admin" />}>
            <Route element={<AppShell />}>
              <Route path="/monitor/fleet" element={<Guard roles={ROLES.everyone}><FleetPage /></Guard>} />
              <Route path="/monitor/fleet/:robotCode" element={<Guard roles={ROLES.everyone}><FleetPage /></Guard>} />
              <Route path="/monitor/fleet/:robotCode/technical" element={<Guard roles={ROLES.everyone}><RobotTechnicalPage /></Guard>} />
              <Route path="/monitor/requests" element={<Guard roles={ROLES.everyone}><TransportRequestsPage /></Guard>} />
              <Route path="/monitor/jobs" element={<Guard roles={ROLES.everyone}><JobsPage /></Guard>} />
              <Route path="/monitor/jobs/:jobId" element={<Guard roles={ROLES.everyone}><JobDetailPage /></Guard>} />
              <Route path="/monitor/journals" element={<Guard roles={ROLES.adminOrTechnician}><JournalListPage /></Guard>} />
              <Route path="/monitor/journals/by-request/:transportRequestId" element={<Guard roles={ROLES.adminOrTechnician}><JournalByRequestRedirect /></Guard>} />
              <Route path="/monitor/journals/:journalId" element={<Guard roles={ROLES.adminOrTechnician}><JournalReplayPage /></Guard>} />
              <Route path="/monitor/live" element={<Navigate to="/monitor/requests" replace />} />
              <Route path="/dashboard" element={<Guard roles={ROLES.admin}><DashboardPage /></Guard>} />
              <Route path="/configure/facility" element={<Guard roles={ROLES.everyone}><FacilityPage /></Guard>} />
              {/* Build a map: drive a robot while it maps; the result is a draft map version. */}
              <Route path="/configure/facility/mapping/:sessionId" element={<Guard roles={ROLES.everyone}><MappingPage /></Guard>} />
              <Route path="/configure/workflows" element={<Guard roles={ROLES.everyone}><WorkflowsListPage /></Guard>} />
              <Route path="/configure/workflows/new" element={<Guard roles={ROLES.admin}><WorkflowEditorPage /></Guard>} />
              <Route path="/configure/workflows/:id" element={<Guard roles={ROLES.everyone}><WorkflowEditorPage /></Guard>} />
              <Route path="/management" element={<Guard roles={[ROLES.admin, ROLES.everyone]}><ManagementPage /></Guard>} />
              <Route path="/operations/issues" element={<Guard roles={ROLES.everyone}><IssuesPage /></Guard>} />
              <Route path="/operations/inspections" element={<Guard roles={ROLES.admin}><InspectionCasesPage /></Guard>} />
              <Route path="/operations/inspections/:caseId" element={<Guard roles={ROLES.admin}><InspectionCasesPage /></Guard>} />
              <Route path="/operations/tickets" element={<Guard roles={ROLES.everyone}><TicketsPage /></Guard>} />
              {/* Administrators: monitor, assign, schedule, decide, investigate, trace (payload recovery, 2026-12-03). */}
              <Route path="/operations/recovery" element={<Guard roles={ROLES.admin}><RecoveryAdminPage /></Guard>} />
              <Route path="/operations/recovery/:tab" element={<Guard roles={ROLES.admin}><RecoveryAdminPage /></Guard>} />
              {AI_ENABLED && <Route path="/operations/incidents" element={<Guard roles={ROLES.admin}><IncidentInboxPage /></Guard>} />}
              {AI_ENABLED && <Route path="/operations/incidents/:caseId" element={<Guard roles={ROLES.admin}><IncidentCasePage /></Guard>} />}
              <Route path="/operations/tickets/:ticketId" element={<Guard roles={ROLES.everyone}><TicketsPage /></Guard>} />
              <Route path="/operations/issues/:issueId" element={<Guard roles={ROLES.everyone}><IssuesPage /></Guard>} />
              <Route path="/operations/robot-history" element={<Guard roles={ROLES.everyone}><RobotHistoryPage /></Guard>} />
              <Route path="/operations/audit" element={<Guard roles={ROLES.admin}><AuditLogPage /></Guard>} />
              <Route path="/operations/notifications" element={<Guard roles={ROLES.everyone}><NotificationsPage /></Guard>} />
            </Route>

            {/* The period report to print or save as PDF (FE-20): a plain page, no app shell. */}
            <Route path="/dashboard/report" element={<Guard roles={ROLES.admin}><PeriodReportPage /></Guard>} />
            {/* Full-screen editor: has its own header instead of the app shell. */}
            <Route path="/configure/facility/maps/:mapId/edit" element={<Guard roles={ROLES.everyone}><MapEditorPage /></Guard>} />
            {/* Full-screen manual control of one robot (map + joystick console). */}
            <Route path="/monitor/fleet/:robotCode/manual" element={<Guard roles={ROLES.adminOrTechnician}><RobotManualPage /></Guard>} />
          </Route>
        </Route>

        <Route path="/notifications" element={<Navigate to="/operations/notifications" replace />} />
        <Route path="/admin" element={<Navigate to="/management?tab=accounts" replace />} />
        <Route path="/admin/accounts" element={<Navigate to="/management?tab=accounts" replace />} />
        <Route path="/admin/roles" element={<Navigate to="/management?tab=accounts" replace />} />
        <Route path="/data" element={<Navigate to="/management?tab=warehouses" replace />} />
        <Route path="/data/warehouses" element={<Navigate to="/management?tab=warehouses" replace />} />
        <Route path="/data/products" element={<Navigate to="/management?tab=products" replace />} />
        <Route path="/data/categories" element={<Navigate to="/management?tab=categories" replace />} />
        <Route path="/data/inventory" element={<Navigate to="/management?tab=inventory" replace />} />
        <Route path="/data/storage-locations" element={<Navigate to="/management?tab=locations" replace />} />
        <Route path="/monitor" element={<Navigate to="/monitor/fleet" replace />} />
        <Route path="/configure" element={<Navigate to="/configure/facility" replace />} />
        <Route path="/workflows" element={<Navigate to="/configure/workflows" replace />} />
        <Route path="/workflows/new" element={<Navigate to="/configure/workflows/new" replace />} />
        <Route path="/workflows/:id" element={<LegacyWorkflowRedirect />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    </QueryClientProvider>
  )
}

function LegacyWorkflowRedirect() {
  const { id } = useParams()
  return <Navigate to={`/configure/workflows/${id}`} replace />
}

export default App
