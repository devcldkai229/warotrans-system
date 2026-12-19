import { describe, expect, it } from 'vitest'
import { richParts } from './richText'

describe('richParts', () => {
  it('marks names and bold text and drops the Markdown signs', () => {
    expect(richParts('Kiểm tra `robot.log` và **EKF** trước')).toEqual([
      { kind: 'text', text: 'Kiểm tra ' },
      { kind: 'code', text: 'robot.log' },
      { kind: 'text', text: ' và ' },
      { kind: 'bold', text: 'EKF' },
      { kind: 'text', text: ' trước' },
    ])
  })

  it('composes Vietnamese letters and leaves a lone backtick alone', () => {
    expect(richParts('lỗi'.normalize('NFD'))).toEqual([{ kind: 'text', text: 'lỗi'.normalize('NFC') }])
    expect(richParts('5 ` 6')).toEqual([{ kind: 'text', text: '5 ` 6' }])
  })
})
