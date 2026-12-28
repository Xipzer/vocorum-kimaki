// A variable name that holds a secret: TOKEN, SECRET, PASSWORD, MNEMONIC or PRIVATE anywhere
// in it, or a short word as a whole part between underscores or the ends: KEY(S), PASS,
// PASSWD(S), PASSPHRASE, PASSCODE, PWD, SEED(S) (API_KEYS, DB_PASSWD, KEY_ID; not KEYBOARD,
// PASSES or MONKEY). Uppercase; add the i flag to ignore case.
// The rest of a name is at most 64 characters on each side of the word, so a long run of name
// characters with no `=` after it costs a fixed amount and not its length squared.
const NAME_PART = '[A-Z0-9_]{0,64}'
const SHORT_SECRET = '(?:KEYS?|PASS(?:WD|WDS|PHRASE|CODE)?|PWD|SEEDS?)'
export const SECRET_NAME = `(?:${NAME_PART}(?:TOKEN|SECRET|PASSWORD|MNEMONIC|PRIVATE)${NAME_PART}|(?:${NAME_PART}_)?${SHORT_SECRET}(?:_${NAME_PART})?)`
// An uppercase NAME=value with a value of 8 or more characters, by the rule above.
export const NAMED_SECRET = new RegExp(`^(?=[A-Z])${SECRET_NAME}\\s*=\\s*\\S{8,}`, 'gm')

// Secrets people and agents pasted into chats. High-confidence kinds only for
// the rotate list; values are only ever shown masked.
export const SECRET_PATTERNS: Record<string, RegExp> = {
  discord_token: /[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g,
  openai_or_anthropic_key: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  github_token: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/g,
  aws_key: /AKIA[0-9A-Z]{16}/g,
  google_key: /AIza[0-9A-Za-z_-]{35}/g,
  slack_token: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  telegram_bot_token: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g,
  private_key_block: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  // Opens one thread to whoever has it (passes.ts).
  vocorum_pass: /vocorum-pass:[A-Za-z0-9_-]{40,600}/g,
  // Connects one person with its maker (connect.ts).
  vocorum_connect: /vocorum:\/\/connect\/[A-Za-z0-9_-]{40,800}/g,
  // Only the first eyJ of an unbroken run can start a token (a later one would end at the same
  // dot), so the look-behind skips the others: without it a long run is read again from every
  // eyJ in it. It matches exactly what the pattern matches without it.
  jwt: /(?<!eyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // The rotate list never loses a name it flagged before: any name containing KEY, PASS or
  // SEED (so MONKEY too) as well as every name above.
  env_secret: new RegExp(`^(?:[A-Z]${NAME_PART}(?:KEY|PASS|SEED)${NAME_PART}|(?=[A-Z])${SECRET_NAME})\\s*=\\s*\\S{8,}`, 'gm'),
}

// What stands for a saved secret in a text: [secret: GITHUB_TOKEN]. It holds no value, so no rule masks it, whole or in
// part. (A key pasted as a name is not one: AWS's shape, or sixteen and more capitals and digits without a "_".) At the very end of a text it may be cut short.
const REFERENCE = /\[secret: ?(?!AKIA[0-9A-Z]{16}\]|(?=[A-Z]*\d)[A-Z0-9]{16,64}(?:\]|…?$))[A-Z][A-Z0-9_]{0,63}(?:\]|…?$)/g
// While the rules look, a reference is as many of one private character: no letter, digit or sign that a key is made of.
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
// Of a value that has references in it, what stands around them is hidden; marks alone stay, and the name a reference is given to.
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
// The secrets of these shapes in a text, each with its place. A name that is given only a reference holds none.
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

// Where a message's text looks like it holds a key or password: the same high-confidence kinds the
// rotate list uses. Positions only; the sender has the text. The app asks at Send, the hub of
// whatever reaches it.
export function secretSpans(text: string): Array<{ kind: string; start: number; end: number }> {
  const found = secretsOf(text).map(({ kind, start, end }) => ({ kind, start, end }))
  // KEY=ghp_... is one secret, not two: keep the widest.
  return found.filter((f) => !found.some((o) => o !== f && o.start <= f.start && o.end >= f.end && o.end - o.start > f.end - f.start)).sort((a, b) => a.start - b.start)
}
