import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { usePaths } from '@/shared/routing/usePaths'
import { ApiError } from '@/shared/api/client'
import { getRobot, getRobotPoseHistory } from '@/shared/api/fleet'
import { pathOnMap, trailSegments } from '@/features/robots/history/pathModel'
import { useAuth } from '@/features/auth/authContext'
import { ForRoles } from '@/features/auth/RequireRoles'
import { ROLES } from '@/shared/auth/roles'
import {
  claimJobStep,
  confirmHandoverBatch,
  confirmInspection,
  confirmJobStep,
  failJobContainer,
  getJob,
  releaseJobStep,
  takeOverJobStep,
  type HandoverBatchOutcome,
  type HandoverBatchResult,
  type JobDetailDto,
  type JobStepDto,
} from '@/shared/api/jobs'
import { getTransportRequest } from '@/shared/api/transportRequests'
import { createIssue, listIssues, type Issue } from '@/shared/api/operations'
import { DispatchPanel } from './DispatchPanel'
import { ContainerProblemDialog, type ContainerProblemChoice } from './ContainerProblemDialog'
import { IssueChip, JobContainersCard } from './JobContainersCard'
import { isBlocking, isOpenIssue, issueCounts } from './jobContainerView'
import { problemLabel } from '@/features/operations/containerProblems'
import { useTrafficOverlay } from '@/features/robots/useTrafficOverlay'
import { JobOperatorActions } from './JobOperatorActions'
import { JobRecoveryPanel } from './JobRecoveryPanel'
import { cx } from '@/shared/lib/cx'
import { formatBattery, formatClock, formatDuration, formatValue, humanize, secondsBetween } from '@/shared/lib/format'
import { useMonitorMapVersion } from '@/shared/map/useMonitorMapVersion'
import { WarehouseMap, type MapMovement, type MapRobot } from '@/shared/map/WarehouseMap'
import { useNotificationsHub, type JobUpdatedMessage, type RobotTelemetryMessage } from '@/shared/realtime/useNotificationsHub'
import { Button } from '@/shared/ui/Button'
import { buttonClass } from '@/shared/ui/buttonClass'
import { Icon } from '@/shared/ui/Icon'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { JOB_STATUS_TONE, ROBOT_STATUS_TONE, STEP_STATUS_TONE, type Tone } from '@/shared/ui/statusTones'

import { t } from '@/shared/i18n'
import { FailureExplanation } from './FailureExplanation'
import { ExecutionSteps } from './ExecutionSteps'
import { groupTasks } from './taskGroups'
import { explainJobProblem, failureTitle } from './failureCatalog'
/** A step's value as text; a timestamp is shown as the date and time in Vietnam, not as the server wrote it. */
const show = formatValue

const CARD = 'flex flex-col rounded-lg border border-outline-soft bg-surface p-6 shadow-float'
const CARD_LABEL = 'text-sm text-ink-2'
const STEP_HEADING = 'mt-4 mb-1 text-xs font-medium'
const VALUE_ROW =
  'grid grid-cols-[130px_minmax(0,1fr)] items-baseline gap-3 border-b border-outline-soft py-1.5 text-xs last:border-b-0'

// A step that needs attention is tinted; its marker says how far it got.
const STEP_SURFACE: Partial<Record<Tone, string>> = { amber: 'bg-amber-soft', red: 'bg-red-soft' }
const STEP_MARK: Record<Tone, string> = {
  green: 'bg-green text-white',
  amber: 'bg-amber text-white',
  red: 'bg-red text-white',
  blue: 'bg-blue text-white',
  purple: 'bg-purple text-white',
  grey: 'border border-outline',
  teal: 'bg-teal text-white',
  rose: 'bg-rose text-white',
}

/** A Job still moving: its page refreshes on its own until it ends. */
const ACTIVE_JOB_STATUSES = ['CREATED', 'QUEUED', 'ASSIGNED', 'RUNNING', 'PAUSED', 'REASSIGNING', 'RECOVERY_REQUIRED']

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-3 text-xs">
      <dt className="text-muted">{label}</dt>
      <dd className="text-right font-medium">{children}</dd>
    </div>
  )
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className="mt-3 grid grid-cols-2 gap-x-8 gap-y-1.5">{children}</dl>
}

function errorText(error: unknown) {
  return error instanceof ApiError ? `${error.code ?? error.status}: ${error.message}` : String(error)
}

/** Names and barcodes for the ids a step carries, so the page does not show raw UUIDs. */
interface Labels {
  endpoint: (id: string | null | undefined) => string
  container: (id: string | null | undefined) => string
  /** A step input / output value: an endpoint or container id is replaced by its name. */
  value: (value: unknown) => string
}

const BATCH_OUTCOME_TEXT: Record<HandoverBatchOutcome, string> = {
  confirmed: 'confirmed',
  already_confirmed: 'already confirmed',
  mismatch: 'not on this job',
  not_reached: 'not its turn yet, nothing changed',
  refused: 'refused, nothing changed',
}

/** APP-OPS-02: confirms the handovers of this stop at once. Each container shows its own result. */
function HandoverBatchPanel({ job, labels }: { job: JobDetailDto; labels: Labels }) {
  const queryClient = useQueryClient()
  const { isIn } = useAuth()
  const [results, setResults] = useState<HandoverBatchResult[] | null>(null)
  const open = job.tasks.flatMap((task) =>
    task.steps
      .filter((s) => (s.operationCode === 'PICKUP_CONFIRM' || s.operationCode === 'DROPOFF_CONFIRM') && (s.status === 'WAITING' || s.status === 'PENDING'))
      .map((s) => ({ step: s, containerId: task.containerId })),
  )
  const current = open.find((o) => o.step.status === 'WAITING')
  const sameKind = current ? open.filter((o) => o.step.operationCode === current.step.operationCode && o.containerId) : []
  const batch = useMutation({
    mutationFn: () =>
      confirmHandoverBatch(
        job.id,
        current?.step.operationCode === 'PICKUP_CONFIRM' ? 'PICKUP' : 'DROPOFF',
        sameKind.map((o) => o.containerId as string),
      ),
    onSuccess: (response) => {
      queryClient.setQueryData(['job', job.id], response.job)
      setResults(response.results)
    },
  })

  if (!isIn(ROLES.adminOrStaff)) return null // handovers are Staff (or Admin) work: a Technician would get 403
  if (job.status !== 'RUNNING' && !results) return null
  if (sameKind.length < 2 && !results) return null

  return (
    <div className="mt-4 rounded-md border border-outline-soft p-3 text-sm">
      {sameKind.length >= 2 ? (
        <Button variant="primary" disabled={batch.isPending} onClick={() => batch.mutate()}>
          <Icon name="check" size={15} /> Confirm all ({sameKind.length})
        </Button>
      ) : null}
      {batch.error ? <p className="mt-2 text-xs text-red-ink">{errorText(batch.error)}</p> : null}
      {results ? (
        <ul className="mt-2 flex flex-col gap-1 text-xs">
          {results.map((r) => (
            <li key={r.containerId} className={r.outcome === 'confirmed' || r.outcome === 'already_confirmed' ? 'text-ink-2' : 'text-red-ink'}>
              <b className="font-medium">{labels.container(r.containerId)}</b>: {BATCH_OUTCOME_TEXT[r.outcome]}
              {r.code ? ` (${r.code})` : ''}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** One JobStep: a single line by default, its inputs, outputs and confirmation open on click. */
function StepRow({
  jobId,
  step,
  number,
  defaultOpen,
  labels,
  canConfirm,
  issues,
  onBoard,
}: {
  jobId: string
  step: JobStepDto
  /** Position of the step in the whole job (steps are numbered per task in the data). */
  number: number
  defaultOpen: boolean
  labels: Labels
  canConfirm: boolean
  /** The issues of the Job: those about this step's container show here, and a blocking one stops the confirmation. */
  issues: Issue[]
  /** The containers on the robot now (an inspection looks at each of them). */
  onBoard: string[]
}) {
  const queryClient = useQueryClient()
  const { account, isIn } = useAuth()
  const accountId = account?.id ?? null
  const canTakeOver = isIn(ROLES.admin)
  const [open, setOpen] = useState(defaultOpen)
  const tone = STEP_STATUS_TONE[step.status]
  const waiting = step.status === 'WAITING'
  const waited = waiting ? secondsBetween(step.startedAt) : null
  const inputs = Object.entries(step.resolvedInputs)
  const outputs = Object.entries(step.outputValues)
  const expectedContainer = typeof step.resolvedInputs.containerId === 'string' ? step.resolvedInputs.containerId : null
  const inspection = step.operationCode === 'INSPECTION_CONFIRM'
  const containerIssues = expectedContainer ? issues.filter((i) => i.containerId === expectedContainer) : []
  const blocking = containerIssues.filter(isBlocking)
  const openOther = containerIssues.filter((i) => isOpenIssue(i) && !isBlocking(i))
  const [problemOpen, setProblemOpen] = useState(false)
  const [problemError, setProblemError] = useState<string | null>(null)
  const refreshIssues = () => void queryClient.invalidateQueries({ queryKey: ['issues', 'job', jobId] })

  // Staff confirms the container identity; the backend enforces the order and that it is the right container.
  const confirm = useMutation({
    mutationFn: () => confirmJobStep(step.id, expectedContainer, `confirmed from web (${labels.container(expectedContainer)})`),
    onSuccess: (detail) => queryClient.setQueryData(['job', jobId], detail),
  })
  // "Container failed" at a handover, or a FAILED inspection: the container leaves the Job, held where it is under an issue.
  const reportProblem = useMutation({
    mutationFn: (choice: ContainerProblemChoice) =>
      inspection
        ? confirmInspection(step.id, 'FAILED', { containerId: choice.containerId, note: choice.note, defects: choice.codes, removedFromRobot: choice.removedFromRobot })
        : failJobContainer(step.id, choice.containerId, choice.note, choice.codes[0]),
    onSuccess: (detail) => {
      queryClient.setQueryData(['job', jobId], detail)
      setProblemOpen(false)
      setProblemError(null)
      refreshIssues()
    },
    onError: (failure) => setProblemError(errorText(failure)),
  })
  const passInspection = useMutation({
    mutationFn: () => confirmInspection(step.id, 'PASSED', { note: 'passed (web)' }),
    onSuccess: (detail) => queryClient.setQueryData(['job', jobId], detail),
  })
  const claim = useMutation({
    mutationFn: () => claimJobStep(step.id),
    onSuccess: (detail) => queryClient.setQueryData(['job', jobId], detail),
  })
  const release = useMutation({
    mutationFn: () => releaseJobStep(step.id),
    onSuccess: (detail) => queryClient.setQueryData(['job', jobId], detail),
  })
  const takeOver = useMutation({
    mutationFn: (reason: string) => takeOverJobStep(step.id, reason),
    onSuccess: (detail) => queryClient.setQueryData(['job', jobId], detail),
  })
  const mine = Boolean(step.claimedBy) && step.claimedBy === accountId
  const heldByOther = Boolean(step.claimedBy) && !mine

  return (
    <div className={cx('rounded-md', STEP_SURFACE[tone] ?? 'bg-surface')}>
      <button
        type="button"
        className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-sm"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={cx('grid size-5 shrink-0 place-items-center rounded-full', STEP_MARK[tone])}>
          {step.status === 'COMPLETED' ? <Icon name="check" size={12} strokeWidth={2.5} /> : null}
        </span>
        <span className="w-12 shrink-0 text-xs text-muted">{t('Step')}{' '}{number}</span>
        <strong className="min-w-0 truncate font-medium">{step.name || step.stepKey}</strong>
        <span className="shrink-0 text-xs whitespace-nowrap text-muted">{humanize(step.stepType)}</span>
        <span className="ml-auto flex shrink-0 items-center gap-3">
          {containerIssues.some(isOpenIssue) ? (
            <span
              title={containerIssues.filter(isOpenIssue).map((i) => `${i.code} ${problemLabel(i.problemCode ?? i.issueType)}`).join(', ')}
              className={cx('flex items-center gap-1 text-xs font-medium', blocking.length > 0 ? 'text-red-ink' : 'text-amber-ink')}
            >
              <Icon name={blocking.length > 0 ? 'lock' : 'alert'} size={13} />
              {blocking.length > 0 ? t('blocked') : t('issue')}
            </span>
          ) : null}
          {waiting && waited !== null ? (
            <span className="text-xs font-medium whitespace-nowrap text-amber-ink tabular-nums">{t('waiting {value}', { value: formatDuration(waited) })}</span>
          ) : null}
          <StatusBadge tone={tone} surface={Boolean(STEP_SURFACE[tone])}>
            {step.status}
          </StatusBadge>
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} className="text-muted" />
      </button>

      {open ? (
        <div className="border-t border-outline-soft pr-4 pb-4 pl-12">
          <Facts>
            <Fact label={t('Operation')}>{step.operationCode}</Fact>
            <Fact label={t('Started')}>{formatClock(step.startedAt)}</Fact>
            <Fact label={t('Completed')}>{formatClock(step.completedAt)}</Fact>
            {step.targetEndpointId ? <Fact label={t('Target endpoint')}>{labels.endpoint(step.targetEndpointId)}</Fact> : null}
          </Facts>

          {step.stepType === 'NOTIFY' ? <NotifyOutcome step={step} /> : null}

          {step.stepType === 'HUMAN_INTERACTION' ? (
            <>
              <h4 className={STEP_HEADING}>{t('Confirmation')}</h4>
              <div className="flex flex-col gap-1.5">
                {step.status === 'COMPLETED' ? (
                  <p className="flex flex-wrap items-center gap-1 text-sm text-green-ink">
                    <Icon name="check" size={14} strokeWidth={2.5} />
                    {t('Confirmed at {value}.', { value: formatClock(step.completedAt) })}
                    {step.confirmedByName ? <span className="text-ink-2">{t('by {name}', { name: step.confirmedByName })}</span> : null}
                    {typeof step.outputValues.confirmationSource === 'string' ? (
                      <span className="text-muted">({humanize(step.outputValues.confirmationSource)})</span>
                    ) : null}
                    {typeof step.outputValues.scannedBarcode === 'string' ? (
                      <span className="font-mono text-xs text-muted">· {t('scanned')} {step.outputValues.scannedBarcode}</span>
                    ) : null}
                    {typeof step.outputValues.inspectionResult === 'string' ? (
                      <StatusBadge tone={step.outputValues.inspectionResult === 'PASSED' ? 'green' : 'red'}>{step.outputValues.inspectionResult}</StatusBadge>
                    ) : null}
                  </p>
                ) : (
                  <p className="text-sm">
                    {waiting
                      ? inspection
                        ? t('The robot waits at the inspection: give the result of each container on board.')
                        : t('The robot is waiting for an operator to confirm the container identity.')
                      : t('Not confirmed yet.')}
                  </p>
                )}
                {blocking.length > 0 && step.status !== 'COMPLETED' ? (
                  <div role="alert" className="rounded-sm border border-red/40 bg-red-soft px-3 py-2 text-xs text-red-ink">
                    <p className="flex items-center gap-1 font-medium">
                      <Icon name="lock" size={13} /> {t('Cannot confirm: an issue about this container is open.')}
                    </p>
                    <p className="mt-0.5">{t('Find the right container and resolve the issue by scanning it, or take this container off the Job.')}</p>
                    <span className="mt-1.5 flex flex-wrap gap-1">
                      {blocking.map((issue) => (
                        <IssueChip key={issue.id} issue={issue} />
                      ))}
                    </span>
                  </div>
                ) : null}
                {openOther.length > 0 ? (
                  <div className="rounded-sm bg-amber-soft px-3 py-2 text-xs text-amber-ink">
                    <p className="font-medium">{t('Open issue about this container (does not block the confirmation):')}</p>
                    <span className="mt-1 flex flex-wrap gap-1">
                      {openOther.map((issue) => (
                        <IssueChip key={issue.id} issue={issue} />
                      ))}
                    </span>
                  </div>
                ) : null}
                {expectedContainer ? (
                  <p className="text-xs text-ink-2">{t('Expected container:')}{' '}<b className="font-medium text-ink">{labels.container(expectedContainer)}</b>
                  </p>
                ) : null}
                {waiting ? (
                  <p className="text-xs text-ink-2">
                    {mine
                      ? `You are handling this until ${formatClock(step.claimExpiresAt ?? null)}.`
                      : heldByOther
                        ? `${step.claimedByName ?? 'Someone else'} is handling this until ${formatClock(step.claimExpiresAt ?? null)}.`
                        : 'Nobody is handling this yet.'}
                    {step.deadlineAt ? ` Deadline ${formatClock(step.deadlineAt)}.` : ''}
                    {step.escalatedAt ? ' Overdue: the floor has been told.' : ''}
                  </p>
                ) : null}
                {waiting && canConfirm ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {!mine && !heldByOther ? (
                      <Button variant="ghost" onClick={() => claim.mutate()} disabled={claim.isPending}>
                        {t('Take this')}
                      </Button>
                    ) : null}
                    {mine ? (
                      <Button variant="ghost" onClick={() => release.mutate()} disabled={release.isPending}>
                        {t('Give back')}
                      </Button>
                    ) : null}
                    {heldByOther && canTakeOver ? (
                      <Button
                        variant="ghost"
                        disabled={takeOver.isPending}
                        onClick={() => {
                          const reason = window.prompt(t('Why are you taking this over?'))
                          if (reason?.trim()) takeOver.mutate(reason.trim())
                        }}
                      >
                        {t('Take over')}
                      </Button>
                    ) : null}
                    {inspection ? (
                      <>
                        <Button variant="primary" onClick={() => passInspection.mutate()} disabled={passInspection.isPending || heldByOther}>
                          <Icon name="check" size={15} /> {t('Passed')}
                        </Button>
                        <Button variant="danger" disabled={heldByOther || onBoard.length === 0} onClick={() => setProblemOpen(true)}>
                          {t('Failed…')}
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="primary"
                        onClick={() => confirm.mutate()}
                        disabled={confirm.isPending || (heldByOther && !canTakeOver) || blocking.length > 0}
                        title={
                          blocking.length > 0
                            ? t('Resolve the open issue about this container first.')
                            : canTakeOver
                              ? t('Administrator: confirms without a scan, even if someone else holds it.')
                              : undefined
                        }
                      >
                        <Icon name={blocking.length > 0 ? 'lock' : 'check'} size={15} /> {confirm.isPending ? t('Confirming…') : t('Confirm')}
                      </Button>
                    )}
                    {expectedContainer && !inspection ? (
                      <Button variant="dangerGhost" disabled={heldByOther} onClick={() => setProblemOpen(true)}>
                        {t('Container failed…')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {confirm.error ? <p className="text-xs text-red-ink">{errorText(confirm.error)}</p> : null}
                {passInspection.error ? <p className="text-xs text-red-ink">{errorText(passInspection.error)}</p> : null}
                {problemOpen ? (
                  <ContainerProblemDialog
                    title={inspection ? t('Inspection failed') : t('Container failed')}
                    subtitle={
                      inspection
                        ? t('That container leaves the Job here and is held at the inspection point under an issue. The robot goes on with the others.')
                        : t('The container leaves the Job and is held where it is under an issue: on its shelf or at the gate when not picked up, set down here when on the robot.')
                    }
                    submitLabel={inspection ? t('Record the failure') : t('Take it off the Job')}
                    scope={inspection ? 'INSPECTION' : 'HANDOVER'}
                    multiple={inspection}
                    confirmRemoval={inspection}
                    containers={(inspection ? onBoard : expectedContainer ? [expectedContainer] : []).map((id) => ({ id, label: labels.container(id) }))}
                    busy={reportProblem.isPending}
                    error={problemError}
                    onClose={() => {
                      setProblemOpen(false)
                      setProblemError(null)
                    }}
                    onSubmit={(choice) => reportProblem.mutate(choice)}
                  />
                ) : null}
                {claim.error ? <p className="text-xs text-red-ink">{errorText(claim.error)}</p> : null}
                {release.error ? <p className="text-xs text-red-ink">{errorText(release.error)}</p> : null}
                {takeOver.error ? <p className="text-xs text-red-ink">{errorText(takeOver.error)}</p> : null}
              </div>
            </>
          ) : null}

          {inputs.length > 0 ? (
            <>
              <h4 className={STEP_HEADING}>{t('Inputs')}</h4>
              <ul>
                {inputs.map(([name, value]) => (
                  <li key={name} className={VALUE_ROW}>
                    <span className="text-muted">{name}</span>
                    <b className="font-medium">{labels.value(value)}</b>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {outputs.length > 0 ? (
            <>
              <h4 className={STEP_HEADING}>{t('Outputs')}</h4>
              <ul>
                {outputs.map(([name, value]) => (
                  <li key={name} className={VALUE_ROW}>
                    <span className="text-muted">{name}</span>
                    <b className="font-medium">{labels.value(value)}</b>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {areaQueue(step) ? (
            <p className="mt-3 rounded-sm bg-surface px-3 py-2 text-xs text-ink-2">
              {t('Waiting at the queue point: only one robot at a time in {area}.', { area: areaQueue(step)!.area })}
              {areaQueue(step)!.detail ? <span className="text-muted">{' '}({areaQueue(step)!.detail})</span> : null}
            </p>
          ) : null}

          {step.errorMessage ? (
            <p className="mt-3 rounded-sm bg-surface px-3 py-2 text-xs text-red-ink">
              {step.errorCode ? <b className="font-medium">{failureTitle(step.errorCode)}{': '}</b> : null}
              {step.errorMessage}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** A MOVE that waits for its one-robot area (backend output waitingFor = "area_queue:<zone> (<why>)"). */
/**
 * NOTIFY outcome. Fire and forget: the step completes as soon as the robot is told (notificationStatus SENT) and the job
 * goes on while it speaks; the backend then writes COMPLETED (played) or SKIPPED (why not) onto the finished step.
 * Audio is advisory, so a skip is a warning, never an error.
 */
function NotifyOutcome({ step }: { step: { status: string; outputValues: Record<string, unknown> } }) {
  const out = step.outputValues
  const text = (key: string) => (typeof out[key] === 'string' ? (out[key] as string) : null)
  const warning = text('warning')
  const evidence = text('completionEvidence')
  const provider = text('provider')
  const notification = text('notificationStatus')
  const skipped = step.status === 'SKIPPED' || (step.status === 'COMPLETED' && notification === 'SKIPPED')
  return (
    <>
      <h4 className={STEP_HEADING}>{t('Voice announcement')}</h4>
      {step.status === 'COMPLETED' && notification === 'SENT' ? (
        <p className="text-sm">{t('Sent to the robot: it speaks while the job goes on.')}</p>
      ) : step.status === 'COMPLETED' && !skipped ? (
        <p className="flex flex-wrap items-center gap-1 text-sm text-green-ink">
          <Icon name="check" size={14} strokeWidth={2.5} />
          {t('Played on the robot.')}
          {evidence ? <span className="text-muted">({humanize(evidence)})</span> : null}
          {provider ? <span className="font-mono text-xs text-muted">· {provider}</span> : null}
        </p>
      ) : skipped ? (
        <div role="status" className="rounded-sm border border-amber/40 bg-amber-soft px-3 py-2 text-xs text-amber-ink">
          <p className="flex items-center gap-1 font-medium">
            <Icon name="alert" size={13} /> {t('Not played: the job went on without it.')}
          </p>
          {warning ? <p className="mt-0.5 font-mono">{warning}</p> : null}
        </div>
      ) : step.status === 'WAITING' ? (
        <p className="text-sm">{t('The robot is playing the announcement.')}</p>
      ) : (
        <p className="text-sm text-muted">{t('Not played yet.')}</p>
      )}
    </>
  )
}

function areaQueue(step: { status: string; outputValues: Record<string, unknown> }) {
  const waiting = step.outputValues.waitingFor
  if (step.status !== 'WAITING' || typeof waiting !== 'string' || !waiting.startsWith('area_queue:')) return null
  const rest = waiting.slice('area_queue:'.length)
  const open = rest.indexOf(' (')
  const area = (open >= 0 ? rest.slice(0, open) : rest).replace(/^ZONE-AREA-/, '').replace(/^ZONE-/, '')
  const detail = open >= 0 ? rest.slice(open + 2).replace(/\)$/, '') : ''
  return { area, detail }
}

function allSteps(job: JobDetailDto) {
  return job.tasks.flatMap((task) => task.steps)
}

/**
 * Job detail: who runs the Job, how far it is, how long it took, every step with its inputs / outputs, and the one
 * movement on the map. Reached from a Transport request (its Job panel) or from a notification, with the Job's id in
 * the URL. Updates arrive over SignalR; a slow refetch covers a missed push.
 */
export function JobDetailPage() {
  const { jobId = null } = useParams()
  const navigate = useNavigate()
  // The Technician portal has no job list or request screen: there the way back is the screen the job was opened from.
  const paths = usePaths()
  const inTechPortal = paths.portal === 'tech'
  const queryClient = useQueryClient()
  const [livePose, setLivePose] = useState<{ robotId: string; x: number; y: number; yaw: number } | null>(null)

  const jobQuery = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => getJob(jobId!),
    enabled: jobId !== null,
    refetchInterval: (query) => (query.state.data && ACTIVE_JOB_STATUSES.includes(query.state.data.status) ? 5000 : false),
  })
  const job = jobQuery.data ?? null
  const robotId = job?.assignedRobotId ?? null

  const onJobUpdated = useCallback(
    (message: JobUpdatedMessage) => {
      if (message.jobId === jobId) void queryClient.invalidateQueries({ queryKey: ['job', jobId] })
    },
    [queryClient, jobId],
  )
  const onTelemetry = useCallback(
    (message: RobotTelemetryMessage) => {
      if (message.robotId === robotId) setLivePose({ robotId: message.robotId, x: message.poseX, y: message.poseY, yaw: message.poseYaw })
    },
    [robotId],
  )
  useNotificationsHub({ jobUpdated: onJobUpdated, robotTelemetryUpdated: onTelemetry })

  const robotQuery = useQuery({
    queryKey: ['robot', robotId],
    queryFn: () => getRobot(robotId!),
    enabled: robotId !== null,
    refetchInterval: job && ACTIVE_JOB_STATUSES.includes(job.status) ? 5000 : false,
  })
  const robot = robotQuery.data ?? null
  // FE-19: the path the robot really took for this Job, from its movement history (none for a robot out of scope).
  const pathQuery = useQuery({
    queryKey: ['robot-pose-history', robotId, 'job', jobId],
    queryFn: () => getRobotPoseHistory(robotId!, { jobId: jobId! }),
    enabled: robotId !== null && jobId !== null,
    retry: false,
    refetchInterval: job && ACTIVE_JOB_STATUSES.includes(job.status) ? 5000 : false,
  })
  // The map shows the lanes and zones of the map version, and, while the Job is live, who holds what (as on Monitor).
  const { isIn } = useAuth()
  const robotsOnMap = useMemo(() => (robot ? [{ id: robot.id, code: robot.code }] : []), [robot])
  const traffic = useTrafficOverlay(robotsOnMap, isIn(ROLES.everyone) && job !== null && ACTIVE_JOB_STATUSES.includes(job.status))

  const requestId = job?.transportRequestIds[0] ?? null
  const requestQuery = useQuery({
    queryKey: ['transport-request', requestId],
    queryFn: () => getTransportRequest(requestId!),
    enabled: requestId !== null,
  })
  const request = requestQuery.data ?? null

  // The issues of this Job, beside its confirmations: a container issue shows on its row, its steps and the header.
  const issuesQuery = useQuery({
    queryKey: ['issues', 'job', jobId],
    queryFn: () => listIssues({ jobId: jobId!, take: 100 }),
    enabled: jobId !== null && isIn(ROLES.everyone),
    refetchInterval: job && ACTIVE_JOB_STATUSES.includes(job.status) ? 10_000 : false,
  })
  const jobIssues = issuesQuery.data?.items ?? []
  const [reportOpen, setReportOpen] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  const reportIssue = useMutation({
    mutationFn: (choice: ContainerProblemChoice) => {
      const code = choice.codes[0]
      const high = ['WRONG_CONTAINER', 'MISSING_CONTAINER', 'CONTAINER_DAMAGED', 'UNSAFE_LOAD'].includes(code)
      const container = job?.containers.find((c) => c.containerId === choice.containerId)
      return createIssue({
        issueType: 'CONTAINER',
        severity: high ? 'HIGH' : 'MEDIUM',
        description: choice.note,
        containerId: choice.containerId,
        jobId: jobId!,
        transportRequestId: container?.transportRequestId,
        problemCode: code,
      })
    },
    onSuccess: () => {
      setReportOpen(false)
      setReportError(null)
      void queryClient.invalidateQueries({ queryKey: ['issues', 'job', jobId] })
    },
    onError: (failure) => setReportError(errorText(failure)),
  })

  const monitorMap = useMonitorMapVersion({
    preferredWarehouseId: request?.warehouseId ?? null,
    preferredMapVersionId: job?.mapVersionId ?? null,
    enabled: job !== null,
  })
  const endpoints = monitorMap.geometry.endpoints
  const travelled = useMemo(
    () => trailSegments(pathOnMap(pathQuery.data?.points ?? [], monitorMap.version?.code ?? null).points),
    [pathQuery.data, monitorMap.version?.code],
  )

  const labels = useMemo<Labels>(() => {
    const endpointById = new Map(endpoints.map((e) => [e.id, e.name || e.code]))
    const containerById = new Map((request?.details ?? []).map((d) => [d.containerId, d.containerBarcode ?? d.containerId.slice(0, 8)]))
    const endpoint = (id: string | null | undefined) => (id ? (endpointById.get(id) ?? id.slice(0, 8)) : '—')
    const container = (id: string | null | undefined) => (id ? (containerById.get(id) ?? id.slice(0, 8)) : '—')
    return {
      endpoint,
      container,
      value: (value) => {
        if (typeof value === 'string') {
          if (endpointById.has(value)) return endpointById.get(value)!
          if (containerById.has(value)) return containerById.get(value)!
        }
        return show(value)
      },
    }
  }, [endpoints, request])

  if (jobId === null || jobQuery.error || (!job && !jobQuery.isLoading)) {
    // Links from notifications can outlive their Job: say so in words, like the robot and request screens do.
    const error = jobQuery.error
    const notFound = error instanceof ApiError && (error.status === 404 || error.code === 'job_not_found')
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5 px-6 text-center">
        <h1 className="max-w-xl text-xl font-book">
          {notFound
            ? t('That job was not found. It may have been removed, or you may not have access to it.')
            : error
              ? t('The job could not be loaded.')
              : t('No job selected')}
        </h1>
        {error && !notFound ? <p className="-mt-2 text-sm text-muted">{errorText(error)}</p> : null}
        {inTechPortal ? (
          <Button variant="primary" onClick={() => navigate(-1)}>{t('Back')}</Button>
        ) : (
          <Link to="/monitor/jobs" className={buttonClass({ variant: 'primary' })}>{t('Back to jobs')}</Link>
        )}
      </div>
    )
  }

  if (!job) return <p className="px-10 py-8 text-sm text-muted">{t('Loading job…')}</p>

  const problem = explainJobProblem(job)
  const steps = allSteps(job)
  const groups = groupTasks(job.tasks)
  const done = steps.filter((s) => s.status === 'COMPLETED').length
  const progress = {
    done,
    total: steps.length,
    percent: steps.length === 0 ? 0 : Math.round((done / steps.length) * 100),
    current: Math.min(done + 1, steps.length),
  }
  const waiting = steps.find((s) => s.status === 'WAITING') ?? null
  const waited = waiting ? secondsBetween(waiting.startedAt) : null
  const elapsed = secondsBetween(job.startedAt, job.completedAt)

  // The map shows the movement: where the first pickup is, where the last drop-off is, and the robot between them.
  const originId = job.tasks.find((t) => t.stopAction === 'PICKUP' && t.stopEndpointId)?.stopEndpointId ?? null
  const destinationId = [...job.tasks].reverse().find((t) => t.stopAction === 'DROPOFF' && t.stopEndpointId)?.stopEndpointId ?? null
  const origin = endpoints.find((e) => e.id === originId) ?? null
  const destination = endpoints.find((e) => e.id === destinationId) ?? null
  const routeLabel = origin && destination ? `${origin.name || origin.code} → ${destination.name || destination.code}` : null
  const containerLabels = job.containers.map((c) => labels.container(c.containerId))

  const pose =
    robot && livePose && livePose.robotId === robot.id
      ? { x: livePose.x, y: livePose.y, yaw: livePose.yaw }
      : robot
        ? { x: robot.poseX, y: robot.poseY, yaw: robot.poseYaw }
        : null
  const mapRobots: MapRobot[] =
    robot && pose
      ? [
          {
            code: robot.code,
            status: robot.status,
            x: pose.x,
            y: pose.y,
            yaw: pose.yaw,
            alert: robot.status === 'ERROR' || (traffic.overlay?.quarantinedRobotCodes?.includes(robot.code) ?? false),
          },
        ]
      : []
  const movements: MapMovement[] =
    origin && destination ? [{ from: origin, to: destination, label: containerLabels[0] }] : []
  // Only the person-confirm of a waiting step is offered here; the backend refuses it in any other state. Handovers are
  // floor work (Staff, or an Admin standing in): a Technician gets no confirm buttons (the server answers 403).
  const canConfirm = job.status === 'RUNNING' && isIn(ROLES.adminOrStaff)
  const counts = issueCounts(jobIssues)
  const onBoard = job.containers.filter((c) => c.status === 'ONBOARD').map((c) => c.containerId)

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto flex min-h-full max-w-[1700px] flex-col px-10 pt-2 pb-10">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-3 self-start"
          onClick={() => (inTechPortal ? navigate(-1) : navigate('/monitor/requests'))}
        >
          <Icon name="arrowLeft" size={14} />{' '}{inTechPortal ? t('Back') : t('Transport requests')}</Button>

        <header className="mt-5 flex items-end justify-between gap-6">
          <div>
            <p className="text-sm text-muted">{t('Job of request')}{' '}<span className="font-mono text-ink-2">{request?.requestCode ?? '—'}</span>
              {job.tripNo && job.tripCount ? (
                <span className="ml-2 text-ink-2">· {t('Trip {no} of {total}', { no: job.tripNo, total: job.tripCount })}</span>
              ) : null}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <h1 className="text-4xl font-book">{job.jobNo}</h1>
              <StatusBadge tone={JOB_STATUS_TONE[job.status]} withDot>
                {job.status}
              </StatusBadge>
              {waiting ? <StatusBadge tone="amber">{t('Step waiting')}</StatusBadge> : null}
              {counts.open > 0 ? (
                <a href="#job-containers" className="hover:underline">
                  <StatusBadge tone={counts.blocking > 0 ? 'red' : 'amber'}>
                    {t('{count} open issues', { count: counts.open })
                      + (counts.blocking > 0 ? ` · ${t('{count} blocking a confirmation', { count: counts.blocking })}` : '')}
                  </StatusBadge>
                </a>
              ) : null}
              <ForRoles roles={ROLES.everyone}>
                <Button variant="outline" size="sm" onClick={() => setReportOpen(true)}>
                  <Icon name="alert" size={14} /> {t('Report an issue')}
                </Button>
              </ForRoles>
              {requestId ? (
                <ForRoles roles={ROLES.adminOrTechnician}>
                  <Link to={paths.journalOfRequest(requestId)} className={buttonClass({ variant: 'outline', size: 'sm' })}>
                    {t('Open the transport journal')}
                  </Link>
                </ForRoles>
              ) : null}
            </div>
          </div>
          <div className="flex flex-col items-end gap-2">
            <JobOperatorActions jobId={job.id} actions={job.availableActions ?? []} failureCode={job.failureCode} />
            <p className="text-sm text-muted">{t('Created at')}{' '}<span className="text-ink tabular-nums">{formatClock(job.createdAt)}</span>
            </p>
          </div>
        </header>

        {problem ? <FailureExplanation problem={problem} message={job.failureMessage} className="mt-6" /> : null}

        <div className="mt-8 grid grid-cols-[1fr_1.2fr_1fr] gap-4">
          <section className={cx(CARD, 'border-l-4 border-l-blue bg-blue-soft/40')}>
            <div className="flex items-center justify-between gap-3">
              <h2 className={CARD_LABEL}>{t('Assigned robot')}</h2>
              {robot ? (
                <StatusBadge tone={ROBOT_STATUS_TONE[robot.status]} withDot surface>
                  {robot.status}
                </StatusBadge>
              ) : null}
            </div>
            <p className="mt-3 text-2xl font-book">{robot?.code ?? t('Unassigned')}</p>
            <dl className="mt-4 flex gap-8 text-xs">
              <div>
                <dt className="text-muted">{t('Battery')}</dt>
                <dd className="mt-0.5 font-medium">{robot ? formatBattery(robot.batteryPercent) : '—'}</dd>
              </div>
              <div>
                <dt className="text-muted">{containerLabels.length > 1 ? t('Containers') : t('Container')}</dt>
                <dd className="mt-0.5 font-mono font-medium">{containerLabels.length > 0 ? containerLabels.join(', ') : '—'}</dd>
              </div>
            </dl>
          </section>

          <section className={cx(CARD, 'border-l-4 border-l-teal bg-teal-soft/40')}>
            <div className="flex items-center justify-between gap-3">
              <h2 className={CARD_LABEL}>{t('Progress')}</h2>
              <span className="text-xs text-muted tabular-nums">{t('Step {current} of {total}, {percent}%', { current: progress.current, total: progress.total, percent: progress.percent })}</span>
            </div>
            <p className="mt-3 text-2xl font-book">
              {waiting ? t('Waiting for {value}', { value: waiting.name || waiting.stepKey }) : (routeLabel ?? humanize(job.status))}
            </p>
            <div className="mt-6 flex h-1.5 overflow-hidden rounded-full bg-container-higher">
              <span className="bg-blue" style={{ width: `${progress.percent}%` }} />
              {waiting ? <span className="bg-amber" style={{ width: `${100 / Math.max(progress.total, 1)}%` }} /> : null}
            </div>
            <div className="mt-3 flex justify-between gap-4 text-xs text-muted">
              <span>{t('From')}{' '}{origin ? origin.name || origin.code : '—'}</span>
              <span>{t('To')}{' '}{destination ? destination.name || destination.code : '—'}</span>
            </div>
          </section>

          <section className={cx(CARD, 'border-l-4 border-l-amber bg-amber-soft/40')}>
            <h2 className={CARD_LABEL}>{t('Execution time')}</h2>
            <p className="mt-3 text-4xl font-book">{elapsed === null ? '—' : formatDuration(elapsed)}</p>
            <p className="mt-1 text-xs text-muted">{job.completedAt ? t('total') : job.startedAt ? t('elapsed') : t('not started yet')}</p>
            {waiting && waited !== null ? (
              <p className="mt-5 self-start rounded-full bg-amber-soft px-3 py-1 text-xs font-medium text-amber-ink">{t('Waiting for confirmation: {value}', { value: formatDuration(waited) })}</p>
            ) : null}
          </section>
        </div>

        <div id="job-containers">
          <JobContainersCard job={job} issues={jobIssues} containerLabel={labels.container} />
        </div>

        <DispatchPanel job={job} />

        <JobRecoveryPanel job={job} endpoints={endpoints} containerLabel={labels.container} />

        <div className="mt-4 grid flex-1 grid-cols-[1fr_1.05fr] items-start gap-4">
          <section className="rounded-lg border border-outline-soft border-l-4 border-l-purple bg-surface p-6 shadow-float">
            <header className="flex items-baseline justify-between gap-3">
              <h2 className="text-xl font-book">{t('Execution steps')}</h2>
              <span className="text-xs text-muted">
                {groups.length} {groups.length === 1 ? t('task') : t('tasks')}{t(', {total} steps', { total: progress.total })}</span>
            </header>

            <ExecutionSteps
              groups={groups}
              currentStepId={job.currentStepId}
              labels={labels}
              renderStep={(step) => (
                <StepRow
                  jobId={job.id}
                  step={step}
                  number={steps.indexOf(step) + 1}
                  defaultOpen={step.status === 'WAITING' || step.status === 'FAILED'}
                  labels={labels}
                  canConfirm={canConfirm}
                  issues={jobIssues}
                  onBoard={onBoard}
                />
              )}
            />

            <HandoverBatchPanel job={job} labels={labels} />
          </section>
          {reportOpen ? (
            <ContainerProblemDialog
              title={t('Report an issue about a container')}
              subtitle={t('Opens a CONTAINER issue. The container stays on the Job; a damaged or unsafe one is held where it is delivered. To take it off the Job use "Container failed" on its step.')}
              submitLabel={t('Report')}
              scope="HANDOVER"
              containers={job.containers.map((c) => ({ id: c.containerId, label: labels.container(c.containerId) }))}
              busy={reportIssue.isPending}
              error={reportError}
              onClose={() => {
                setReportOpen(false)
                setReportError(null)
              }}
              onSubmit={(choice) => reportIssue.mutate(choice)}
            />
          ) : null}

          {/* Stays in view while the (long) list of steps scrolls past it. */}
          <section className="sticky top-4 h-[min(680px,calc(100svh-2rem))] overflow-hidden rounded-lg border border-outline-soft bg-container shadow-float">
            <div className="absolute inset-0">
              <WarehouseMap
                yawUnit="rad"
                endpoints={endpoints}
                edges={monitorMap.geometry.edges}
                zones={monitorMap.geometry.zones}
                trafficOverlay={traffic.overlay}
                bounds={monitorMap.geometry.bounds}
                occupancyImageUrl={monitorMap.geometry.occupancyImageUrl}
                robots={mapRobots}
                layers={{ occupancy: true }}
                labels="focus"
                focusEndpointIds={[origin?.id, destination?.id].filter((id): id is string => Boolean(id))}
                movements={movements}
                trails={travelled.some((segment) => segment.length > 1) ? [{ segments: travelled }] : []}
                callouts={
                  waiting && pose
                    ? [
                        {
                          x: pose.x,
                          y: pose.y,
                          tone: 'warn',
                          lines: [t('Awaiting confirmation'), t('{value}, waited {value2}', { value: waiting.name || waiting.stepKey, value2: waited === null ? '—' : formatDuration(waited) })],
                        },
                      ]
                    : []
                }
              />
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
