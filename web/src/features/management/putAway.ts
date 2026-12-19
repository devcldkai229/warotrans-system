import type { StorageLocationView } from '@/shared/api/contracts'
import { t } from '@/shared/i18n'
import type { ManagedContainer } from './api'

type PutAwayCandidate = Pick<ManagedContainer, 'status' | 'inActiveTransport' | 'voucher'>

/** Why this container cannot be put on a shelf by hand, or null when it can. The Host checks the same again. */
export function putAwayBlock(item: PutAwayCandidate): string | null {
  if (item.status !== 'CREATED' && item.status !== 'PACKED') return t('Only a received container that is not on a shelf yet can be placed by hand.')
  if (item.inActiveTransport) return t('A transport request is moving this container.')
  if (item.voucher?.type !== 'INBOUND' || item.voucher.status !== 'CONFIRMED') return t('Create and confirm an inbound voucher for this container first.')
  return null
}

/** Shelves only: a receiving or shipping gate is not a place to put goods away. */
export function shelvesOf(locations: StorageLocationView[]): StorageLocationView[] {
  return locations.filter((location) => location.isActive && !/(^|[-_ ])(INBOUND|OUTBOUND)([-_ ]|$)/i.test(location.endpointCode ?? ''))
}

/** How many of the chosen containers each inbound voucher gets done. */
export function countByVoucher(items: ManagedContainer[]): { code: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const item of items) if (item.voucher) counts.set(item.voucher.code, (counts.get(item.voucher.code) ?? 0) + 1)
  return [...counts].map(([code, count]) => ({ code, count })).sort((a, b) => a.code.localeCompare(b.code))
}
