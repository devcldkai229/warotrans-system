const MARKED = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g

/** AI text split into plain parts, `names` and **bold** parts, with composed (NFC) letters. */
export function richParts(text: string): { kind: 'text' | 'code' | 'bold'; text: string }[] {
  return text.normalize('NFC').split(MARKED).filter(Boolean).map((part) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return { kind: 'code', text: part.slice(1, -1) }
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return { kind: 'bold', text: part.slice(2, -2) }
    return { kind: 'text', text: part }
  })
}
