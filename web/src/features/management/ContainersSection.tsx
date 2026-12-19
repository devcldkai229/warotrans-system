import { containerLabels, printLabelSheet, qrPayload } from '@/features/labels/printLabels'
import { issueContainerLabels } from '@/shared/api/warehouses'
import { ApiError } from '@/shared/api/client'
import { useRef, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/authContext'
import type { ContainerStatus, StorageLocationView } from '@/shared/api/contracts'
import { hasRole, ROLES } from '@/shared/auth/roles'
import { cx } from '@/shared/lib/cx'
import { formatIsoDateTime, humanize } from '@/shared/lib/format'
import { pageCountOf } from '@/shared/lib/pagination'
import { useClampedPage, usePagedSearchParams, useSearchParam } from '@/shared/lib/usePagedSearchParams'
import { Button } from '@/shared/ui/Button'
import { SearchInput } from '@/shared/ui/Field'
import { controlClass } from '@/shared/ui/controlClass'
import { Pagination } from '@/shared/ui/Pagination'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { CONTAINER_STATUS_TONE } from '@/shared/ui/statusTones'
import { EmptyRow, Table, Td, Th, Tr } from '@/shared/ui/Table'
import { listManagedContainers, resetAllContainers, type ManagedContainer } from './api'
import { evidenceApi } from '@/shared/api/evidence'
import { ContainerPhysicalDialog } from './ContainerPhysicalDialog'
import { putAwayBlock } from './putAway'
import { PutAwayDialog } from './PutAwayDialog'
import { RecoverContainerDialog } from './RecoverContainerDialog'
import { SectionHead } from './SectionHead'
import { VOUCHERS_KEY } from './stockVouchers'
import { t } from '@/shared/i18n'

const STATUSES: ContainerStatus[] = [
  'CREATED',
  'PACKED',
  'RESERVED',
  'IN_TRANSIT',
  'STORED',
  'HOLD',
  'EMPTY',
  'OUT_OF_SERVICE',
  'ISSUED',
]
const PAGE_SIZE = 50

/**
 * warehouse.containers: Containers are created by the receiving flow and their status changes only through the
 * Container lifecycle (CREATED -> PACKED -> RESERVED -> IN_TRANSIT -> STORED, rules/02). Two actions name a shelf: for a
 * Container that lost its place after a failed or cancelled Job (WH-01), and, by an Administrator, for several received
 * ones put away by hand against their confirmed inbound voucher. The server searches, filters by
 * status and pages, so every Container can be reached.
 */
export function ContainersSection({ locations, onChanged }: { locations: StorageLocationView[]; onChanged: () => void }) {
  const { capabilities } = useAuth()
  const mayRecover = hasRole(capabilities, ROLES.adminOrStaff)
  const mayCreate = hasRole(capabilities, ROLES.adminOrStaff)
  const mayReset = hasRole(capabilities, ROLES.admin)
  const mayPutAway = hasRole(capabilities, ROLES.admin)
  const [resetting, setResetting] = useState(false)
  // Pre-printed labels: codes are reserved now; each becomes a container when the phone scans it with a product.
  const printBlankLabels = async () => {
    const answer = window.prompt(t('How many blank labels? (1-200)'), '24')
    const count = Number.parseInt(answer ?? '', 10)
    if (!Number.isInteger(count) || count < 1 || count > 200) return
    const { codes } = await issueContainerLabels(count)
    printLabelSheet(containerLabels(codes, 'WaroTrans', new Date().toLocaleDateString('vi-VN')), t('Blank container labels'))
  }
  const [recovering, setRecovering] = useState<ManagedContainer | null>(null)
  const [measuring, setMeasuring] = useState<ManagedContainer | null>(null)
  // Chosen for a put-away by hand; kept while paging and searching.
  const [chosen, setChosen] = useState<Map<string, ManagedContainer>>(() => new Map())
  const [placing, setPlacing] = useState(false)
  const [placed, setPlaced] = useState<string | null>(null)
  const queryClient = useQueryClient()

  const { params, page, setParam, setPage } = usePagedSearchParams()
  const { text, setText, search } = useSearchParam(params, setParam)
  const status = (STATUSES as string[]).includes(params.get('status') ?? '') ? (params.get('status') as ContainerStatus) : ''

  const listing = useQuery({
    queryKey: ['management-containers', search, status, page],
    queryFn: () =>
      listManagedContainers({ search: search || undefined, status: status || undefined, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  })
  const containers = listing.data?.items ?? []
  const total = listing.data?.total ?? 0
  const pageCount = pageCountOf(total, PAGE_SIZE)
  const firstShown = (page - 1) * PAGE_SIZE + 1
  useClampedPage(page, pageCount, listing.data !== undefined && !listing.isPlaceholderData, setPage)

  const top = useRef<HTMLDivElement>(null)
  const goToPage = (target: number) => {
    setPage(target)
    top.current?.scrollIntoView({ block: 'start' })
  }
  const changed = () => {
    void queryClient.invalidateQueries({ queryKey: ['management-containers'] })
    onChanged()
  }

  // Demo reset (Admin): every container back to CREATED, its requests, jobs and inbound vouchers deleted.
  const resetAll = async () => {
    if (!window.confirm(t('Reset every container to CREATED? Their transport requests, jobs, inbound vouchers, transport journals, issues and notifications are deleted for good.'))) return
    setResetting(true)
    try {
      const r = await resetAllContainers()
      // Then the transport journals (Evidence Recorder): only after the Host reset went through (it refuses while work runs).
      const j = await evidenceApi.resetJournals()
      changed()
      void queryClient.invalidateQueries()
      window.alert(t('{containers} containers reset; {requests} transport requests, {jobs} jobs, {vouchers} vouchers and {journals} transport journals deleted.', {
        containers: r.containers, requests: r.transportRequests, jobs: r.jobs, vouchers: r.stockVouchers, journals: j.journals,
      }))
    } catch (error) {
      window.alert(error instanceof ApiError ? error.message : String(error))
    } finally {
      setResetting(false)
    }
  }

  const choose = (items: ManagedContainer[], on: boolean) => {
    setPlaced(null)
    setChosen((current) => {
      const next = new Map(current)
      for (const item of items) {
        if (on) next.set(item.id, item)
        else next.delete(item.id)
      }
      return next
    })
  }
  const choosable = mayPutAway ? containers.filter((item) => putAwayBlock(item) === null) : []
  const allChosen = choosable.length > 0 && choosable.every((item) => chosen.has(item.id))
  const columns = mayPutAway ? 9 : 8

  const warehouseName = listing.data?.warehouseName
  const filtered = Boolean(search || status)

  return (
    <div ref={top} className="scroll-mt-4">
      <SectionHead title={t('Containers')} hint={warehouseName ?? undefined}>
        <SearchInput className="w-72" placeholder={t('Search barcode, SKU or product')} value={text} onChange={setText} />
        <select
          className={controlClass('pill')}
          aria-label={t('Filter by status')}
          value={status}
          onChange={(event) => setParam('status', event.target.value)}
        >
          <option value="">{t('All statuses')}</option>
          {STATUSES.map((value) => (
            <option key={value} value={value}>
              {humanize(value)}
            </option>
          ))}
        </select>
        {containers.length > 0 ? (
          <Button variant="ghost" onClick={() => printLabelSheet(containers.map((item) => ({ code: item.barcode, qr: qrPayload('CONTAINER', item.barcode), title: item.productName, subtitle: item.sku })), t('Container labels'))}>
            {t('Print labels')}
          </Button>
        ) : null}
        {mayCreate ? (
          <Button variant="tonal" onClick={() => void printBlankLabels()}>{t('Print blank labels')}</Button>
        ) : null}
        {mayReset ? (
          <Button variant="danger" disabled={resetting} onClick={() => void resetAll()}>
            {resetting ? t('Resetting…') : t('Reset containers')}
          </Button>
        ) : null}
      </SectionHead>

      {chosen.size > 0 ? (
        <div className="mb-3 flex items-center gap-3 rounded-md border border-outline-soft bg-container px-4 py-2 text-sm">
          <span>{t('{count} containers chosen', { count: chosen.size })}</span>
          <Button size="sm" variant="primary" onClick={() => setPlacing(true)}>{t('Put on shelf')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setChosen(new Map())}>{t('Clear')}</Button>
        </div>
      ) : null}
      {placed ? <p className="mb-3 text-sm text-ink-2" role="status">{placed}</p> : null}

      <div className={cx('transition-opacity duration-200', listing.isPlaceholderData && 'opacity-60')}>
        <Table>
          <thead>
            <tr>
              {mayPutAway ? (
                <Th>
                  <input
                    type="checkbox"
                    aria-label={t('Choose every container on this page that can be put on a shelf')}
                    disabled={choosable.length === 0}
                    checked={allChosen}
                    onChange={(event) => choose(choosable, event.target.checked)}
                  />
                </Th>
              ) : null}
              <Th>{t('Barcode')}</Th>
              <Th>{t('Product')}</Th>
              <Th align="right">{t('Quantity')}</Th>
              <Th>{t('Status')}</Th>
              <Th>{t('Location')}</Th>
              <Th>{t('Supplier package')}</Th>
              <Th align="right">{t('Updated')}</Th>
              <Th align="right">{mayRecover ? t('Action') : ''}</Th>
            </tr>
          </thead>
          <tbody>
            {containers.map((item) => (
              <Tr key={item.id}>
                {mayPutAway ? (
                  <Td>
                    <span title={putAwayBlock(item) ?? undefined}>
                      <input
                        type="checkbox"
                        aria-label={t('Choose {barcode}', { barcode: item.barcode })}
                        disabled={putAwayBlock(item) !== null}
                        checked={chosen.has(item.id)}
                        onChange={(event) => choose([item], event.target.checked)}
                      />
                    </span>
                  </Td>
                ) : null}
                <Td className="font-mono text-xs">{item.barcode}</Td>
                <Td>
                  <span className="font-medium text-ink">{item.productName}</span>{' '}
                  <span className="font-mono text-xs text-muted">{item.sku}</span>
                </Td>
                <Td align="right" className="tabular-nums">{item.contentsQuantity ?? '—'}</Td>
                <Td>
                  <StatusBadge tone={CONTAINER_STATUS_TONE[item.status]}>{item.status}</StatusBadge>
                </Td>
                <Td tone="faint">{item.locationCode ?? '—'}</Td>
                <Td tone="faint" className="font-mono text-xs">
                  {item.supplierPackageBarcode ?? '—'}
                </Td>
                <Td align="right" tone="faint">
                  {formatIsoDateTime(item.updatedAt)}
                </Td>
                <Td align="right">
                  {mayRecover && !item.inActiveTransport && (item.status === 'IN_TRANSIT' || item.status === 'HOLD') ? (
                    <Button size="sm" variant="ghost" onClick={() => setRecovering(item)}>
                      Recover
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" onClick={() => setMeasuring(item)}>
                    Size
                  </Button>
                </Td>
              </Tr>
            ))}
            {containers.length === 0 ? (
              <EmptyRow colSpan={columns}>
                {listing.isPending
                  ? t('Loading containers…')
                  : listing.isError
                    ? t('Could not load containers. Check that the API is running, then reload.')
                    : warehouseName === null
                      ? t('No active warehouse yet, so there are no containers to show.')
                      : filtered
                        ? t('No containers match this filter.')
                        : t('No containers in this warehouse yet.')}
              </EmptyRow>
            ) : null}
          </tbody>
        </Table>
      </div>

      {containers.length > 0 ? (
        <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
          <p className="text-xs text-muted">
            {t('Showing {from}–{to} of {total}', { from: firstShown, to: firstShown + containers.length - 1, total })}
          </p>
          <Pagination page={Math.min(page, pageCount)} pageCount={pageCount} onChange={goToPage} />
        </div>
      ) : null}

      {measuring ? <ContainerPhysicalDialog container={measuring} onClose={() => setMeasuring(null)} /> : null}
      {placing && chosen.size > 0 ? (
        <PutAwayDialog
          containers={[...chosen.values()]}
          locations={locations}
          onClose={() => setPlacing(false)}
          onDone={(result) => {
            setPlacing(false)
            setChosen(new Map())
            setPlaced([
              t('{count} containers are on {shelf}.', { count: result.stored, shelf: result.storageLocationCode }),
              ...result.vouchers.map((voucher) =>
                voucher.remaining > 0
                  ? t('{code}: {done}/{total} received, {remaining} left.', { code: voucher.code, done: voucher.done, total: voucher.total, remaining: voucher.remaining })
                  : t('{code}: everything received.', { code: voucher.code }),
              ),
            ].join(' '))
            void queryClient.invalidateQueries({ queryKey: VOUCHERS_KEY })
            void queryClient.invalidateQueries({ queryKey: ['management-inventory'] })
            changed()
          }}
        />
      ) : null}
      {recovering ? (
        <RecoverContainerDialog
          container={recovering}
          locations={locations}
          onClose={() => setRecovering(null)}
          onRecovered={changed}
        />
      ) : null}
    </div>
  )
}
