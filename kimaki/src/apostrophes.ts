const ENDING = /^(?:s|t|re|ll|ve|d|m)(?![\p{L}\p{N}_`-])/u
const isApostrophe = (text: string, at: number) =>
  /\p{L}/u.test(text[at - 1] ?? '') && (ENDING.test(text.slice(at + 1, at + 5)) || (/s/i.test(text[at - 1]!) && /^(?:\s|$)/.test(text.slice(at + 1, at + 2))))

function paragraph(text: string): string {
  let out = '', open = false
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== '`') { out += text[at]; continue }
    const run = text.slice(at).match(/^`+/)![0]
    if (run.length > 1) {
      const close = open ? -1 : text.slice(at + run.length).search(new RegExp(`(?<!\`)${run}(?!\`)`))
      const end = close < 0 ? at + run.length : at + close + 2 * run.length
      out += text.slice(at, end)
      at = end - 1
    } else if (!open && isApostrophe(text, at)) out += "'"
    else { open = !open; out += '`' }
  }
  return out
}

export function apostrophes(text: string): string {
  if (!text.includes('`') || text.trimStart().startsWith('!')) return text
  let fence = ''
  const parts: Array<{ code: boolean; lines: string[] }> = []
  const add = (code: boolean, line: string) => {
    const last = parts.at(-1)
    if (last && last.code === code && line.trim() && last.lines.at(-1)?.trim()) last.lines.push(line)
    else parts.push({ code, lines: [line] })
  }
  for (const line of text.split('\n')) {
    const mark = line.match(/^\s*(?:> ?)*(`{3,}|~{3,})/)?.[1]
    add(Boolean(fence || mark), line)
    if (!fence && mark) fence = mark
    else if (fence && mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim().endsWith(mark)) fence = ''
  }
  return parts.map(({ code, lines }) => (code ? lines.join('\n') : paragraph(lines.join('\n')))).join('\n')
}

export function closedCode(text: string): string {
  if (!/[`~]/.test(text)) return text
  let fence = '', open = 0
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    const mark = line.match(/^\s*(?:> ?)*(`{3,}|~{3,})/)?.[1]
    if (!fence && mark && !line.slice(line.indexOf(mark) + mark.length).includes('`')) fence = mark
    else if (fence && mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim().endsWith(mark)) [fence, open] = ['', index + 1]
    else if (!fence && !line.trim()) open = index + 1
  }
  if (fence) return `${text}\n${fence}`
  if (open === lines.length) return text
  const last = lines.slice(open).join('\n')
  let out = ''
  for (let at = 0; at < last.length; ) {
    const run = /^`+/.exec(last.slice(at))?.[0]
    if (!run) { out += last[at++]; continue }
    const close = last.slice(at + run.length).search(new RegExp(`(?<!\`)${run}(?!\`)`))
    const end = close < 0 ? at + run.length : at + close + 2 * run.length
    out += close < 0 ? run.replaceAll('`', '\\`') : last.slice(at, end)
    at = end
  }
  return [...lines.slice(0, open), out].join('\n')
}
