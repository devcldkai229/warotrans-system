import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { outcomeOptions, outcomeResult, problemLabel } from '@/features/operations/containerProblems'
import {
  approveInspectionCase,
  getInspectionCase,
  handCarryInspectionCase,
  listInspectionCases,
  redeliverInspectionCases,
  rejectInspectionCase,
  reportInspectionCase,
  uploadIssuePhoto,
  type InspectionCase,
  type InspectionReport,
  type PhotoStage,
} from '@/shared/api/inspections'
import { getIssue, type ContainerOutcome } from '@/shared/api/operations'
import { listStorageLocations } from '@/shared/api/warehouses'
import { t } from '@/shared/i18n'
import { cx } from '@/shared/lib/cx'
import { formatIsoDateTime } from '@/shared/lib/format'
import { Button, IconButton } from '@/shared/ui/Button'
import { controlClass } from '@/shared/ui/controlClass'
import { Field, FormError } from '@/shared/ui/Field'
import { Icon } from '@/shared/ui/Icon'
import { StatusBadge } from '@/shared/ui/StatusBadge'
import { CASE_STATUS, caseOutcome, needsApproval, reportBlock, sameTrip } from './inspectionModel'
import { IssuePhoto } from './IssuePhoto'

const MAX_PHOTOS_PER_STAGE = 3
const errorText = (error: unknown) => (error instanceof Error ? error.message : t('It could not be saved.'))

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd>{children}</dd>
    </>
  )
}

/** One package held at the inspection: what happened, its photos, and whatever comes next for it. */
export function InspectionCaseDetail({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const found = useQuery({ queryKey: ['inspection-case', id], queryFn: () => getInspectionCase(id), refetchInterval: 15_000 })
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const act = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setError(null),
    onError: (failure) => setError(errorText(failure)),
    onSettled: onChanged,
  })

  if (found.isLoading) return <p className="text-sm text-muted">{t('Loading…')}</p>
  if (!found.data) return <p className="text-sm text-muted">{t('This package is not available to you.')}</p>
  const row = found.data
  const status = CASE_STATUS[row.status]
  const target = row.originalStorageLocationCode ?? row.originalEndpointCode ?? '—'

  return (
    <div className="rounded-md bg-surface p-5 shadow-float">
      <div className="flex items-center gap-3">
        <h2 className="min-w-0 flex-1 truncate font-mono text-xl font-book">{row.barcode ?? row.containerId.slice(0, 8)}</h2>
        <StatusBadge tone={status.tone} withDot>
          {status.label}
        </StatusBadge>
        <IconButton size="sm" aria-label={t('Close')} onClick={onClose}>
          <Icon name="close" size={16} />
        </IconButton>
      </div>
      <dl className="mt-4 grid grid-cols-[130px_1fr] gap-y-1.5 text-sm">
        <Row label={t('Problem')}>
          {row.defects.map(problemLabel).join(', ')}
          <span className="block text-xs text-muted">{row.failureNote}</span>
        </Row>
        <Row label={t('Where')}>{row.endpointCode ?? '—'}</Row>
        <Row label={t('Failed')}>
          {formatIsoDateTime(row.failedAt)}
          {row.failedByName ? ` · ${row.failedByName}` : ''}
        </Row>
        <Row label={t('Request')}>
          <Link className="underline" to={`/monitor/requests?requestId=${row.transportRequestId}`}>
            {row.requestCode}
          </Link>
          {' · '}
          <Link className="underline" to={`/monitor/jobs/${row.jobId}`}>
            {row.jobNo}
          </Link>
        </Row>
        <Row label={t('Was going to')}>
          {target}
          {row.shelfOnly ? (
            <span className="block text-xs text-amber-ink">{t('The request was cancelled: it may only go back to a shelf.')}</span>
          ) : null}
        </Row>
        {row.disposition ? (
          <Row label={t('Report')}>
            {outcomeResult(row.disposition, row.defects[0])}
            {row.goodQuantity != null ? ` (${row.goodQuantity})` : ''}
            <span className="block text-xs text-muted">
              {row.reportNote}
              {row.reportedAt ? ` · ${row.reportedByName ?? ''} ${formatIsoDateTime(row.reportedAt)}` : ''}
            </span>
          </Row>
        ) : null}
        {row.approvalRequired && row.decidedAt ? (
          <Row label={t('Decided')}>{`${row.decidedByName ?? ''} ${formatIsoDateTime(row.decidedAt)}`}</Row>
        ) : null}
        {row.redeliveryJobId ? (
          <Row label={t('New trip')}>
            <Link className="underline" to={`/monitor/jobs/${row.redeliveryJobId}`}>
              {row.redeliveryJobNo}
            </Link>
            {row.destinationCode ? ` → ${row.destinationCode}` : ''}
          </Row>
        ) : null}
        {row.outcome ? <Row label={t('Result')}>{caseOutcome(row.outcome)}</Row> : null}
      </dl>

      {row.status === 'AWAITING_REPORT' && row.rejectionReason ? (
        <p role="alert" className="mt-4 rounded-sm bg-amber-soft px-3 py-2 text-sm text-amber-ink">
          {t('The report was sent back: {reason}', { reason: row.rejectionReason })}
        </p>
      ) : null}

      <CasePhotos row={row} onChanged={onChanged} />

      {row.actions.includes('REPORT') ? (
        <ReportForm row={row} busy={act.isPending} onSend={(body) => act.mutate(() => reportInspectionCase(row.id, body))} />
      ) : null}

      {row.actions.includes('APPROVE') ? (
        <div className="mt-5 flex flex-col gap-2">
          <p className="text-sm">{t('These goods leave the stock when you approve.')}</p>
          <textarea
            className={controlClass('area')}
            rows={2}
            maxLength={500}
            placeholder={t('Reason (required to send it back)')}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <div className="flex gap-2">
            <Button variant="primary" disabled={act.isPending} onClick={() => act.mutate(() => approveInspectionCase(row.id))}>
              {t('Approve')}
            </Button>
            <Button
              variant="surface"
              disabled={act.isPending || !reason.trim()}
              onClick={() => act.mutate(() => rejectInspectionCase(row.id, reason.trim()))}
            >
              {t('Send it back')}
            </Button>
          </div>
        </div>
      ) : null}

      {row.actions.includes('HAND_CARRY') || row.actions.includes('REDELIVER') ? (
        <WayOn row={row} target={target} busy={act.isPending} onAct={(action) => act.mutate(action)} />
      ) : null}
      {error ? (
        <div className="mt-3">
          <FormError>{error}</FormError>
        </div>
      ) : null}
    </div>
  )
}

function CasePhotos({ row, onChanged }: { row: InspectionCase; onChanged: () => void }) {
  const queryClient = useQueryClient()
  const issue = useQuery({ queryKey: ['issue', row.issueId], queryFn: () => getIssue(row.issueId!), enabled: row.issueId !== null })
  const [error, setError] = useState<string | null>(null)
  const upload = useMutation({
    mutationFn: ({ file, stage }: { file: File; stage: PhotoStage }) => uploadIssuePhoto(row.issueId!, file, stage),
    onSuccess: (updated) => {
      setError(null)
      queryClient.setQueryData(['issue', row.issueId], updated)
      onChanged()
    },
    onError: (failure) => setError(errorText(failure)),
  })

  if (!row.issueId) {
    return <p className="mt-4 text-xs text-muted">{t('Its issue is being made; photos can be added in a moment.')}</p>
  }

  const photos = (issue.data?.evidence ?? []).filter((e) => e.kind === 'PHOTO' && e.uri)
  const section = (stage: PhotoStage, title: string) => {
    const shown = photos.filter((e) => (e.stage ?? 'BEFORE') === stage)
    return (
      <div>
        <h3 className="text-xs font-medium text-ink-2">{title}</h3>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {shown.map((e) => (
            <IssuePhoto key={e.uri} uri={e.uri!} label={title} />
          ))}
          {shown.length === 0 ? <span className="text-xs text-muted">{t('No photo yet.')}</span> : null}
          {row.actions.includes('REPORT') && shown.length < MAX_PHOTOS_PER_STAGE ? (
            <label
              className={cx(
                'cursor-pointer rounded-full bg-container-high px-3 py-1.5 text-xs hover:bg-container-highest',
                upload.isPending && 'pointer-events-none opacity-50',
              )}
            >
              {upload.isPending && upload.variables?.stage === stage ? t('Sending…') : t('Add a photo')}
              <input
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) upload.mutate({ file, stage })
                }}
              />
            </label>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="mt-5 flex flex-col gap-3">
      {section('BEFORE', t('Photos of the problem'))}
      {section('AFTER', t('Photos after it was dealt with'))}
      {error ? <FormError>{error}</FormError> : null}
    </div>
  )
}

function ReportForm({ row, busy, onSend }: { row: InspectionCase; busy: boolean; onSend: (body: InspectionReport) => void }) {
  const [disposition, setDisposition] = useState<ContainerOutcome | ''>('')
  const [quantity, setQuantity] = useState('')
  const [note, setNote] = useState('')
  const [scanned, setScanned] = useState('')
  const blocked = reportBlock(row, { disposition, note, scanned, quantity })

  return (
    <form
      className="mt-5 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (blocked || !disposition) return
        onSend({
          disposition,
          note: note.trim(),
          goodQuantity: disposition === 'ADJUST_QUANTITY' ? Number.parseFloat(quantity) : undefined,
          scannedBarcode: scanned.trim() || undefined,
        })
      }}
    >
      <fieldset className="rounded-sm border border-outline-soft p-3">
        <legend className="px-1 text-xs font-medium">{t('What was done with the goods')}</legend>
        <div className="flex flex-col gap-1.5">
          {outcomeOptions(row.defects[0], row.allowedDispositions).map((o) => (
            <label key={o.value} className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="radio"
                name="disposition"
                className="mt-1"
                checked={disposition === o.value}
                onChange={() => setDisposition(o.value)}
              />
              <span>
                {o.label}
                <span className="block text-xs text-muted">{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {disposition === 'ADJUST_QUANTITY' ? (
        <Field label={t('Counted quantity')}>
          <input
            type="number"
            min="0"
            step="any"
            className={controlClass()}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
      ) : null}
      {disposition !== 'LOST' ? (
        <Field label={t('Barcode of the package')}>
          <input className={controlClass()} value={scanned} onChange={(event) => setScanned(event.target.value)} />
        </Field>
      ) : null}
      <Field label={t('What you found and did')}>
        <textarea className={controlClass('area')} rows={3} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
      {blocked ? <p className="text-xs text-muted">{blocked}</p> : null}
      <Button type="submit" variant="primary" disabled={busy || blocked !== null}>
        {needsApproval(disposition) ? t('Send the report and take it out of the stock') : t('Send the report')}
      </Button>
    </form>
  )
}

interface WayOnProps {
  row: InspectionCase
  target: string
  busy: boolean
  onAct: (action: () => Promise<unknown>) => void
}

/** The goods may leave: a robot fetches them in a new trip of the same request, or a person carried them to a shelf. */
function WayOn({ row, target, busy, onAct }: WayOnProps) {
  const [way, setWay] = useState<'ROBOT' | 'HAND'>('ROBOT')
  const [toShelf, setToShelf] = useState(false)
  const [shelfId, setShelfId] = useState('')
  const [scanned, setScanned] = useState('')
  const [also, setAlso] = useState<string[]>([])
  const shelves = useQuery({
    queryKey: ['storage-locations', row.warehouseId, 'active'],
    queryFn: () => listStorageLocations({ warehouseId: row.warehouseId, activeOnly: true }),
  })
  const siblings = useQuery({
    queryKey: ['inspection-cases', 'request', row.transportRequestId],
    queryFn: () => listInspectionCases({ status: 'CLEARED', transportRequestId: row.transportRequestId, take: 200 }),
  })
  const together = sameTrip(row, siblings.data?.items ?? [])
  const needsShelf = way === 'HAND' || toShelf || row.shelfOnly
  const scanOk = way === 'ROBOT' || scanned.trim().toUpperCase() === (row.barcode ?? '').toUpperCase()

  function submit() {
    if (way === 'HAND') {
      onAct(() => handCarryInspectionCase(row.id, { storageLocationId: shelfId, levelNo: 1, scannedBarcode: scanned.trim() }))
      return
    }
    const caseIds = [row.id, ...together.filter((c) => also.includes(c.id)).map((c) => c.id)]
    onAct(() =>
      redeliverInspectionCases(
        needsShelf ? { caseIds, destination: 'SHELF', storageLocationId: shelfId, levelNo: 1 } : { caseIds, destination: 'ORIGINAL' },
      ),
    )
  }

  return (
    <form
      className="mt-5 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <h3 className="text-sm font-medium">{t('Take it away from the inspection')}</h3>
      <div className="flex gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" name="way" checked={way === 'ROBOT'} onChange={() => setWay('ROBOT')} /> {t('A robot comes here')}
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name="way" checked={way === 'HAND'} onChange={() => setWay('HAND')} /> {t('Carried by hand')}
        </label>
      </div>
      {way === 'ROBOT' && !row.shelfOnly ? (
        <Field label={t('Destination')}>
          <select
            className={controlClass()}
            value={toShelf ? 'shelf' : 'original'}
            onChange={(event) => setToShelf(event.target.value === 'shelf')}
          >
            <option value="original">{t('As the request wanted: {place}', { place: target })}</option>
            <option value="shelf">{row.originalIsShelf ? t('Another shelf') : t('Back to a shelf, not shipped')}</option>
          </select>
        </Field>
      ) : null}
      {needsShelf ? (
        <Field label={t('Shelf')}>
          <select className={controlClass()} value={shelfId} onChange={(event) => setShelfId(event.target.value)}>
            <option value="">{t('Choose a shelf')}</option>
            {(shelves.data?.items ?? []).map((shelf) => (
              <option key={shelf.id} value={shelf.id}>{`${shelf.code} · ${shelf.name}`}</option>
            ))}
          </select>
        </Field>
      ) : null}
      {way === 'HAND' ? (
        <Field label={t('Barcode of the package')}>
          <input className={controlClass()} value={scanned} onChange={(event) => setScanned(event.target.value)} />
        </Field>
      ) : null}
      {way === 'ROBOT' && together.length > 0 ? (
        <fieldset className="rounded-sm border border-outline-soft p-3 text-sm">
          <legend className="px-1 text-xs font-medium">{t('On the same trip')}</legend>
          {together.map((other) => (
            <label key={other.id} className="flex items-center gap-2 py-0.5">
              <input
                type="checkbox"
                checked={also.includes(other.id)}
                onChange={(event) => setAlso(event.target.checked ? [...also, other.id] : also.filter((x) => x !== other.id))}
              />
              <span className="font-mono">{other.barcode}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <Button type="submit" variant="primary" disabled={busy || (needsShelf && !shelfId) || !scanOk}>
        {way === 'HAND' ? t('It is on that shelf') : t('Ask for a robot')}
      </Button>
    </form>
  )
}
