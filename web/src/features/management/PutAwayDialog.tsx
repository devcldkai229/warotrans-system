import { useState } from 'react'
import { ApiError } from '@/shared/api/client'
import type { StorageLocationView } from '@/shared/api/contracts'
import { putAwayContainers, type PutAwayResult } from '@/shared/api/warehouses'
import { t } from '@/shared/i18n'
import { Dialog } from '@/shared/ui/Dialog'
import { Field, FormError } from '@/shared/ui/Field'
import { controlClass } from '@/shared/ui/controlClass'
import type { ManagedContainer } from './api'
import { countByVoucher, shelvesOf } from './putAway'

interface PutAwayDialogProps {
  containers: ManagedContainer[]
  locations: StorageLocationView[]
  onClose: () => void
  onDone: (result: PutAwayResult) => void
}

/** Admin: names the shelf the chosen containers were put on by hand. They count as done on their inbound voucher. */
export function PutAwayDialog({ containers, locations, onClose, onDone }: PutAwayDialogProps) {
  const shelves = shelvesOf(locations)
  const [shelfId, setShelfId] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    if (!shelfId) {
      setError(t('Choose the shelf.'))
      return
    }

    setBusy(true)
    setError(null)
    try {
      onDone(await putAwayContainers({ containerIds: containers.map((item) => item.id), storageLocationId: shelfId, note: note.trim() || undefined }))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('The containers could not be put on the shelf.'))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={t('Put {count} containers on a shelf', { count: containers.length })}
      submitLabel={t('Put on shelf')}
      busy={busy}
      onClose={onClose}
      onSubmit={() => void submit()}
    >
      <p className="text-sm text-ink-2">
        {t('Only after they really stand there: no robot moves them. Stock is added to the shelf and they come off what the inbound voucher still waits for.')}
      </p>
      <ul className="max-h-40 overflow-auto text-xs text-ink-2">
        {containers.map((item) => (
          <li key={item.id}>
            <span className="font-mono">{item.barcode}</span> · {item.productName}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        {countByVoucher(containers).map(({ code, count }) => t('{code}: {count} fewer to receive', { code, count })).join(' · ')}
      </p>
      <Field label={t('Shelf')}>
        <select className={controlClass()} value={shelfId} onChange={(event) => setShelfId(event.target.value)}>
          <option value="">{t('Choose the shelf.')}</option>
          {shelves.map((location) => (
            <option key={location.id} value={location.id}>
              {location.code} · {location.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t('Note')}>
        <input className={controlClass()} value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
      </Field>
      {error ? <FormError>{error}</FormError> : null}
    </Dialog>
  )
}
