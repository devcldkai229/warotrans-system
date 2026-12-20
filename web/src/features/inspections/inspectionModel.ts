import type { InspectionCase, InspectionCaseStatus } from '@/shared/api/inspections'
import { outcomeResult } from '@/features/operations/containerProblems'
import { t } from '@/shared/i18n'
import type { Tone } from '@/shared/ui/statusTones'

export const CASE_STATUS: Record<InspectionCaseStatus, { label: string; tone: Tone }> = {
  AWAITING_REPORT: { label: t('Waiting for the report'), tone: 'red' },
  AWAITING_APPROVAL: { label: t('Waiting for approval'), tone: 'purple' },
  CLEARED: { label: t('Ready to leave the inspection'), tone: 'amber' },
  MOVING: { label: t('A robot fetches it'), tone: 'blue' },
  CLOSED: { label: t('Done'), tone: 'green' },
}

/** How a case ended; a package out of the stock ends with what was done with it. */
export function caseOutcome(outcome: string | null): string | null {
  switch (outcome) {
    case null:
      return null
    case 'DELIVERED':
      return t('Delivered where the request wanted it')
    case 'RETURNED_TO_SHELF':
      return t('Put back on a shelf')
    case 'FAILED_AGAIN':
      return t('Failed again at the inspection')
    case 'TRIP_ENDED':
      return t('Ended with its trip')
    default:
      return outcomeResult(outcome)
  }
}

/** The report takes the goods out of the stock: an Administrator decides. */
export function needsApproval(disposition: string): boolean {
  return disposition === 'SCRAP' || disposition === 'LOST' || disposition === 'RETURN_SUPPLIER'
}

/** Why the report cannot be sent yet, or null when it can. */
export function reportBlock(
  row: Pick<InspectionCase, 'beforePhotos' | 'afterPhotos' | 'barcode' | 'contentsQuantity' | 'defects'>,
  form: { disposition: string; note: string; scanned: string; quantity: string },
): string | null {
  if (!form.disposition) return t('Say what was done with the goods.')
  const lost = form.disposition === 'LOST'
  if (!lost && row.beforePhotos === 0) return t('Add a photo of the problem.')
  if (!lost && row.afterPhotos === 0) return t('Add a photo of the goods after they were dealt with.')
  if (form.disposition === 'ADJUST_QUANTITY') {
    const quantity = Number.parseFloat(form.quantity)
    if (!(quantity > 0)) return t('Enter a quantity above 0.')
    if (row.defects.includes('CONTENTS_DAMAGED') && row.contentsQuantity != null && quantity >= row.contentsQuantity) {
      return t('Enter fewer goods than the {count} the box holds.', { count: row.contentsQuantity })
    }
  }
  if (!lost && form.scanned.trim().toUpperCase() !== (row.barcode ?? '').toUpperCase()) return t('Scan or type the barcode of this package.')
  if (!form.note.trim()) return t('Write what you found and did.')
  return null
}

/** The other packages of the same request that may go on the same trip. */
export function sameTrip(row: InspectionCase, all: InspectionCase[]): InspectionCase[] {
  return all.filter(
    (other) => other.id !== row.id && other.transportRequestId === row.transportRequestId && other.actions.includes('REDELIVER'),
  )
}
