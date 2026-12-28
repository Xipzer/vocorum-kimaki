const NAME_PART = '[A-Z0-9_]{0,64}'
const SHORT_SECRET = '(?:KEYS?|PASS(?:WD|WDS|PHRASE|CODE)?|PWD|SEEDS?)'
export const SECRET_NAME = `(?:${NAME_PART}(?:TOKEN|SECRET|PASSWORD|MNEMONIC|PRIVATE)${NAME_PART}|(?:${NAME_PART}_)?${SHORT_SECRET}(?:_${NAME_PART})?)`
export const NAMED_SECRET = new RegExp(`^(?=[A-Z])${SECRET_NAME}\\s*=\\s*\\S{8,}`, 'gm')

export const SECRET_PATTERNS: Record<string, RegExp> = {
  discord_token: /[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g,
  openai_or_anthropic_key: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  github_token: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/g,
  aws_key: /AKIA[0-9A-Z]{16}/g,
  google_key: /AIza[0-9A-Za-z_-]{35}/g,
  slack_token: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  telegram_bot_token: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g,
  private_key_block: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  vocorum_pass: /vocorum-pass:[A-Za-z0-9_-]{40,600}/g,
  vocorum_connect: /vocorum:\/\/connect\/[A-Za-z0-9_-]{40,800}/g,
  jwt: /(?<!eyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  env_secret: new RegExp(`^(?:[A-Z]${NAME_PART}(?:KEY|PASS|SEED)${NAME_PART}|(?=[A-Z])${SECRET_NAME})\\s*=\\s*\\S{8,}`, 'gm'),
}

const REFERENCE = /\[secret: ?(?!AKIA[0-9A-Z]{16}\]|(?=[A-Z]*\d)[A-Z0-9]{16,64}(?:\]|…?$))[A-Z][A-Z0-9_]{0,63}(?:\]|…?$)/g
const MARK = /([\uE000-\uF8FF])\1{9,}/, MARKS = new RegExp(MARK, 'g')
export function aroundReferences(text: string, rule: (text: string) => string): string {
  if (!text.includes('[secret:')) return rule(text)
  const held = new Map<string, string>()
  let code = 0xe000
  const marked = text.replace(REFERENCE, (reference) => {
    while (code < 0xf900 && text.includes(String.fromCharCode(code))) code++
    if (code >= 0xf900 || reference.length < 10) return reference
    const mark = String.fromCharCode(code++)
    held.set(mark, reference)
    return mark.repeat(reference.length)
  })
  return held.size ? rule(marked).replace(MARKS, (run, mark: string) => held.get(mark) ?? run) : rule(text)
}
const NO_VALUE = /^(?!.*[^\p{L}\p{N}\s]{12})(?:[^\p{L}\p{N}<]|<\/?[A-Za-z][\w-]{0,20}\/?>|<)*$/u, NAMES_NEXT = /^[\s"'`,;)\]}]*(?:export\s+)?[A-Z][A-Z0-9_]*\s*=\s*["'`]?$/
export const holdsReference = (value: string) => MARK.test(value)
export function hideAround(value: string, hidden: string): string {
  if (!MARK.test(value)) return hidden
  let out = '', from = 0
  for (const run of value.matchAll(MARKS)) {
    const part = value.slice(from, run.index)
    out += (NO_VALUE.test(part) || NAMES_NEXT.test(part) ? part : hidden) + run[0]
    from = run.index + run[0].length
  }
  return out + (NO_VALUE.test(value.slice(from)) ? value.slice(from) : hidden)
}
export function secretsOf(text: string): Array<{ kind: string; start: number; end: number; value: string }> {
  const found: Array<{ kind: string; start: number; end: number; value: string }> = []
  aroundReferences(text, (marked) => {
    for (const [kind, pattern] of Object.entries(SECRET_PATTERNS)) for (const match of marked.matchAll(pattern)) {
      if (!holdsReference(match[0]) || hideAround(match[0], '').replace(MARKS, '') !== match[0].replace(MARKS, '')) found.push({ kind, start: match.index, end: match.index + match[0].length, value: text.slice(match.index, match.index + match[0].length) })
    }
    return marked
  })
  return found
}

export function secretSpans(text: string): Array<{ kind: string; start: number; end: number }> {
  const found = secretsOf(text).map(({ kind, start, end }) => ({ kind, start, end }))
  return found.filter((f) => !found.some((o) => o !== f && o.start <= f.start && o.end >= f.end && o.end - o.start > f.end - f.start)).sort((a, b) => a.start - b.start)
}
