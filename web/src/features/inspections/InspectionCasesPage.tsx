import { useCallback } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { SectionHead } from '@/features/management/SectionHead'
import { problemLabel } from '@/features/operations/containerProblems'
import { listInspectionCases } from '@/shared/api/inspections'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatRelativeTime } from '@/shared/lib/format'
import { pageCountOf } from '@/shared/lib/pagination'
import { useNotificationsHub } from '@/shared/realtime/useNotificationsHub'
import { controlClass } from '@/shared/ui/controlClass'
import { Pagination } from '@/shared/ui/Pagination'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { EmptyRow, Table, Td, Th, Tr } from '@/shared/ui/Table'
import { InspectionCaseDetail } from './InspectionCaseDetail'
import { CASE_STATUS, caseOutcome } from './inspectionModel'

const PAGE_SIZE = 50

/** Packages held at the quality inspection: their report, its approval, and the way on (by hand or by robot). */
export function InspectionCasesPage() {
  const { caseId } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const all = params.get('show') === 'all'
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '', 10) || 1)
  const open = (id?: string) => navigate({ pathname: `/operations/inspections${id ? `/${id}` : ''}`, search: params.toString() })

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['inspection-cases'] })
    void queryClient.invalidateQueries({ queryKey: ['inspection-case'] })
  }, [queryClient])
  useNotificationsHub({ transportRequestUpdated: refresh })

  const list = useQuery({
    queryKey: ['inspection-cases', all ? 'all' : 'open', page],
    queryFn: () => listInspectionCases({ status: all ? 'ALL' : 'OPEN', take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE }),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  })
  const items = list.data?.items ?? []
  const pageCount = pageCountOf(list.data?.total ?? 0, PAGE_SIZE)

  return (
    <div className="h-full overflow-auto">
      <div
        className={cx(
          'mx-auto px-4 pt-6 pb-16 sm:px-6 lg:px-10 lg:pt-8',
          caseId ? 'grid max-w-[1500px] grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_460px] xl:gap-8' : 'max-w-[1300px]',
        )}
      >
        <section className="min-w-0">
          <SectionHead
            title={t('Held at the inspection')}
            hint={t('Packages that failed the quality inspection stay there until their report is in, then go to a shelf or on to their gate.')}
          >
            <select
              className={controlClass('pill')}
              aria-label={t('Which packages')}
              value={all ? 'all' : 'open'}
              onChange={(event) => setParams(event.target.value === 'all' ? { show: 'all' } : {}, { replace: true })}
            >
              <option value="open">{t('Waiting now')}</option>
              <option value="all">{t('All, with the history')}</option>
            </select>
          </SectionHead>
          <div className={cx('overflow-x-auto', list.isPlaceholderData && 'opacity-60')}>
            <Table className="min-w-[760px]">
              <thead>
                <tr>
                  <Th>{t('Package')}</Th>
                  <Th>{t('Problem')}</Th>
                  <Th>{t('Where')}</Th>
                  <Th>{t('Request')}</Th>
                  <Th>{t('Since')}</Th>
                  <Th>{t('Status')}</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <Tr key={row.id} className={row.id === caseId ? 'bg-container-high' : undefined} onClick={() => open(row.id)}>
                    <Td tone="strong">
                      <button
                        type="button"
                        className="font-mono underline-offset-2 hover:underline"
                        onClick={(event) => {
                          event.stopPropagation()
                          open(row.id)
                        }}
                      >
                        {row.barcode ?? row.containerId.slice(0, 8)}
                      </button>
                    </Td>
                    <Td>{row.defects.map(problemLabel).join(', ')}</Td>
                    <Td>{row.endpointCode ?? '—'}</Td>
                    <Td>{row.requestCode}</Td>
                    <Td tone="faint">{formatRelativeTime(row.failedAt)}</Td>
                    <Td>
                      <StatusBadge tone={CASE_STATUS[row.status].tone} withDot>
                        {CASE_STATUS[row.status].label}
                      </StatusBadge>
                      {row.outcome ? <span className="mt-0.5 block text-xs text-muted">{caseOutcome(row.outcome)}</span> : null}
                    </Td>
                  </Tr>
                ))}
                {items.length === 0 ? (
                  <EmptyRow colSpan={6}>
                    {list.isLoading
                      ? t('Loading…')
                      : list.isError
                        ? t('Could not load the packages held at the inspection.')
                        : t('No package is held at the inspection.')}
                  </EmptyRow>
                ) : null}
              </tbody>
            </Table>
          </div>
          {pageCount > 1 ? (
            <div className="mt-6 flex justify-end">
              <Pagination
                page={Math.min(page, pageCount)}
                pageCount={pageCount}
                onChange={(next) => setParams({ ...(all ? { show: 'all' } : {}), page: String(next) }, { replace: true })}
              />
            </div>
          ) : null}
        </section>
        {caseId ? (
          <aside className="order-first self-start xl:sticky xl:top-4 xl:order-none xl:max-h-[calc(100svh-7rem)] xl:overflow-y-auto xl:rounded-md">
            <InspectionCaseDetail key={caseId} id={caseId} onClose={() => open()} onChanged={refresh} />
          </aside>
        ) : null}
      </div>
    </div>
  )
}
