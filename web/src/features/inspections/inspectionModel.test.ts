import { describe, expect, it } from 'vitest'
import type { InspectionCase } from '@/shared/api/inspections'
import { caseOutcome, needsApproval, reportBlock, sameTrip } from './inspectionModel'

const row = { beforePhotos: 1, afterPhotos: 1, barcode: 'C-1', contentsQuantity: 10, defects: ['CONTENTS_DAMAGED'] }
const form = { disposition: 'REPACK', note: 'new box', scanned: 'c-1', quantity: '' }

describe('reportBlock', () => {
  it('lets a whole report through, whatever the case of the scanned label', () => {
    expect(reportBlock(row, form)).toBeNull()
  })

  it('asks for both photos, the right label and the note', () => {
    expect(reportBlock({ ...row, beforePhotos: 0 }, form)).toBe('Add a photo of the problem.')
    expect(reportBlock({ ...row, afterPhotos: 0 }, form)).toMatch(/after/)
    expect(reportBlock(row, { ...form, scanned: 'C-2' })).toMatch(/barcode/)
    expect(reportBlock(row, { ...form, note: ' ' })).toMatch(/Write/)
  })

  it('needs neither photo nor label for a package that is lost', () => {
    expect(reportBlock({ ...row, beforePhotos: 0, afterPhotos: 0 }, { ...form, disposition: 'LOST', scanned: '' })).toBeNull()
  })

  it('keeps fewer goods than a partly damaged box held', () => {
    expect(reportBlock(row, { ...form, disposition: 'ADJUST_QUANTITY', quantity: '10' })).toMatch(/fewer/)
    expect(reportBlock(row, { ...form, disposition: 'ADJUST_QUANTITY', quantity: '7' })).toBeNull()
  })
})

describe('the way on', () => {
  it('asks an Administrator only for goods that leave the stock', () => {
    expect(['SCRAP', 'LOST', 'RETURN_SUPPLIER', 'REPACK'].map(needsApproval)).toEqual([true, true, true, false])
  })

  it('offers only ready packages of the same request for the same trip', () => {
    const make = (id: string, transportRequestId: string, actions: string[]) =>
      ({ id, transportRequestId, actions }) as unknown as InspectionCase
    const a = make('a', 'r1', ['REDELIVER'])
    const all = [a, make('b', 'r1', ['REDELIVER']), make('c', 'r1', ['REPORT']), make('d', 'r2', ['REDELIVER'])]
    expect(sameTrip(a, all).map((c) => c.id)).toEqual(['b'])
  })

  it('words an outcome that is a disposition like the issue does', () => {
    expect(caseOutcome('SCRAP')).toBe('Scrapped')
    expect(caseOutcome(null)).toBeNull()
  })
})
