import { describe, expect, it } from 'vitest'
import type { StorageLocationView } from '@/shared/api/contracts'
import type { ManagedContainer } from './api'
import { countByVoucher, putAwayBlock, shelvesOf } from './putAway'

const voucher = (over: object = {}) => ({ id: 'v', code: 'PN-1', type: 'INBOUND', status: 'CONFIRMED', createdAt: '', confirmedAt: '', ...over })

describe('putAwayBlock', () => {
  it('allows a received container on a confirmed inbound voucher', () => {
    expect(putAwayBlock({ status: 'CREATED', inActiveTransport: false, voucher: voucher() })).toBeNull()
  })

  it('refuses one without a confirmed inbound voucher, on a shelf already, or being moved', () => {
    expect(putAwayBlock({ status: 'CREATED', voucher: null })).toMatch(/inbound voucher/)
    expect(putAwayBlock({ status: 'CREATED', voucher: voucher({ status: 'DRAFT' }) })).toMatch(/inbound voucher/)
    expect(putAwayBlock({ status: 'STORED', voucher: voucher() })).toMatch(/not on a shelf yet/)
    expect(putAwayBlock({ status: 'CREATED', inActiveTransport: true, voucher: voucher() })).toMatch(/transport request/)
  })
})

describe('shelvesOf', () => {
  it('leaves out gates and inactive shelves', () => {
    const at = (endpointCode: string, isActive = true) => ({ endpointCode, isActive }) as StorageLocationView
    expect(shelvesOf([at('EP-SHELF-A-1'), at('EP-INBOUND'), at('EP-OUTBOUND-1'), at('EP-SHELF-B-1', false)]).map((l) => l.endpointCode)).toEqual(['EP-SHELF-A-1'])
  })
})

describe('countByVoucher', () => {
  it('counts the chosen containers per voucher', () => {
    const on = (code: string) => ({ voucher: voucher({ code }) }) as ManagedContainer
    expect(countByVoucher([on('PN-2'), on('PN-1'), on('PN-2')])).toEqual([{ code: 'PN-1', count: 1 }, { code: 'PN-2', count: 2 }])
  })
})
