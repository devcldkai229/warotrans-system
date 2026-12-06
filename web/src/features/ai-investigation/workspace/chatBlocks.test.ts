import { describe, expect, it } from 'vitest'
import { chatBlocks } from './InvestigationCopilot'

const s = (text: string, kind?: 'FACT' | 'EXPLANATION' | 'NEXT_STEP', newParagraph = false) =>
  ({ text, evidence_ids: [], kind, new_paragraph: newParagraph })

describe('chatBlocks', () => {
  it('flows sentences into paragraphs, starts a new one where asked and lists the next steps', () => {
    const blocks = chatBlocks([
      s('A.', 'FACT'), s('B.', 'EXPLANATION'),
      s('C.', 'EXPLANATION', true),
      s('Check 1.', 'NEXT_STEP', true), s('Check 2.', 'NEXT_STEP'),
    ])
    expect(blocks.map((b) => [b.steps, b.sentences.map((x) => x.text)])).toEqual([
      [false, ['A.', 'B.']],
      [false, ['C.']],
      [true, ['Check 1.', 'Check 2.']],
    ])
  })

  it('keeps one paragraph per sentence for answers written before sentence kinds', () => {
    expect(chatBlocks([s('A.'), s('B.')])).toHaveLength(2)
  })
})
