import { useMemo, useState } from 'react'
import { useAuth } from '@/features/auth/authContext'
import { Can } from '@/features/auth/RequirePermission'
import { PERMISSIONS } from '@/shared/auth/permissions'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import type { WorkflowListItem, WorkflowStatus } from '@/shared/api/types'
import { createWorkflowVersion, deleteWorkflow, listWorkflows } from '@/shared/api/workflows'
import { cx } from '@/shared/lib/cx'
import { formatDateTimeWithYear } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { Icon } from '@/shared/ui/Icon'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { StaffHiddenBadge } from './StaffVisibilityToggle'
import { groupWorkflowVersions } from './workflowVersions'
import type { Tone } from '@/shared/ui/statusTones'
import { t } from '@/shared/i18n'
import './workflows.css'

const WORKFLOW_STATUS_TONE: Record<WorkflowStatus, Tone> = {
  DRAFT: 'amber',
  PUBLISHED: 'green',
  ARCHIVED: 'grey',
}

function WorkflowCard({
  workflow,
  deleting,
  onDelete,
  onNewVersion,
  versioning = false,
}: {
  workflow: WorkflowListItem
  deleting: boolean
  onDelete: () => void
  onNewVersion?: () => void
  versioning?: boolean
}) {
  const navigate = useNavigate()
  const canWrite = useAuth().can(PERMISSIONS.workflowWrite)
  const href = `/configure/workflows/${workflow.id}`
  const tone = WORKFLOW_STATUS_TONE[workflow.status]
  const tint =
    workflow.status === 'DRAFT'
      ? 'border-amber/40 bg-amber-soft/40'
      : workflow.status === 'ARCHIVED'
        ? 'border-outline-soft bg-container'
        : 'border-green/40 bg-green-soft/40'

  return (
    <article
      className={cx(
        'group flex cursor-pointer flex-col overflow-hidden rounded-lg border shadow-float transition-shadow duration-200 hover:shadow-md',
        tint,
      )}
      onClick={() => navigate(href)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          navigate(href)
        }
      }}
      role="link"
      tabIndex={0}
    >
      <div className="flex flex-1 flex-col gap-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate font-mono text-xs tracking-wide text-ink-2 uppercase">
              {workflow.code}
            </p>
            <h3 className="mt-1 truncate text-md font-book text-ink group-hover:text-ink">
              {workflow.name || workflow.code}
            </h3>
          </div>
          <span className="flex shrink-0 flex-col items-end gap-1">
            <StatusBadge tone={tone} withDot>
              {workflow.status}
            </StatusBadge>
            {workflow.staffVisible === false ? <StaffHiddenBadge /> : null}
          </span>
        </div>

        {workflow.description ? (
          <p className="line-clamp-2 text-sm text-ink-2">{workflow.description}</p>
        ) : (
          <p className="text-sm text-muted">{t('No description')}</p>
        )}

        <dl className="mt-auto grid grid-cols-2 gap-3 border-t border-outline-soft pt-4 text-xs">
          <div>
            <dt className="text-muted">{t('Version')}</dt>
            <dd className="mt-0.5 font-medium text-ink">v{workflow.versionNo}</dd>
          </div>
          <div>
            <dt className="text-muted">{t('Created')}</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {formatDateTimeWithYear(workflow.createdAt)}
            </dd>
          </div>
          <div className={workflow.archivedAt ? '' : 'col-span-2'}>
            <dt className="text-muted">{t('Published')}</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {formatDateTimeWithYear(workflow.publishedAt)}
            </dd>
          </div>
          {workflow.archivedAt ? (
            <div>
              <dt className="text-muted">{t('Replaced')}</dt>
              <dd className="mt-0.5 font-medium text-ink">{formatDateTimeWithYear(workflow.archivedAt)}</dd>
            </div>
          ) : null}
        </dl>
      </div>

      <div
        className="flex items-center justify-end gap-2 border-t border-outline-soft bg-surface/80 px-4 py-3"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <Can permission={PERMISSIONS.workflowWrite}>
          <Button variant="dangerGhost" size="sm" disabled={deleting} onClick={onDelete}>
            <Icon name="trash" size={14} /> {deleting ? t('Deleting…') : t('Delete')}
          </Button>
        </Can>
        <Button variant="surface" size="sm" onClick={() => navigate(href)}>
          {workflow.status !== 'DRAFT' || !canWrite ? t('View') : t('Edit')}
        </Button>
        {workflow.status === 'ARCHIVED' && onNewVersion ? (
          <Can permission={PERMISSIONS.workflowWrite}>
            <Button variant="primary" size="sm" disabled={versioning} onClick={onNewVersion}>
              {versioning ? t('Creating…') : t('New version from this one')}
            </Button>
          </Can>
        ) : null}
        {workflow.status === 'DRAFT' ? (
          <Button variant="primary" size="sm" onClick={() => navigate(href)}>{t('Open to publish')}</Button>
        ) : null}
      </div>
    </article>
  )
}

export function WorkflowsListPage() {
  const navigate = useNavigate()
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['workflows'],
    queryFn: () => listWorkflows(),
  })

  const queryClient = useQueryClient()
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteWorkflow(id),
    onMutate: () => setDeleteError(null),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['workflows'] }),
    onError: (err: Error) => setDeleteError(err.message),
  })

  // Bring an older version back: a new DRAFT copied from it, published by hand like any draft.
  const versionMutation = useMutation({
    mutationFn: (id: string) => createWorkflowVersion(id),
    onMutate: () => setDeleteError(null),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ['workflows'] })
      navigate(`/configure/workflows/${created.id}`)
    },
    onError: (err: Error) => setDeleteError(err.message),
  })
  const [showArchived, setShowArchived] = useState(false)

  function confirmDelete(workflow: WorkflowListItem) {
    const label = `${workflow.code} v${workflow.versionNo}`
    const note = workflow.status === 'PUBLISHED' ? t(' It is published: transport requests can no longer pick it.') : ''
    if (window.confirm(t('Delete workflow {label}?{note} This cannot be undone.', { label, note }))) deleteMutation.mutate(workflow.id)
  }

  const items = data?.items ?? []
  const groups = useMemo(() => groupWorkflowVersions(data?.items ?? []), [data])
  const stats = useMemo(() => {
    const list = data?.items ?? []
    const draft = list.filter((w) => w.status === 'DRAFT').length
    const published = list.filter((w) => w.status === 'PUBLISHED').length
    return { total: groups.codes, draft, published }
  }, [data, groups])

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-[1500px] px-10 pt-8 pb-16">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-4xl font-book">{t('Workflows')}</h1>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="surface" disabled={isFetching} onClick={() => refetch()}>
              <Icon name="refresh" size={15} />{' '}{t('Refresh')}</Button>
            <Can permission={PERMISSIONS.workflowWrite}>
              <Button variant="primary" onClick={() => navigate('/configure/workflows/new')}>
                <Icon name="plus" size={15} />{' '}{t('New workflow')}</Button>
            </Can>
          </div>
        </header>

        <div className="mt-8 grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-outline-soft bg-surface px-5 py-4 shadow-float">
            <p className="text-xs text-muted">{t('Total templates')}</p>
            <p className="mt-1 text-2xl font-book text-ink">{stats.total}</p>
          </div>
          <div className="rounded-lg border border-amber/30 bg-amber-soft/40 px-5 py-4 shadow-float">
            <p className="text-xs text-amber-ink">{t('Draft')}</p>
            <p className="mt-1 text-2xl font-book text-ink">{stats.draft}</p>
          </div>
          <div className="rounded-lg border border-green/30 bg-green-soft/40 px-5 py-4 shadow-float">
            <p className="text-xs text-green-ink">{t('Published')}</p>
            <p className="mt-1 text-2xl font-book text-ink">{stats.published}</p>
          </div>
        </div>

        {isLoading && (
          <p className="mt-10 text-sm text-muted">{t('Loading workflow templates…')}</p>
        )}

        {deleteError && (
          <div
            role="alert"
            className="mt-10 flex items-start justify-between gap-4 rounded-lg border border-red/30 bg-red-soft/50 px-5 py-4 text-sm text-red-ink"
          >
            <span>{deleteError}</span>
            <button type="button" className="shrink-0 underline" onClick={() => setDeleteError(null)}>{t('Dismiss')}</button>
          </div>
        )}

        {error && (
          <div className="mt-10 rounded-lg border border-red/30 bg-red-soft/50 px-5 py-4 text-sm text-red-ink">
            {(error as Error).message}
          </div>
        )}

        {data && items.length === 0 && (
          <div className="mt-10 flex min-h-56 flex-col items-center justify-center rounded-lg border border-dashed border-outline bg-container px-6 py-12 text-center">
            <Icon name="workflow" size={28} className="text-muted" />
            <h2 className="mt-4 text-xl font-book text-ink">{t('No workflows yet')}</h2>
            <p className="mt-2 max-w-md text-sm text-ink-2">{t('Create a draft template, bind step inputs from metadata, then publish when it is ready for TransportRequests.')}</p>
            <Can permission={PERMISSIONS.workflowWrite}>
              <Button
                className="mt-6"
                variant="primary"
                onClick={() => navigate('/configure/workflows/new')}
              >
                <Icon name="plus" size={15} />{' '}{t('Create first workflow')}</Button>
            </Can>
          </div>
        )}

        {items.length > 0 && (
          <section className="mt-10">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-xl font-book">{t('All templates')}</h2>
              <Can permission={PERMISSIONS.workflowWrite}>
                <Link
                  to="/configure/workflows/new"
                  className="text-sm text-ink-2 transition-colors hover:text-ink"
                >{t('+ Add another')}</Link>
              </Can>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {groups.current.map((workflow) => (
                <WorkflowCard
                  key={workflow.id}
                  workflow={workflow}
                  deleting={deleteMutation.isPending && deleteMutation.variables === workflow.id}
                  onDelete={() => confirmDelete(workflow)}
                  onNewVersion={() => versionMutation.mutate(workflow.id)}
                  versioning={versionMutation.isPending && versionMutation.variables === workflow.id}
                />
              ))}
            </div>
          </section>
        )}

        {groups.archived.length > 0 && (
          <section className="mt-10">
            <button
              type="button"
              className="mb-4 flex items-center gap-2 text-xl font-book text-ink-2 hover:text-ink"
              aria-expanded={showArchived}
              onClick={() => setShowArchived((v) => !v)}
            >
              <Icon name={showArchived ? 'chevronDown' : 'chevronRight'} size={16} />
              {t('Older versions ({count})', { count: groups.archived.length })}
            </button>
            {showArchived ? (
              <>
                <p className="mb-4 text-sm text-muted">{t('Replaced when a newer version was published. New transport requests cannot pick them; open one to read it, or create a new version from it to bring it back.')}</p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {groups.archived.map((workflow) => (
                    <WorkflowCard
                      key={workflow.id}
                      workflow={workflow}
                      deleting={deleteMutation.isPending && deleteMutation.variables === workflow.id}
                      onDelete={() => confirmDelete(workflow)}
                      onNewVersion={() => versionMutation.mutate(workflow.id)}
                      versioning={versionMutation.isPending && versionMutation.variables === workflow.id}
                    />
                  ))}
                </div>
              </>
            ) : null}
          </section>
        )}
      </div>
    </div>
  )
}
