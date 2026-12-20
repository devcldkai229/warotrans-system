import type { InspectionCase, InspectionCaseStatus } from '../../shared/api/inspectionApi';
import { CONTAINER_PROBLEMS } from '../../shared/containerProblems';
import { t, translateText } from '../../shared/i18n';
import type { PlaceDirectory } from '../../shared/places/placeDirectory';
import type { SemanticTone } from '../../shared/theme/colors';

/** English sentences: the screen translates them. */
export const CASE_STATUS: Record<InspectionCaseStatus, { label: string; tone: SemanticTone }> = {
  AWAITING_REPORT: { label: 'Waiting for the report', tone: 'danger' },
  AWAITING_APPROVAL: { label: 'Waiting for approval', tone: 'warning' },
  CLEARED: { label: 'Ready to leave the inspection', tone: 'warning' },
  MOVING: { label: 'A robot fetches it', tone: 'info' },
  CLOSED: { label: 'Done', tone: 'success' },
};

export function problemLabel(code: string): string {
  return t(CONTAINER_PROBLEMS.find(problem => problem.code === code)?.label ?? code);
}

const DISPOSITIONS: Record<string, { label: string; hint: string }> = {
  RELEASE: { label: 'Nothing wrong after all', hint: 'Checked again: the package is used again as it is.' },
  ADJUST_QUANTITY: { label: 'Record the real quantity', hint: 'Enter the quantity counted; the package is used again.' },
  REPACK: { label: 'Repacked', hint: 'The goods were packed into a new box and labelled; the package keeps its code.' },
  RELABEL: { label: 'Relabelled', hint: 'A new label was printed and stuck on.' },
  RESTACK: { label: 'Restacked', hint: 'The goods were stacked again so the robot can carry the package.' },
  FOUND: { label: 'Found', hint: 'The package was found where it is: back in use.' },
  RETURN_SUPPLIER: { label: 'Return to the supplier', hint: 'It goes back to the supplier: the package leaves the stock.' },
  SCRAP: { label: 'Scrap the whole package', hint: 'Destroyed: the package leaves the stock.' },
  LOST: { label: 'Record as lost', hint: 'Not found: the package leaves the stock.' },
};
const PARTLY_DAMAGED = {
  label: 'Partly damaged: keep the good goods',
  hint: 'Take the damaged goods out and enter how many are still good; the package is used again.',
};

/** What can be done with the goods, worded for their problem, in the order the server allows it. */
export function dispositionOptions(row: Pick<InspectionCase, 'allowedDispositions' | 'defects'>) {
  return row.allowedDispositions
    .filter(value => value in DISPOSITIONS)
    .map(value => ({ value, ...dispositionText(value, row.defects) }));
}

export function dispositionText(value: string, defects: string[]): { label: string; hint: string } {
  if (value === 'ADJUST_QUANTITY' && defects.includes('CONTENTS_DAMAGED')) return PARTLY_DAMAGED;
  return DISPOSITIONS[value] ?? { label: value, hint: '' };
}

/** A place by its name: the server sends the code of a shelf or of a point of the map. */
export function placeName(places: PlaceDirectory, code: string | null | undefined): string {
  if (!code) return '—';
  return translateText(places.locations.find(shelf => shelf.code === code)?.name ?? places.name(code, code));
}

/** How a case ended. */
export function caseOutcome(outcome: string): string {
  const text: Record<string, string> = {
    DELIVERED: 'Delivered where the request wanted it',
    RETURNED_TO_SHELF: 'Put back on a shelf',
    FAILED_AGAIN: 'Failed again at the inspection',
    TRIP_ENDED: 'Ended with its trip',
    SCRAP: 'Scrapped',
    LOST: 'Lost',
    RETURN_SUPPLIER: 'Returned to the supplier',
  };
  return text[outcome] ?? outcome;
}

/** The report takes the goods out of the stock: an Administrator decides. */
export function needsApproval(disposition: string): boolean {
  return disposition === 'SCRAP' || disposition === 'LOST' || disposition === 'RETURN_SUPPLIER';
}

/** The barcode on the label is the one of this package. */
export function isItsBarcode(row: Pick<InspectionCase, 'barcode'>, scanned: string): boolean {
  return Boolean(row.barcode) && scanned.trim().toUpperCase() === row.barcode!.toUpperCase();
}

/** "1,5" and "1.5" are the same number on a Vietnamese keyboard. */
export function parseQuantity(text: string): number {
  return Number.parseFloat(text.trim().replace(',', '.'));
}

/** Why the report cannot be sent yet, or null when it can. */
export function reportBlock(
  row: Pick<InspectionCase, 'beforePhotos' | 'afterPhotos' | 'barcode' | 'contentsQuantity' | 'defects'>,
  form: { disposition: string; note: string; scanned: string; quantity: string },
): string | null {
  const lost = form.disposition === 'LOST';
  if (!lost && row.beforePhotos === 0) return t('Add a photo of the problem.');
  if (!form.disposition) return t('Say what was done with the goods.');
  if (!lost && row.afterPhotos === 0) return t('Add a photo of the goods after they were dealt with.');
  if (form.disposition === 'ADJUST_QUANTITY') {
    const quantity = parseQuantity(form.quantity);
    if (!(quantity > 0)) return t('Enter a quantity above 0.');
    if (row.defects.includes('CONTENTS_DAMAGED') && row.contentsQuantity != null && quantity >= row.contentsQuantity) {
      return t('Enter fewer goods than the {count} the box holds.', { count: row.contentsQuantity });
    }
  }
  if (!lost && !isItsBarcode(row, form.scanned)) return t('Scan or type the barcode of this package.');
  if (!form.note.trim()) return t('Write what you found and did.');
  return null;
}

/** The other packages of the same request that may go on the same trip. */
export function sameTrip(row: InspectionCase, all: InspectionCase[]): InspectionCase[] {
  return all.filter(other =>
    other.id !== row.id && other.transportRequestId === row.transportRequestId && other.actions.includes('REDELIVER'));
}
