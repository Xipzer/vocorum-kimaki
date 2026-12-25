import { blockText, checkBlock, readBlock, splitBoard, type Parsed } from './board-blocks.ts'
import { PEM, REDACTED, TooDeep, mask, maskJson } from './mask-secrets.ts'

export { encodedRuns, mask } from './mask-secrets.ts'
export const maskSecrets = (text: string) => mask(text)

export function cleanBlock(kind: string, body: string): { parsed: Parsed; raw: string } {
  const cut = body.replace(PEM, REDACTED)
  const read = readBlock(kind, cut)
  try {
    if ('value' in read) {
      const masked = maskJson(read.value, true) as Record<string, unknown>
      const changed = cut !== body || JSON.stringify(masked) !== JSON.stringify(read.value)
      const parsed = checkBlock(kind, changed ? { ...masked, redacted: true } : masked)
      if ('block' in parsed) return { parsed, raw: '' }
      return { parsed, raw: JSON.stringify(maskJson(read.value, false)) }
    }
    return { parsed: read, raw: JSON.stringify(maskJson(JSON.parse(cut), false)) }
  } catch (error) {
    if (!(error instanceof TooDeep) && !(error instanceof SyntaxError)) throw error
    return { parsed: 'value' in read ? { invalid: `The ${kind} block is nested too deeply` } : read, raw: mask(cut) }
  }
}

export function maskBlocks(markdown: string) {
  return splitBoard(markdown).map((segment) => {
    if (!segment.fence) return mask(segment.text)
    const { parsed, raw } = cleanBlock(segment.fence.kind, segment.fence.body)
    if ('block' in parsed) return blockText(parsed.block)
    return mask(segment.text.slice(0, segment.text.indexOf('\n'))) + '\n' + raw + '\n' + mask(segment.text.slice(segment.text.lastIndexOf('\n') + 1))
  }).join('\n')
}
