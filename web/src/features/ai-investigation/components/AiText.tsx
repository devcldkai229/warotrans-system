import type { ReactNode } from 'react'
import { richParts } from './richText'

/**
 * Text written by the AI: `names` in backticks become small code marks and **bold** becomes bold, instead of showing the
 * Markdown signs. Vietnamese letters are composed (NFC), so every mark is drawn by the font as part of its letter.
 */
export function AiText({ children }: { children: string | null | undefined }): ReactNode {
  return richParts(children ?? '').map((p, i) =>
    p.kind === 'code' ? (
      <code key={i} className="rounded bg-container-high px-1 py-px font-mono text-[0.88em] text-ink [overflow-wrap:anywhere]">{p.text}</code>
    ) : p.kind === 'bold' ? (
      <strong key={i} className="font-semibold">{p.text}</strong>
    ) : (
      p.text
    ),
  )
}
