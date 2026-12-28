import { aroundReferences, hideAround, SECRET_NAME, SECRET_PATTERNS } from './secret-patterns.ts'

export const REDACTED = '[redacted]'
const hide = (value: string) => hideAround(value, REDACTED)
type Span = [start: number, end: number]
export const PEM = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g
const ASSIGNED = /(?:(?<![A-Za-z0-9_])|(?<=\\[ntr]))([A-Za-z_][A-Za-z0-9_]{0,159})(?:\\{0,7}["'`](?:\](?=[ \t]*[?|:]{0,2}=))?|(?<=\[:\w{1,80})\](?=[ \t]*[?|:]{0,2}=)|<\/\w{1,10}>)?(?:\*{1,3})?\??[ \t]*(?:\?\?|\|\|)?(?:(:=|[=:])(?![=>~:])|(?<=(?:["'`]|(?<![\w:]):\w{1,80})[ \t]{0,8})(=)>)(?:(?<=:)(?:\*{1,2}|_{1,2}|<\/\w{1,10}>){1,2}(?=\s|$))?[ \t]*/g
const HYPHENATED = /[A-Za-z0-9_-]/
const SECRET_WORD = new RegExp(`^${SECRET_NAME}$`, 'i')
const SECRET_CAMEL = /[a-z0-9](?:Keys?|Pass(?:wd|wds|phrase|code)?|Pwd|Seeds?)(?![a-z])/
export const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean)
export const NOT_SECRET = 0, WEAK = 1, COUNTED = 2, STRONG = 3
export const CREDENTIAL = /PASSWORD|SECRET|MNEMONIC/i
const ONE_TOKEN = /TOKEN(?!S)/i
export const CREDENTIAL_WORDS = new Set(['passwd', 'passwds', 'pwd', 'passcode', 'passphrase'])
const HARMLESS_KEYS = new Set(['sort', 'primary', 'foreign', 'partition', 'cache', 'public', 'index', 'group', 'row', 'map', 'lookup', 'shortcut', 'hot'])
const HARMLESS_TOKENS = new Set(['count', 'counts', 'limit', 'limits', 'usage', 'budget', 'total'])
const HARMLESS_SEEDS = new Set(['random', 'rand', 'rng', 'np', 'numpy', 'torch', 'manual', 'shuffle', 'sample', 'noise'])
const KNOWN_NAME = /^(?:rediscli_auth|sshpass|(?:x_)?apikey|storepass|keypass|oauth2_bearer)$/i
const PHRASE_CODE = /(?:^|_|[a-z\d](?=[A-Z]))(?:seed|recovery|backup|secret)_?(?:phrase|words?)$/i
export function nameStrength(name: string) {
  if (KNOWN_NAME.test(name)) return STRONG
  if (PHRASE_CODE.test(name)) return SECRET_WORD.test(name) ? STRONG : COUNTED
  if (!SECRET_WORD.test(name) && !SECRET_CAMEL.test(name)) return NOT_SECRET
  const parts = words(name), besides = (...own: string[]) => parts.filter(part => !own.includes(part))
  const only = (others: string[], harmless: Set<string>) => others.length > 0 && others.every(part => harmless.has(part))
  if (CREDENTIAL.test(name) || parts.some(part => CREDENTIAL_WORDS.has(part))) return STRONG
  if (ONE_TOKEN.test(name) && !(parts.includes('token') && only(besides('token'), HARMLESS_TOKENS))) return STRONG
  if (parts.includes('key') || parts.includes('keys')) {
    const others = besides('key', 'keys')
    if (others.length && !only(others, HARMLESS_KEYS) && !(others.length === 1 && others[0] === 'id')) return STRONG
  }
  let counted = false
  if (parts.includes('pass')) { if (besides('pass').length) return STRONG; counted = true }
  if (parts.includes('seed') || parts.includes('seeds')) {
    const others = besides('seed', 'seeds')
    if (others.length && !only(others, HARMLESS_SEEDS)) return STRONG
    counted = true
  }
  return counted ? COUNTED : WEAK
}
const PASS_OUTCOMES = new Set(['rate', 'count', 'counts', 'total', 'percent', 'pct', 'ratio'])
const passOutcome = (name: string) => { const parts = words(name); return parts.includes('pass') && parts.every(part => part === 'pass' || PASS_OUTCOMES.has(part)) }
const PART = '[A-Z0-9_]{0,64}'
const PHRASE_WORD = new RegExp(`^(?:${PART}MNEMONIC${PART}|(?:${PART}_)?(?:PASSPHRASE|SEEDS?)(?:_${PART})?)$`, 'i')
const PHRASE_CAMEL = /[a-z0-9](?:Passphrase|Seeds?)(?![a-z])/
export const phraseName = (name: string) => PHRASE_WORD.test(name) || PHRASE_CAMEL.test(name) || PHRASE_CODE.test(name)
const NAME_ONLY = /^[ \t]*["'`]?([A-Za-z_][A-Za-z0-9_-]{0,159})["'`]?[ \t]*:?[ \t]*$/
const labelStrength = (label: unknown) => { const m = typeof label === 'string' && label.length <= 200 ? NAME_ONLY.exec(label) : null; return m ? nameStrength(m[1]!.replace(/-/g, '_')) : NOT_SECRET }
const QUOTED: Record<string, RegExp> = { '"': /(?:[^"\\\n]|\\.)*/y, "'": /(?:[^'\\\n]|\\.)*/y, '`': /(?:[^`\\\n]|\\.)*/y }
const BARE = /[^\s]*/y
const SCALAR = /(?:-?\d[\d.eE+-]{0,30}|true|false|null)(?=[ \t]{0,8}(?:,[ \t]{0,8}(?:\\{1,7}[nrt]|\\{0,7}["'`{[]|\n|$)|[}\]]{1,20}(?:[\s,"'`\\]|$)))/y
function jsonEnd(text: string, at: number, stop: number) {
  let depth = 0, quote = ''
  for (let i = at, from = at; i < stop; i++) {
    const c = text[i]!
    if (c === '\\') continue
    if (c === '"') { from = i; while (from > at && text[from - 1] === '\\') from--; const mark = text.slice(from, i + 1); quote = !quote ? mark : quote === mark ? '' : quote }
    else if (!quote && (c === '[' || c === '{')) depth++
    else if (!quote && (c === ']' || c === '}') && !--depth) return /^(?:,(?:\\{1,7}[nrt]|\\{0,7}["{[])|[}\]])/.test(text.slice(i + 1, i + 11)) ? i + 1 : stop
  }
  return stop
}
const CLOSERS: Record<string, string> = { ',': '', ';': '', '|': '', ')': '(', ']': '[', '}': '{', '>': '<', '"': '"', "'": "'", '`': '`' }
export const STATE = /^(?:true|false|yes|no|on|off|ok|null|none|nil|undefined|enabled|disabled|required|optional|unset)$/i
const OUTCOME = /^(?:pass|passed|fail|failed|skipped)$/i
export const NO_TEXT = /^[^\p{L}\p{N}]+$/u
const NUMBER = /^[-+]?[$£€]?\d[\d.,_:/TZ+-]*[A-Za-z%]{0,3}$/
const ended = (value: string) => (value.length <= 12 ? value.replace(/^(?:\*{1,3}|_{1,3}|`)|[.!?]*(?:\*{1,3}|_{1,3}|`)?[.!?]*$/g, '') : value)
function count(value: string) {
  if (NUMBER.test(value)) return true
  const word = ended(value)
  return STATE.test(word) || OUTCOME.test(word)
}
export function secretLike(value: string, strength: number, literal: boolean) {
  if (!value || NO_TEXT.test(value)) return false
  if (strength === STRONG) return !STATE.test(value) && !/^(?:none|unset)$/i.test(ended(value))
  if (count(value)) return false
  if (strength === COUNTED) return true
  if (value.length >= 20) return true
  if (/\d/.test(value)) return value.length >= 4
  if (literal) return value.length >= 8
  const word = value.replace(/^\*+|[.,;:]?\*{0,3}[.,;:]?$/g, '')
  return word.length >= 8 && /[^A-Za-z]/.test(word)
}
const LINE_LEAD = /(?:^|\n)[ \t]*(?:[+\-][ \t]*)?(?:export[ \t]+)?$/
const TYPE_WORD = '(?:string|number|boolean|bool|str|int|float|bytes|any|unknown|object|buffer|text|varchar|uuid|null|undefined|none)'
const TYPE_ATOM = `${TYPE_WORD}(?:\\(\\d{1,5}\\))?(?:\\[\\]|[?!]){0,4}`
const GENERIC = '(?:Optional|Promise|Awaitable|Array|ReadonlyArray|List|Sequence|Set|Record|Dict|Map|Union|Readonly|Partial|Final)'
const SP = '[ \\t]{0,8}'
const union = (type: string) => `${type}(?:${SP}\\|${SP}${type}){0,7}`
const generic = (inner: string) => `(?:${GENERIC}[<\\[]${SP}${inner}(?:${SP},${SP}${inner}){0,7}${SP}[>\\]](?:\\[\\]|[?!]){0,4}|${TYPE_ATOM})`
const TYPE = new RegExp(union(generic(union(generic(union(TYPE_ATOM))))), 'iy')
const AFTER_TYPE = /^[ \t]{0,64}(?:(=)(?![=>~])[ \t]{0,64}|$|[\n\r,;)}\]>{#]|\/\/)/
const CSS_VALUE = /[^;{}\n]{1,300}(?=[;}])/y
const CSS_PIECE = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[-+]?(?:\d{1,3}(?:\.\d{1,4})?|\.\d{1,4})(?:%|px|r?em|ch|[ds]?v[hw]|deg|m?s)?|rgba?|hsla?|oklch|oklab|color-mix|in|srgb|calc|min|max|clamp|var|env|inset|transparent|currentColor|none|auto|inherit|initial|white|black)$/i
function cssValue(value: string) {
  const pieces = value.split(/[\s,/()]+/).filter(Boolean)
  return pieces.length > 0 && pieces.every((piece, i) => CSS_PIECE.test(piece) || (pieces[i - 1] === 'var' && /^--[a-z][a-z-]{0,40}$/.test(piece)))
}
const CODE_WORD = /[A-Za-z_$][\w$]*/y
const CODE_NUMBER = /(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10}(?:\.\d{1,10})?(?:[eE][+-]?\d{1,2})?)n?(?![\w$.])/y
const CODE_DIGITS = /[\dA-Za-z_.]{1,80}/y
const CODE_STRING = /'[^'\\\n]{0,40}'|"[^"\\\n]{0,40}"|`[^`\\\n]{0,120}`/y
const CODE_MARK = /=>|\?\.|[-+*/%&|^~!<>=?:.,;()[\]{}]/y
const CODE_KEYWORDS = new Set(['new', 'typeof', 'await', 'async', 'function', 'return', 'if', 'else', 'in', 'of', 'instanceof', 'void', 'const', 'let', 'var'])
const DECLARED = /(?:^|[^\w$.])(?:const|let|var)[ \t]{1,8}$/
const FUNCTION = /^(?:async[ \t]{1,8})?(?:function[ \t]{0,8}[\w$]{0,40}[ \t]{0,8}\(|(?:\([\w$ \t,]{0,120}\)|[A-Za-z_$][\w$]{0,40})[ \t]{0,8}=>)/
const LANGUAGE = /^(?:(?:this|window|document|crypto|performance|localStorage|sessionStorage|Math|Date|JSON|Object|Array|Number|String)\.[\w$.]{1,60}|new[ \t]{1,8}[A-Z][A-Za-z0-9]{2,30}|Date|Object|Array|Number|String|Symbol|parseInt|parseFloat)\(/
const CALL = /^[A-Za-z_$][\w$.]{0,60}[([]/
const TEMPLATE = /^`[^`\\\n]{0,100}\$\{/
const OBJECT = /^\{(?:[ \t]{0,8}[A-Za-z_$][\w$]{0,40}[ \t]{0,8}:[ \t]{0,8}(?:-?\d{1,6}(?:\.\d{1,6})?|true|false|null)[ \t]{0,8},?){1,8}[ \t]{0,8}\}/
const BYTES = /(?:(?:new[ \t])?[A-Za-z_][\w.]{0,40}\([ \t]{0,8})?\[(?:[ \t]{0,8}(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10})[ \t]{0,8},){3}(?:[ \t]{0,8}(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10})[ \t]{0,8},?)*\]?/y
const NUMBERS = /(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10})(?:(?:[ \t]{0,8},[ \t]{0,8}|[ \t]{1,8})(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10})){3,}(?![\w.])/y
const ESCAPED = /\\{1,7}["'`]/y
function escaped(text: string, at: number): Span | null {
  ESCAPED.lastIndex = at
  const mark = ESCAPED.exec(text)?.[0]
  if (!mark) return null
  let i = at + mark.length
  for (let slashes = 0; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') { slashes++; continue }
    if (text[i] === mark.at(-1) && slashes === mark.length - 1) return [at + mark.length, i - slashes]
    slashes = 0
  }
  return [at + mark.length, i]
}
function beyond(text: string, end: number, mark: string, name: string, strength: number, shown: boolean) {
  const near = text.slice(end, end + CODE_LENGTH)
  if (/^[ \t]{0,8}(?:[,;)\]}]|\\{0,7}["'`]|\n|$)/.test(near) && !near.trimStart().startsWith(mark)) return 0
  let cut = 0
  for (let slashes = 0; cut < near.length && near[cut] !== '\n'; cut++) {
    const c = near[cut]!
    if (c === '\\') { slashes++; continue }
    if (slashes ? /[nr]/.test(c) || (/["'`]/.test(c) && slashes < mark.length - 1) : c === '"') { cut -= slashes; break }
    slashes = 0
  }
  if (!literals(`""${near.slice(0, cut).replaceAll(mark, mark.at(-1)!)}`, 0, name, strength, shown)) return 0
  if (cut < CODE_LENGTH) return end + cut
  const eol = text.indexOf('\n', end + cut)
  return eol < 0 ? text.length : eol
}
function numbers(text: string, at: number, name: string, strength: number): Span | null {
  if (strength !== STRONG && !words(name).some((part) => part === 'seed' || part === 'seeds')) return null
  NUMBERS.lastIndex = at + /^["'`[]?/.exec(text.slice(at, at + 1))![0].length
  const start = NUMBERS.lastIndex
  return NUMBERS.test(text) ? [start, NUMBERS.lastIndex] : null
}
const PLACEHOLDER = /\$\{[A-Za-z_$][\w$.]{0,60}\}/g
const CODE_LENGTH = 400
const codeWord = (word: string) => /^[A-Za-z_$]{1,32}\d{0,2}$/.test(word) && (word.length <= 8 || word.length >= 2 * words(word).length)
const REMARK = /^[;,)\]}]*[ \t]*(?:\/\/|\/\*|#)([^\n]*)/
const PLAIN_WORD = /^(?:\(?[A-Za-z]{1,12}(?:['’][a-z]{1,2})?[.,;:!?)]*|\d{1,3}[.,;:!?)%]*|[^\p{L}\p{N}]*)$/u
function notes(near: string, i: number, strength: number) {
  const remark = REMARK.exec(near.slice(i))?.[1]
  if (remark === undefined) return false
  const said = remark.trim().split(/\s+/)
  return (near.length >= CODE_LENGTH && !near.includes('\n', i)) || said.length >= 12 || said.some((word) => (strength === WEAK ? secretLike(word, WEAK, false) : !PLAIN_WORD.test(word)))
}
const INDEXED = /[\w)\]]\[["'`:]$/
function isCode(text: string, before: number, name: string, at: number, sep: string, strength: number, page: boolean) {
  const near = text.slice(at, at + CODE_LENGTH), own = name.toLowerCase(), last = words(name).at(-1)
  const pass = strength === STRONG || last === 'pass', close = pass && sep === '=' && text[at - 1] === '='
  let i = 0, depth = 0, operand = false, marks = 0, listed = 0, long = 0, uses = false, end = ''
  for (;;) {
    while (near[i] === ' ' || near[i] === '\t') i++
    const c = near[i]
    if (c === undefined ? near.length < CODE_LENGTH : c === '\n' || c === '\r' || near.startsWith('</', i)) break
    if (depth === 0 && (c === ';' || c === ',' || c === ')' || c === ']' || c === '}')) { end = c; break }
    CODE_WORD.lastIndex = CODE_NUMBER.lastIndex = CODE_STRING.lastIndex = CODE_MARK.lastIndex = i
    const word = CODE_WORD.exec(near)?.[0]
    if (word) {
      const from = i
      i += word.length
      if (CODE_KEYWORDS.has(word)) { operand = false; continue }
      if (operand || !codeWord(word)) return false
      operand = true
      const same = word.toLowerCase() === own, after = near.slice(i, i + 10)
      if (!close && ((same && (/^[ \t]{1,8}[-+*/%&|^<>?]/.test(after) || (!pass && /^[+*%&|^<>?]/.test(after)) || (strength === WEAK && text[at - 1] !== '=' && /^\.[A-Za-z_$]/.test(after)))) || (near[from - 1] === '.' && (same || word.toLowerCase() === last)))) uses = true
      continue
    }
    const number = CODE_NUMBER.exec(near)?.[0]
    if (number) {
      if (operand || (number.length > 3 && !(page && !pass) && (pass || strength !== COUNTED || ++long > 1)) || (strength === WEAK && /^0x.{5}/i.test(number))) return false
      operand = true
      i += number.length
      if (depth === 0 ? /^[ \t]{0,8},[ \t]{0,8}\d/.test(near.slice(i, i + 20)) : /^[ \t]{0,8},/.test(near.slice(i, i + 9)) && ++listed > 2) return false
      continue
    }
    const string = CODE_STRING.exec(near)?.[0]
    if (string) {
      const holds = string[0] === '`' ? string.slice(1, -1).replace(PLACEHOLDER, '') : string.slice(1, -1)
      if (operand || (holds && !NO_TEXT.test(holds) && !(page && (holds.toLowerCase() === own || (strength === WEAK && !secretLike(holds, WEAK, true)))))) return false
      operand = true
      if (string[0] === '`' && holds.length < string.length - 2) marks++
      i += string.length
      continue
    }
    const mark = CODE_MARK.exec(near)?.[0]
    if (!mark) { if (depth === 0 && operand && (c === '"' || c === "'")) break; return false }
    if (near.startsWith('//', i) || near.startsWith('/*', i)) return false
    if (/[-+/]/.test(mark) && /[A-Za-z_$]/.test(near[i - 1] ?? '') && /[A-Za-z_$]/.test(near[i + 1] ?? '')) return false
    if ('([{'.includes(mark)) depth++
    else if (')]}'.includes(mark)) depth--
    operand = mark === ')' || mark === ']' || mark === '}' || (mark === '!' && operand) || ((mark === '+' || mark === '-') && near[i - 1] === mark && operand)
    marks++
    i += mark.length
  }
  if (!marks || (!end && (depth > 0 || !operand) && !/(?:[{;]|=>)[ \t]*$/.test(near.slice(0, i)))) return false
  if (end && (page ? notes(near, i, strength) : REMARK.test(near.slice(i)))) return false
  return uses || DECLARED.test(text.slice(Math.max(0, before - 16), before)) || INDEXED.test(text.slice(Math.max(0, before - 4), before)) || FUNCTION.test(near) || LANGUAGE.test(near)
    || (strength !== STRONG && (TEMPLATE.test(near) || OBJECT.test(near)))
    || (strength !== STRONG && CALL.test(near) && (sep === '=' ? end === ';' : strength === WEAK && end !== ''))
}
export const RANDOM = /^(?=(?:\D*\d){3})(?=\d*[A-Za-z_+/=.-])[\w+/=.-]{20,}$/
function literals(text: string, at: number, name: string, strength: number, shown: boolean) {
  const sure = !shown || CREDENTIAL.test(name) || words(name).some((part) => part.startsWith('pass') || part === 'pwd')
  const could = (value: string) => value !== REDACTED && (shown && strength === WEAK ? RANDOM.test(value) : sure ? secretLike(value, strength, true) : secretLike(value, WEAK, false))
  const near = text.slice(at, at + CODE_LENGTH)
  let i = 0, depth = 0, last = 0, open = false
  for (; i < near.length; i++) {
    const c = near[i]!, before = near[i - 1] ?? ''
    if (c === '\n' || c === '\r') break
    if (c === '"' || c === "'" || c === '`') {
      if (c !== '`' && /[)\]}]/.test(before)) break
      const inside = QUOTED[c]!
      inside.lastIndex = i + 1
      const holds = inside.exec(near)?.[0] ?? ''
      if (near[i + 1 + holds.length] === c) {
        i += holds.length + 1
        if (could(c === '`' ? holds.replace(PLACEHOLDER, '') : holds)) last = i + 1
      } else if (!/[\w$)\]}"'`]/.test(before) && /^[^\s,;)\]}>]/.test(near.slice(i + 1, i + 2))) { open = could(c === '`' ? holds.replace(PLACEHOLDER, '') : holds) || (shown && /^[A-Za-z_+/=.-]*\d[\w+/=.-]*$/.test(holds)); break }
      else if (c !== "'" || !/[a-z]/i.test(near[i + 1] ?? '')) break
    } else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) { if (--depth < 0) break }
    else if (depth === 0 && (c === ';' || c === ',')) break
    else if (/[\s;,)\]}]/.test(before) && (near.startsWith('//', i) || near.startsWith('/*', i) || c === '#')) break
    else if (c >= '0' && c <= '9' && !/[\w$.]/.test(before)) {
      CODE_DIGITS.lastIndex = i
      const digits = CODE_DIGITS.exec(near)![0]
      i += digits.length - 1
      if (digits.length > 3 && strength === STRONG) last = i + 1
    }
  }
  if (open || (i >= CODE_LENGTH ? !shown : !(shown && strength === WEAK) && notes(near, i, strength))) {
    const eol = text.indexOf('\n', at + i)
    return eol < 0 ? text.length : eol
  }
  return last && at + last
}
const BELOW_LINES = 200, BELOW_LENGTH = 8000
const LINE_NAMES = 40
const LINE_MOST = 20_000
const WANTS_MORE = /(?:^|[\s)\]"'`])(?:=>|:?=|:|\+|\|\||\?\??|&&?)$|(?:^|\s)[|>][-+]?\d?$|\\$/
const BODY = /(?:\)|=>)[ \t]*\{$/
const LOOKS_SECRET = /(?<![\w-])(?=[\w-]{0,40}\d)(?=[\w-]{0,40}[A-Za-z])[\w-]{6,}|[\w+/=-]{20,}/
const GOES_ON = /^[+-]?(?:[ \t]{0,40}(?:\?\??=?|:|\|\||&&)(?=\s)|[ \t]{1,40}\+(?=\s)|[ \t]{0,40}\.[A-Za-z_]\w{0,40}\()/
const MAY_GO_ON = /^[+-]?[ \t]{0,40}(?:\?{0,2}=?|:|\|{1,2}|&{1,2}|\+|\.(?:[A-Za-z_]\w{0,40})?)$/
const LIST_ITEM = /^[ \t]*-[ \t]+\S/
export const SEED_PHRASE = /^[a-z]{3,8}(?:[ ,\t]+[a-z]{3,8}){3,}(?:[ ,\t]+[a-z]{1,2})?[ ,\t]*$/
const PHRASE_NAMED = /(?:^|[ _-])(?:seed|recovery|backup|secret)[ _-](?:phrase|words?)$/i
const phraseTitle = (name: string) => PHRASE_NAMED.test(name) || phraseName(name.replace(/[ -]+/g, '_'))
type Below = { hide: Span[]; end: number }
const BLOCK = /^(?:(?:!{1,2}[\w-]{1,20}|&[\w-]{1,40})[ \t]+){0,2}(?:[|>][\d+-]{0,2}|!{1,2}[\w-]{1,20}|&[\w-]{1,40})(?:[ \t]+#.*)?$/
function yamlBlock(text: string, at: number, lineEnd: number, strength: number): Below | null {
  if (text[lineEnd] !== '\n' || lineEnd - at > 200 || !BLOCK.test(text.slice(at, lineEnd).trimEnd())) return null
  const set = (from: number) => /^[ \t]*(?:-[ \t]+)?/.exec(text.slice(from, from + 200))![0].length
  const depth = set(text.lastIndexOf('\n', at) + 1), hide: Span[] = [], stop = Math.min(text.length, at + BELOW_LENGTH)
  let end = lineEnd
  for (let line = 0; line < BELOW_LINES && end < stop; line++) {
    const from = end + 1, newline = text.indexOf('\n', from), eol = newline < 0 ? text.length : newline, first = from + /^[ \t]*/.exec(text.slice(from, from + 200))![0].length
    if (first < eol) {
      if (first - from <= depth) break
      const value = text.slice(first, eol).trimEnd()
      if (value !== REDACTED && secretLike(value, strength, false)) hide.push([first, first + value.length])
    }
    end = eol
  }
  return { hide, end }
}
const lineTo = (text: string, at: number) => { const near = text.slice(Math.max(0, at - CODE_LENGTH), at); return near.slice(near.lastIndexOf('\n') + 1) }
function openString(text: string, at: number, lineEnd: number, strength: number): Below | null {
  const c = text[at] ?? '', triple = c !== '' && text.startsWith(c.repeat(3), at), from = at + (triple ? 3 : 1)
  if (!QUOTED[c] || text[lineEnd] !== '\n' || (triple && c === '`')) return null
  const lineLead = lineTo(text, at).replace(/\\.|(?<=\w)'(?=\w)/g, '')
  if (!triple && lineLead.split(c).length % 2 === 0) return null
  const near = text.slice(from, at + BELOW_LENGTH)
  let end = -1
  for (let i = 0; i < near.length && end < 0; i++) if (near[i] === '\\') i++; else if (near[i] === c && (!triple || near.startsWith(c.repeat(3), i))) end = from + i
  if (end >= 0 && end <= lineEnd) return null
  if (end < 0 && text.length > at + BELOW_LENGTH) return null
  const value = text.slice(from, end < 0 ? text.length : end)
  if (value.split('\n').length > BELOW_LINES || (c === '`' && /[<{;]/.test(value.replace(PLACEHOLDER, ''))) || !(strength === WEAK ? RANDOM.test(value.trim()) : secretLike(value.trim(), strength, true))) return end < 0 ? { hide: [], end: text.length } : null
  return { hide: [[from, end < 0 ? text.length : end]], end: end < 0 ? text.length : end }
}
const FENCE = /^[ \t>]{0,8}(?:```|~~~)/
function fenced(text: string, lineEnd: number, name: string, strength: number): Below | null {
  const hide: Span[] = []
  let end = lineEnd, i = lineEnd + 1, line = 0
  for (let inside = false; line < BELOW_LINES; line++) {
    const newline = text.indexOf('\n', i), eol = newline < 0 ? text.length : newline, said = text.slice(i, eol)
    if (!inside) {
      if (newline < 0 && /^[ \t>]{0,8}(?:`{0,2}|~{0,2})$/.test(said)) return line < 2 ? { hide: [], end: text.length } : null
      if (FENCE.test(said)) { inside = true; hide.length = 0 }
      else if (line || !/^[ \t>]*$/.test(said)) return null
    } else if (FENCE.test(said)) return { hide, end: eol }
    else {
      const start = i + /^[ \t>]*/.exec(said)![0].length, value = text.slice(start, eol).trimEnd(), alone = !/\s/.test(value)
      if (value !== REDACTED && (alone ? secretLike(value, strength, strength !== WEAK) : phraseTitle(name) && SEED_PHRASE.test(value))) hide.push([start, start + value.length])
    }
    end = eol
    if (newline < 0) return { hide, end }
    i = eol + 1
  }
  return { hide, end }
}
const MAP_LINE = /^([ \t]*)["']?([\w.-]{1,60})["']?:(?:[ \t]+(.*))?$/
const SETTING = /^(?:name|key|type|kind|path|file|ref|namespace|description|version|title|label|color|url|required|min|max|length)$/i
function mapValue(line: string, set: number): Span | null {
  const said = line.trimEnd(), m = MAP_LINE.exec(said)
  if (!m || m[1]!.length <= set) return null
  const rest = m[3] ?? '', value = rest.replace(/[ \t]+#.*$/, ''), start = said.length - rest.length
  const plain = !value || /\s/.test(value) || /^["'`{[|>&*!]/.test(value) || value.startsWith(REDACTED) || STAND_IN.test(value) || SETTING.test(m[2]!) || /^\d{1,3}$/.test(value) || !secretLike(value, STRONG, false)
  return [start, plain ? start : start + value.length]
}
const sureOf = (text: string, at: number, name: string) => text[at] !== '{' || CREDENTIAL.test(name) || words(name).some((part) => part.startsWith('pass') || part === 'pwd')

function below(text: string, lead: number, at: number, name: string, strength: number, page: boolean, covered: boolean, lineEnd: number, tail: boolean): Below | null {
  const bare = text[lineEnd] === '\n' && lineEnd - at < 40 && /^[*_`\\]{0,3}\s*$/.test(text.slice(at, lineEnd))
  const block = yamlBlock(text, at, lineEnd, strength) ?? openString(text, at, lineEnd, strength) ?? (bare ? fenced(text, lineEnd, name, strength) : null)
  if (block) return block
  const sure = sureOf(text, at, name)
  const could = (value: string) => value !== REDACTED && (strength === WEAK && inside ? RANDOM.test(value) : sure ? secretLike(value, strength, true) : secretLike(value, WEAK, false))
  const hide: Span[] = [], stop = Math.min(text.length, at + BELOW_LENGTH), near = text.slice(0, stop)
  let i = tail ? Math.max(at, Math.min(lineEnd, stop) - CODE_LENGTH) : at, inside = '', set = -1, chat = false, map = false
  for (let line = 0; line < BELOW_LINES; line++) {
    const newline = line ? text.indexOf('\n', i) : lineEnd < text.length ? lineEnd : -1, eol = newline < 0 || newline > stop ? stop : newline, from = i
    let last = from, over = false
    const entry = map && line ? mapValue(text.slice(from, Math.min(eol, from + CODE_LENGTH)), set) : null
    if (chat && line) i += /^[ \t]*(?:>[ \t]?)*/.exec(text.slice(i, Math.min(eol, i + 40)))![0].length
    if (line && inside && (inside.endsWith('[') || /\d\s*,\s*\d/.test(text.slice(i, Math.min(eol, i + CODE_LENGTH)))) && /^[\s,]*(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10})(?:\s*,\s*(?:0[xX][\dA-Fa-f]{1,8}|\d{1,10}))*[\s,]*$/.test(text.slice(i, Math.min(eol, i + CODE_LENGTH)))) {
      hide.push([i + /^[\s,]*/.exec(text.slice(i, eol))![0].length, eol - /[\s,]*$/.exec(text.slice(i, eol))![0].length])
      last = i = eol
    }
    for (; i < eol; i++) {
      const c = text[i]!, before = i > from ? text[i - 1]! : ''
      if (/\s/.test(c)) continue
      if ((i === from ? c !== '#' || /\s/.test(text[i + 1] ?? ' ') : /[\s;,)\]}]/.test(before)) && (text.startsWith('//', i) || text.startsWith('/*', i) || c === '#')) {
        const remark = text.slice(i, Math.min(eol, i + CODE_LENGTH))
        if (line && (last > from ? notes(remark, 0, strength) : LOOKS_SECRET.test(remark))) hide.push([i, eol])
        break
      }
      last = i + 1
      if (c === '"' || c === "'" || c === '`') {
        const rest = QUOTED[c]!
        rest.lastIndex = i + 1
        const holds = rest.exec(near)?.[0] ?? '', closed = i + 1 + holds.length < eol && text[i + 1 + holds.length] === c
        if (!closed && /[\w)\]}]/.test(before)) continue
        const end = closed ? i + holds.length + 2 : eol
        if (line && could(c === '`' ? holds.replace(PLACEHOLDER, '') : holds)) hide.push([i, end])
        i = (last = end) - 1
      } else if ('([{'.includes(c)) inside += c
      else if (')]}'.includes(c)) { if (!inside) { over = true; break } inside = inside.slice(0, -1) }
      else if (!inside && (c === ';' || c === ',')) { over = true; break }
      else if (line && !entry && c >= '0' && c <= '9' && !/[\w$.]/.test(before)) {
        CODE_DIGITS.lastIndex = i
        const digits = CODE_DIGITS.exec(text)![0]
        if (digits.length > 3 && strength === STRONG) hide.push([i, i + digits.length])
        i += digits.length - 1
        last = i + 1
      }
    }
    const said = text.slice(Math.max(from, last - 40), last).trimEnd(), end = newline < 0 || newline > stop ? stop : newline
    const more = line && !inside && (entry ? mapValue(text.slice(end + 1, end + CODE_LENGTH).split('\n')[0]!, set) !== null || (text.length < end + 90 && /^[ \t]*["']?[\w.-]*["']?:?[ \t]*$/.test(text.slice(end + 1))) : LIST_ITEM.test(text.slice(from, from + 40)) && (LIST_ITEM.test(text.slice(end + 1, end + 41)) || (text.length < end + 41 && /^[ \t]*-?[ \t]*$/.test(text.slice(end + 1)))))
    const below = text.slice(end + 1, end + 90), goes = Boolean(said) && !over && !inside && newline >= 0 && (GOES_ON.test(below) || (text.length < end + 90 && MAY_GO_ON.test(below)))
    if (goes) { i = end + 1; if (i >= text.length || (covered && line > 0)) return { hide, end: i >= text.length ? text.length : last }; continue }
    if (over || BODY.test(said) || !more && (said ? !inside && !WANTS_MORE.test(said) : line > 0 && !inside)) return line ? { hide, end: last } : null
    i = end + 1
    if (i > stop || i > text.length) return { hide, end }
    if (covered && (inside || line > 0)) return { hide, end: last }
    if (!line) {
      const begins = lineTo(text, at)
      chat = /^[ \t]*>/.test(begins)
      set = /^[ \t]*(?:-[ \t]+)?/.exec(begins)![0].length
      map = !said && strength === STRONG && begins.trimEnd().endsWith(':')
    }
    if (!inside && !/=>$/.test(said)) {
      const next = text.indexOf('\n', i), whole = text.slice(i, Math.min(next < 0 ? text.length : next, i + CODE_LENGTH)), lead2 = /^[ \t]*(?:[-|][ \t]+|(?:>[ \t]?)+)?/.exec(whole)![0].length
      const value = whole.slice(lead2).trimEnd().replace(/[;,]$/, ''), first = value.split(/\s/)[0]!, alone = first === value
      const phrase = SEED_PHRASE.test(value) && phraseName(name)
      const list = value ? numbers(text, i + lead2, name, strength) : null
      const deeper = map ? mapValue(whole, set) : null
      if (list) hide.push(list)
      else if (deeper) { if (deeper[1] > deeper[0]) hide.push([i + deeper[0], i + deeper[1]]) }
      else if (value && !/^["'`([{]/.test(value) && !/[:=]$/.test(first) && !isCode(text, lead, name, i + lead2, '=', strength, page) && (phrase || secretLike(first, alone ? strength : WEAK, alone && strength !== WEAK)))
        hide.push([i + lead2, i + lead2 + (phrase ? value : first).length])
    }
  }
  return { hide, end: i }
}
const AUTHORIZATION = /\b((?:Proxy-)?Authorization(?:\\{0,7}["'`])?[ \t]*[:=][ \t]*(?:\\{0,7}["'`])?(?:[A-Za-z][A-Za-z0-9_-]{0,19}[ \t]+)?)((?:[^\s"'`,;|\\]|\\(?!["'`\\])){4,})/gi
const BEARER = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{16,}/g
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/]{0,256}:)[^\s@/]{1,1024}(?=@)/gi

function hideSpans(text: string, spans: Span[]) {
  if (!spans.length) return text
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  let out = '', from = 0
  for (const [start, end] of spans) {
    if (start >= from) out += text.slice(from, start) + hide(text.slice(start, end))
    from = Math.max(from, end)
  }
  return out + text.slice(from)
}
const ROW = /(?:^|\n)[ \t]{0,8}\|[ \t]{0,40}[*_`"']{0,3}([A-Za-z_](?:[\w -]{0,60}\w)?)[*_`"']{0,3}:?[ \t]{0,40}\|[ \t]{0,40}(`?)([^\s|`]{1,300})\2[ \t]{0,400}\|[ \t]*(?=\r?\n|$)/g
const maskRows = (text: string) => text.replace(ROW, (all, name: string, code: string, cell: string) => {
  const value = cell.replace(/^[*_~]{1,3}|[*_~]{1,3}$/g, '')
  if (/^[~<>≈+-]?[$€£]?\d[\d.,]*(?:[kKmMbB%]|ms|s)?$/.test(value) && (!code || !/\d{6}/.test(value))) return all
  const strength = nameStrength(name.replace(/[ -]+/g, '_'))
  if (!strength || value.startsWith(REDACTED) || STAND_IN.test(value) || !secretLike(value, code ? strength : WEAK, false)) return all
  const at = all.lastIndexOf(value)
  return all.slice(0, at) + hide(value) + all.slice(at + value.length)
})
const PAIR_NAME = /^(?:name|key|label|variable|var|field|header)$/i
const MARK = `(?:\\\\{0,7}["'\`])?`
const APART = '[ \\t]{0,8}(?:,[ \\t]{0,8}(?:\\r?\\n[ \\t]{0,40})?|\\r?\\n[ \\t]{0,40})'
const BETWEEN = `(?:${APART}${MARK}(?!(?:name|value|val|default|content)\\b)[A-Za-z_][\\w-]{0,40}${MARK}[ \\t]{0,8}:[ \\t]{0,8}(?:\\\\{0,7}["'][^"'\\\\\\n]{0,200}\\\\{0,7}["']|[^\\s,{}\\[\\]"'\\\\]{1,80})){0,4}`
const PAIR_LEAD = `(\\\\{0,7}["'\`])?([A-Za-z_][\\w-]{0,80})(?![\\w-])\\1?${BETWEEN}`
const PAIR = new RegExp(`${PAIR_LEAD}(?:${APART}|[ \\t]{1,8})${MARK}(?:value|val|default|content)${MARK}[ \\t]{0,8}:[ \\t]{0,8}`, 'iy')
const PAIR_OPEN = new RegExp(`${PAIR_LEAD}(?:${APART})?`, 'iy')
function pair(text: string, at: number): Below | null {
  PAIR.lastIndex = PAIR_OPEN.lastIndex = at
  const m = PAIR.exec(text), open = PAIR_OPEN.exec(text), strength = nameStrength((m ?? open)?.[2]?.replace(/-/g, '_') ?? '')
  if (!strength) return null
  if (!m) return open && open[0].includes('\n') && !text.includes('\n', PAIR_OPEN.lastIndex) ? { hide: [], end: text.length } : null
  const own = /\n[^\n]*$/.test(m[0])
  let [start, end] = argument(text, PAIR.lastIndex, true)
  if (start === PAIR.lastIndex) {
    SCALAR.lastIndex = start
    if (SCALAR.test(text)) end = SCALAR.lastIndex
    else if (own) { const eol = text.indexOf('\n', start); end = start + text.slice(start, eol < 0 ? text.length : eol).replace(/[ \t]#.*$/, '').trimEnd().length }
  }
  const value = text.slice(start, end)
  TYPE.lastIndex = start
  const hidden = !value.startsWith(REDACTED) && !STAND_IN.test(value) && value.toLowerCase() !== m[2]!.toLowerCase() && !(TYPE.test(text) && TYPE.lastIndex === end) && secretLike(value, strength, start > PAIR.lastIndex)
  return hidden || own ? { hide: hidden ? [[start, end]] : [], end } : null
}

type Reads = (start: number, end: number) => void
function stillOpen(text: string, read: Span[]) {
  let chain = 0, reach = -1
  for (const [start, end] of read.sort((a, b) => a[0] - b[0])) {
    if (start > reach) chain = start
    if (end > reach) { const eol = text.indexOf('\n', end); if (eol < 0) return chain; reach = eol }
  }
  return -1
}

const PACKAGE = /["'](?:(?:[\w.@-]{1,80}\/){0,20}node_modules\/(?:@[\w.-]{1,80}\/)?|@[\w.-]{1,80}\/)[\w.-]{0,80}$/
const VERSION = String.raw`\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-z]{1,10}[.\d]{0,12})?`
const PACKAGED = new RegExp(String.raw`^(?:["'](?:npm:[\w.@/-]{1,120}@)?(?:[\^~]|[<>]=?)?[ \t]?${VERSION}["']|${VERSION}[ \t]*(?=\r?\n|$)|\{\s{0,40}["'](?:version["'][ \t]*:[ \t]*["']${VERSION}|resolved["'][ \t]*:|link["'][ \t]*:[ \t]*true))`)
const RANGE = new RegExp(String.raw`^["'][\^~]${VERSION}["']`)
const inPackages = (text: string, name: number, at: number) => {
  const value = text.slice(at, at + 200)
  return RANGE.test(value) || (PACKAGED.test(value) && PACKAGE.test(text.slice(Math.max(0, name - 400), name)))
}

function assigned(text: string, page: boolean, reads: Reads): Span[] {
  const spans: Span[] = []
  const read = new Map<string, number>()
  let lineEnd = -1, names = 0
  ASSIGNED.lastIndex = 0
  for (let m = ASSIGNED.exec(text); m; m = ASSIGNED.exec(text)) {
    let lead = m.index
    if (text[lead - 1] === '-') while (lead > 0 && m.index - lead < 64 && HYPHENATED.test(text[lead - 1]!)) lead--
    const name = lead < m.index ? text.slice(lead, m.index).replace(/-/g, '_') + m[1]! : m[1]!
    let strength = nameStrength(name) || nameStrength(m[1]!)
    let at = ASSIGNED.lastIndex, sep = m[2] ?? m[3]!
    const two = sep === ':' && PAIR_NAME.test(m[1]!) ? pair(text, at) : null
    if (two) { spans.push(...two.hide); reads(m.index, two.end) }
    if (!strength || (sep === ':' && inPackages(text, m.index, at))) continue
    if (sep === ':') {
      CSS_VALUE.lastIndex = at
      if (text.startsWith('--', lead) && cssValue(CSS_VALUE.exec(text)?.[0] ?? '')) continue
      TYPE.lastIndex = at
      const after = TYPE.test(text) ? AFTER_TYPE.exec(text.slice(TYPE.lastIndex, TYPE.lastIndex + 66)) : null
      if (after && !after[1]) { ASSIGNED.lastIndex = TYPE.lastIndex; continue }
      if (after) { at = TYPE.lastIndex + after[0].length; sep = '=' }
    }
    if (sep === ':' && passOutcome(name)) strength = WEAK
    if (strength) {
      if (at > lineEnd) { const eol = text.indexOf('\n', at); lineEnd = eol < 0 ? text.length : eol; names = 0 }
      if (names >= LINE_MOST) { spans.push([at, lineEnd]); ASSIGNED.lastIndex = lineEnd; continue }
      const kind = `${strength} ${sureOf(text, at, name)}`, covered = at < (read.get(kind) ?? -1), under = below(text, lead, at, name, strength, page, covered, lineEnd, names++ > LINE_NAMES)
      if (under) {
        spans.push(...under.hide)
        if (!covered) read.set(kind, under.end)
        reads(m.index, under.end)
      }
    }
    const held = escaped(text, at)
    if (held) {
      const mark = text.slice(at, held[0]), hidden = secretLike(text.slice(...held), strength, true) && !text.startsWith(REDACTED, held[0])
      const far = text.startsWith(mark, held[1]) ? beyond(text, held[1] + mark.length, mark, name, strength, !hidden) : 0
      if (far) spans.push([at, far])
      else if (hidden) spans.push(held)
      ASSIGNED.lastIndex = far || (text.startsWith(REDACTED, held[0]) ? held[0] + REDACTED.length : held[1])
      continue
    }
    const list = text[at] === '[' ? null : numbers(text, at, name, strength)
    const quote = QUOTED[text[at] ?? '']
    SCALAR.lastIndex = at
    const start = quote ? at + 1 : at, json = /["'`]/.test(m[0]), rest = quote ?? (json && SCALAR.test(text) ? SCALAR : BARE)
    if (text.startsWith(REDACTED, start)) {
      const far = literals(text, at, name, strength, false), end = start + REDACTED.length
      if (far > end + (quote ? 1 : 0)) spans.push([at, far])
      ASSIGNED.lastIndex = Math.max(end, far)
      continue
    }
    if (!list && (!quote || text[at] === '`') && isCode(text, lead, name, at, sep, strength, page)) { ASSIGNED.lastIndex = at; continue }
    rest.lastIndex = start
    rest.exec(text)
    let end = json && (text[at] === '[' || text[at] === '{') ? jsonEnd(text, at, rest.lastIndex) : rest.lastIndex
    if (!quote) for (let n = 0; n < 8 && end > start; n++, end--) {
      const opener = CLOSERS[text[end - 1]!]
      if (opener === undefined || (opener && text.slice(start, end - 1).includes(opener))) break
    }
    const word = text.slice(start, end)
    const phrase = strength !== WEAK && phraseName(name), envLine = sep === '=' && LINE_LEAD.test(text.slice(Math.max(0, m.index - 64), m.index))
    if (!quote && word && (strength === STRONG || !count(word)) && (phrase || envLine)) {
      const near = text.slice(start, start + 24), stop = near.indexOf('\n')
      if (secretLike((stop < 0 ? near : near.slice(0, stop)).trimEnd(), strength, true)) {
        const eol = stop < 0 ? text.indexOf('\n', start + 24) : start + stop
        const line = text.slice(start, eol < 0 ? text.length : eol).trimEnd()
        if (envLine || /\s/.test(line)) end = Math.max(end, start + line.length)
      }
    }
    if (list) end = Math.max(end, list[1])
    const hidden = Boolean(list) || secretLike(text.slice(start, end), strength, Boolean(quote) || sep !== ':')
    const far = literals(text, at, name, strength, !hidden)
    BYTES.lastIndex = start
    if (hidden && !quote && BYTES.test(text)) end = Math.max(end, BYTES.lastIndex)
    if (far > end + (quote ? 1 : 0)) spans.push([at, end = far])
    else if (hidden) spans.push([start, end])
    ASSIGNED.lastIndex = end
  }
  return spans
}

const FLAG = /(?<![\w-])(?:(?<=^|[\s"'`(\[])--?([A-Za-z]\w{0,40}(?:-\w{1,40}){0,8})(?:[ \t]{1,8}(?:\\\r?\n[ \t]{0,40})?(?!:?=|[ \t])|\\{0,7}["'][ \t]{0,8},[ \t]{0,8}(?=\\{0,7}["']))|(?<=[(\[](\\{0,7}["']))([A-Za-z][\w-]{1,80})\2[ \t]{0,8},[ \t]{0,8}(?=\2))/g
const ELSEWHERE = /(?:^no|[_-](?:file|path|dir|env|stdin|fd))(?=$|[_-])|(?:^|_)key_(?:id|name)$|_(?:length|type|ttl)$/i
export const STAND_IN = /^(?:\$(?:[Ee][Nn][Vv]:)?[A-Za-z_]\w{0,60}|\$\{[^}\s]{1,80}\}|\$\([^\n]{0,300}|%\w{1,60}%|<[^>\n]{0,80}>?|\[[^\]\n]{0,80}\]?|\{\{[^}\n]{0,80}\}\}|\.{2,3}|…|\*+)$/
const SENTENCE = /^(?:a|an|and|are|as|at|be|but|by|can|does|flag|flags|for|from|goes|has|if|in|into|is|it|its|must|needs|not|of|on|option|options|or|shows|so|takes|that|the|then|to|was|when|which|will|with|without)[.,:]?$/i
const ARGUMENT = /(?:[^\s"'`;|<>()\\]|\\ |\\(?!["'`\\nrt])[^\s]?)+/y
const USER = `(?![+%])\\\\{0,7}["']?[^\\s:"'\\\\]{1,80}["']?:`, GAP = '[^\\n]{0,400}?[ \\t]'
const LIST_GAP = `[ \\t]{0,8},[^\\n\\]]{0,400}?\\1`
const LOGIN = new RegExp(`(?:${[
  `\\bcurl\\b${GAP}(?:-u|--(?:proxy-)?user)[ \\t=]{0,8}${USER}`, `\\b(?:https?|xh)[ \\t](?:${GAP})?(?:-a|--auth)[ \\t=]{1,8}${USER}`, `\\bsshpass[ \\t]{1,8}-p[ \\t]{0,8}(?=\\S)`,
  `\\b(?:mysql|mariadb)(?:dump|admin|import|check)?[ \\t](?:${GAP})?["']?-p(?=[^\\s])`, `\\b7z[ar]?[ \\t]${GAP}["']?-p(?=[^\\s])`,
  `\\bzip[ \\t](?:${GAP})?-P[ \\t]{0,8}(?=\\S)`, `\\bldap\\w{3,10}[ \\t](?:${GAP})?-w[ \\t]{0,8}(?=\\S)`, `\\bsecurity[ \\t][\\w-]{0,40}(?:password|keychain)\\b${GAP}-[wp][ \\t]{1,8}(?=\\S)`, `\\b(?:docker|podman|helm|skopeo|buildah|oras)(?:[ \\t][\\w-]{1,40}){0,3}[ \\t]login\\b${GAP}-p[ \\t]{1,8}(?=\\S)`,
  `\\bmongo(?:sh|dump|restore|export|import)?[ \\t](?:${GAP})?-p[ \\t]{0,8}(?=\\S)`, `\\bredis-cli[ \\t](?:${GAP})?-a[ \\t]{1,8}(?=\\S)`, `\\bssh-keygen[ \\t](?:${GAP})?-[NP][ \\t]{1,8}(?=\\S)`,
  `\\bopenssl[ \\t]${GAP}-(?:k|K)[ \\t]{1,8}(?=\\S)`, `\\bgh[ \\t]secret[ \\t]set[ \\t]${GAP}(?:-b|--body)[ \\t=]{1,8}(?=\\S)`,
].join('|')})`, 'g')
const PIPED = /\b(?:echo[ \t]{1,8}(?:-n[ \t]{1,8})?|printf[ \t]{1,8}(?:(["']?)%[^\s"']{1,8}\1[ \t]{1,8})?)(?=[^\n|]{1,400}\|[^\n]{0,200}(?:--(?:[\w-]{1,40}-)?stdin|--with-token|\bsudo[ \t](?:[^\n|]{0,80}[ \t])?-S|\bchpasswd|\bgh[ \t]secret[ \t]set|\bwrangler[ \t]secret[ \t]put)\b)/g
const FED = /(?:--(?:[\w-]{1,40}-)?stdin|--with-token|\bsudo[ \t][^\n|<]{0,80}-S|\bchpasswd)\b[^\n|<]{0,200}<<<[ \t]{0,8}(?=\S)/g
const LISTED = new RegExp(`(\\\\{0,7}["'])(?:[^\\s"']{0,200}/)?(?:${[
  `curl\\1${LIST_GAP}(?:-u|--(?:proxy-)?user)\\1[ \\t]{0,8},[ \\t]{0,8}\\1[^\\s:"'\\\\]{1,80}:`, `(?:mysql|mariadb)(?:dump|admin|import|check)?\\1${LIST_GAP}-p(?=[^"'\\\\])`, `7z[ar]?\\1${LIST_GAP}-p(?=[^"'\\\\])`,
  `(?:sshpass|docker|podman|mongo\\w{0,8}|redis-cli|zip|ldap\\w{3,10})\\1${LIST_GAP}-[paPw]\\1[ \\t]{0,8},[ \\t]{0,8}\\1(?=[^\\d"'][^"']|\\d[^"':]*\\1)`,
].join('|')})`, 'g')
const SETS = /\b(?:set[ \t]{1,8}-\w{0,4}x\w{0,4}|setx|setenv|git[ \t]{1,8}config(?:[ \t]{1,8}--(?:global|local|system|worktree|add|replace-all)){0,3}|(?:npm|pnpm|yarn)[ \t]{1,8}config[ \t]{1,8}set|aws[ \t]{1,8}configure[ \t]{1,8}set)[ \t]{1,8}([A-Za-z_/@][\w./:@-]{0,200})[ \t]{1,8}(?=\S)/g
const ON = '[ \\t]{1,8}(?:`\\r?\\n[ \\t]{0,20})?', QUOTE = `\\\\{0,7}["']`, ENV = `\\benv:\\\\{0,2}(?:(?:${QUOTE})?${ON}-Name${ON}(?:${QUOTE})?)?([A-Za-z_]\\w{0,159})`, SET_ITEM = `\\b(?:Set|New)-(?:Item|Content)${ON}`
const POWERSHELL = new RegExp([
  `${SET_ITEM}[^\\n|;]{0,200}?${ENV}(?:${QUOTE})?(?:${ON}-(?!Value\\b)[A-Za-z]{1,20}(?:${ON}(?![-\`])[^\\s"']{1,40})?){0,3}${ON}(?:-Value${ON})?(?=[^\\s\`-])`,
  `${SET_ITEM}(?:[^\\n|;]{0,80}[ \\t])?-Value${ON}(?=[^\\s\`-][^\\n]{0,400}?${ENV})`,
  `\\$\\{env:([A-Za-z_]\\w{0,159})\\}[ \\t]{0,8}=[ \\t]{0,8}(?=[^\\s=])`,
  `\\bConvertTo-SecureString${ON}(?:-(?:AsPlainText${ON}|Force${ON}|String(?::|${ON}))){0,3}(?:\\((?=${QUOTE}))?(?=[^\\s\`(-]|\\((?!${QUOTE}))(?=${QUOTE}|[^\\n]{0,400}[ \\t]-AsPlainText\\b|(?<=-AsPlainText\\b[^\\n]{0,40}))`,
  `(?=(?:'[^'\\n]{1,400}'|"[^"\\n]{1,400}")[ \\t]{0,8}\\|[ \\t]{0,8}ConvertTo-SecureString\\b[^\\n]{0,200}-AsPlainText\\b)`,
].join('|'), 'gi')
const POWERSHELL_LINES = /\b(?:(?:Set|New)-(?:Item|Content)|ConvertTo-SecureString)\b[^\n]{0,400}[ \t]`\r?\n(?:[^\n]{0,400}[ \t]`\r?\n){0,10}/gi
const HEADER = /(?:-H|--header)[ \t=]{0,8}(\\{0,7}["'])([A-Za-z][\w-]{0,60}):[ \t]{0,8}(?:(?:Basic|Bearer|Token|Digest)[ \t]{1,8})?/gi
const COOKIE = /(?:\b(?:Set-)?Cookie(?:\\{0,7}["'`])?[ \t]{0,8}:|--cookie\b|\bcurl\b[^\n]{0,400}?[ \t]-b(?=[ \t]))[ \t=]{0,8}(?:\\{0,7}["'`])?(?=[\w.-]{1,80}=)/gi
const COOKIE_VALUE = /([\w.-]{1,80})=([^;\s"'`\\]{0,4096})(?:;[ \t]{0,8})?/y
const COOKIE_RULE = /^(?:domain|path|expires|max-age|samesite|priority)$/i
const COOKIE_NAME = /^(?:.*[_.-])?(?:s?sid|sess|session|sessionid|auth|jwt|csrf|xsrf|remember|login)(?:[_.-].*)?$/i
const URL_USER = /\bhttps?:\/\/(?=[^\s:@/"'`]{0,255}\d)([^\s:@/"'`]{8,256})(?=@)/gi
const MORE = /(?:[\w@!#%^&*+=~/-]|["'][\w@!#%^&*+=~/-]|"'"')/y
const LOGIN_FLAG = /(?<![\w-])(?:-u|--(?:proxy-)?user)(?:[ \t]{1,8}|=)\\{0,7}["']?[A-Za-z_][\w.@-]{0,80}:(?=[^\s"'\\]{5,4096})(?!\d+(?:[\s"'\\]|$))(?![^\s"'\\]{0,4096}\/)/g
const CURL_LINES = /\bcurl\b[^\n]{0,1000}\\\r?\n(?:[^\n]{0,1000}\\\r?\n){0,40}/g
const KEYED_URL = /\b(?:https?|wss?):\/\/([\w.-]{1,253})(?::\d{1,5})?(\/[^\s"'`<>\\]{1,2000})/gi
const KEYED_HOST = /(?:^|\.)(?:moralis\.io|alchemy(?:api)?\.(?:com|io)|infura\.io|quiknode\.pro|ankr\.com|getblock\.io|chainstack\.com|drpc\.org|blastapi\.io|nodereal\.io|onfinality\.io|helius-rpc\.com|make\.com|zapier\.com|slack\.com|telegram\.org|pipedream\.net|webhook\.site|ifttt\.com)$|(?:^|[.-])(?:rpc|nodes?|hooks?|webhooks?)[.-]/i
const URL_KEY = /^(?:bot\d{6,12}:[\w-]{20,}|[\dA-Fa-f]{8}-[\dA-Fa-f]{4}-[\dA-Fa-f]{4}-[\dA-Fa-f]{4}-[\dA-Fa-f]{12}|(?=[\w-]*\d)(?=[\w-]*[A-Za-z])(?!0x[\dA-Fa-f]+$)(?![a-z\d]+(?:[-_][a-z\d]+)+$)[\w-]{20,512})$/
const maskAddresses = (text: string) => text.replace(KEYED_URL, (all, host: string, path: string) => KEYED_HOST.test(host) || /\/webhooks?\//i.test(path)
  ? all.slice(0, -path.length) + path.replace(/[^/?&=#.,;)]+/g, (part) => (URL_KEY.test(part) ? REDACTED : part)) : all)
function argument(text: string, at: number, alone = false): Span {
  const held = escaped(text, at)
  if (held) return held
  if (text[at] === '$' && /["']/.test(text[at + 1] ?? '')) at++
  let end = at, parts = 0, closed = false
  do {
    const mark = text[end] ?? '', quote = QUOTED[mark]
    if (quote) {
      quote.lastIndex = end + 1
      quote.test(text)
      closed = text[quote.lastIndex] === mark
      end = quote.lastIndex + (closed ? 1 : 0)
    } else {
      ARGUMENT.lastIndex = end
      if (!ARGUMENT.test(text)) break
      closed = true
      end = ARGUMENT.lastIndex
    }
    parts++
    MORE.lastIndex = end
  } while (!alone && closed && MORE.test(text))
  return parts === 1 && QUOTED[text[at]!] ? [at + 1, closed ? end - 1 : end] : [at, end]
}
function inPairs(text: string, open: number, end: number, value: string) {
  if (!/^[ \t]*\]/.test(text.slice(end, end + 20))) return false
  return /[[,][ \t]*$/.test(text.slice(Math.max(0, open - 20), open)) || !(/^[A-Za-z]+$/.test(value) || nameStrength(value.replace(/-/g, '_')))
}
function argued(text: string, page: boolean, reads: Reads): Span[] {
  const spans: Span[] = []
  FLAG.lastIndex = 0
  for (let m = FLAG.exec(text); m; m = FLAG.exec(text)) {
    const at = FLAG.lastIndex, call = m[3] !== undefined, name = (m[1] ?? m[3]!).replace(/-/g, '_'), strength = nameStrength(name)
    if (!strength || (!call && ELSEWHERE.test(name))) continue
    if (m[0].includes('\n')) reads(m.index, at)
    const [start, end] = argument(text, at, call || m[0].includes(',')), value = text.slice(start, end), quoted = /["'`\\]/.test(text[at]!)
    if (!value || value.startsWith(REDACTED) || STAND_IN.test(value) || (!quoted && (/^--?[A-Za-z]/.test(value) || SENTENCE.test(value)))) continue
    if (strength === WEAK && /[/\\]|\.\w{1,5}$/.test(value)) continue
    TYPE.lastIndex = start
    if (call && ((TYPE.test(text) && TYPE.lastIndex === end) || value.toLowerCase() === m[3]!.toLowerCase())) continue
    if (call && text[at - m[0].length - m[2]!.length - 1] === '[' && !(text.startsWith(m[2]!, end) && inPairs(text, at - m[0].length - m[2]!.length - 1, end + m[2]!.length, value))) continue
    if (secretLike(value, page && call ? WEAK : strength, quoted && !(page && call))) spans.push([start, end])
    FLAG.lastIndex = Math.max(at, end)
  }
  const given = (at: number, strength = STRONG) => {
    const [start, end] = argument(text, at), value = text.slice(start, end)
    if (value && !value.startsWith(REDACTED) && !STAND_IN.test(value) && secretLike(value, strength, true)) spans.push([start, end])
    return Math.max(at, end)
  }
  LISTED.lastIndex = 0
  for (let m = LISTED.exec(text); m; m = LISTED.exec(text)) {
    const start = LISTED.lastIndex, end = start + /^[^"'\\\n]{0,4096}/.exec(text.slice(start, start + 4096))![0].length, value = text.slice(start, end)
    if (value && value !== REDACTED && !STAND_IN.test(value)) spans.push([start, end])
    LISTED.lastIndex = end
  }
  const curls: Span[] = []
  for (const m of text.matchAll(CURL_LINES)) {
    const last = m.index + m[0].length, eol = text.indexOf('\n', last)
    curls.push([m.index, eol < 0 ? text.length : eol])
    reads(m.index, last)
  }
  LOGIN_FLAG.lastIndex = 0
  for (let curl = 0; LOGIN_FLAG.exec(text); ) {
    while (curls[curl] && curls[curl]![1] < LOGIN_FLAG.lastIndex) curl++
    LOGIN_FLAG.lastIndex = given(LOGIN_FLAG.lastIndex, curls[curl] && curls[curl]![0] < LOGIN_FLAG.lastIndex ? COUNTED : WEAK)
  }
  for (const rule of [LOGIN, PIPED, FED]) for (rule.lastIndex = 0; rule.exec(text); ) rule.lastIndex = given(rule.lastIndex)
  SETS.lastIndex = 0
  for (let m = SETS.exec(text); m; m = SETS.exec(text)) { if (nameStrength(m[1]!.replace(/\W+/g, '_'))) SETS.lastIndex = given(SETS.lastIndex) }
  for (const m of text.matchAll(POWERSHELL_LINES)) reads(m.index, m.index + m[0].length)
  POWERSHELL.lastIndex = 0
  for (let m = POWERSHELL.exec(text); m; m = POWERSHELL.exec(text)) {
    const name = m[1] ?? m[2] ?? m[3], at = POWERSHELL.lastIndex
    POWERSHELL.lastIndex = Math.max(m.index + 1, !name || nameStrength(name) ? given(at) : at)
  }
  HEADER.lastIndex = 0
  for (let m = HEADER.exec(text); m; m = HEADER.exec(text)) {
    if (!/^(?:proxy-)?authorization$/i.test(m[2]!) && nameStrength(m[2]!.replace(/-/g, '_')) !== STRONG) continue
    const [, end] = argument(text, m.index + m[0].indexOf(m[1]!)), start = HEADER.lastIndex, value = text.slice(start, end)
    if (end > start && value !== REDACTED && !STAND_IN.test(value)) spans.push([start, end])
    HEADER.lastIndex = Math.max(start, end)
  }
  COOKIE.lastIndex = 0
  while (COOKIE.exec(text)) {
    COOKIE_VALUE.lastIndex = COOKIE.lastIndex
    for (let m = COOKIE_VALUE.exec(text); m; m = COOKIE_VALUE.exec(text)) {
      const start = m.index + m[1]!.length + 1
      if (!COOKIE_RULE.test(m[1]!) && !STAND_IN.test(m[2]!) && secretLike(m[2]!, COOKIE_NAME.test(m[1]!) || nameStrength(m[1]!.replace(/[.-]/g, '_')) === STRONG ? STRONG : WEAK, false)) spans.push([start, start + m[2]!.length])
      COOKIE.lastIndex = COOKIE_VALUE.lastIndex
    }
  }
  return spans
}

const BESIDE = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]{0,159})(?:["'`]\]?)?(?:\*{2,3}(?=[ \t]{0,8}(?:->|=>|→|⇒)))?[ \t]{0,8}(?:(?:[!=]==?|\|\||\?\?|[-–—]|->|=>|→|⇒|is|was|BY)[ \t]{1,8}|(?<![ \t])(?:[!=]==?|\|\||\?\?)(?=["'`])|(?<=[ \t]))(?:(["'`])(?=\S)|(?<!["'`]\]?[ \t]{0,8})(?=[^\s"'`]{0,40}\d)(?=[^\s"'`]{0,40}[A-Za-z])(?=[A-Za-z0-9_!@#$%^&*+/-]{8,256}(?:[\s,;.)]|$)))/g
const MARKUP = /<(?:([A-Za-z_][\w.:-]{0,80})(?=>)|[A-Za-z][\w.:-]{0,40}(?=[ \t])[^<>\n]{0,200}?[ \t](?:name|key|id|type)=["']([A-Za-z_][\w.:-]{0,80})["'])(?:[^<>\n]{0,200}?[ \t]value=(["'])(?=[^"'\s])|[^<>\n]{0,200}>(?=[^<\s]))/g
const PHRASE = /(?<![A-Za-z0-9])(?:(?:[Ss]eed|[Rr]ecovery|[Bb]ackup|[Ss]ecret)[ _-](?:[Pp]hrase|[Ww]ords?)|[Mm]nemonic)(?:[ \t]\([^()\n]{0,40}\))?[*_`"']{0,4}[ \t]{0,40}(?:(?:is|was)[ \t]{1,8}[*_]{0,3}(?=[`"'])|(?:=>|->|[:=→⇒|])[*_]{0,3}[ \t]{0,40}[*_]{0,3})[`"']?(?=([a-z]{3,8}(?:[ ,\t]{1,4}[a-z]{3,8}){3,}(?:[ ,\t]{1,4}[a-z]{1,2}(?=\n|$))?))/g
function besides(text: string): Span[] {
  const spans: Span[] = []
  for (const m of text.matchAll(PHRASE)) {
    const at = m.index + m[0].length, end = at + m[1]!.length
    if (/^[ ,\t]*(?:[`"'*_|<\r\n]|$)/.test(text.slice(end, end + 40)) || m[1]!.split(/[ ,\t]+/).length >= 12) spans.push([at, end])
  }
  BESIDE.lastIndex = 0
  for (let m = BESIDE.exec(text); m; m = BESIDE.exec(text)) {
    const strength = /^(?:identified|requirepass)$/i.test(m[1]!) ? STRONG : nameStrength(m[1]!), at = BESIDE.lastIndex
    if (!strength || ((strength !== STRONG || /^(?:\w*[a-z])?token/i.test(m[1]!)) && !/[|?]{2}[ \t]*["'`]?$/.test(m[0]))) { BESIDE.lastIndex = m.index + m[1]!.length; continue }
    const [start, end] = m[2] ? [at, at + upTo(text, at, m[2])] : [at, at + /^\S*/.exec(text.slice(at, at + 260))![0].replace(/[,;.)]+$/, '').length], value = text.slice(start, end)
    if (/^pwd$/i.test(m[1]!) && /^[~/.]/.test(value)) continue
    if (/[–—][ \t]*["'`]$/.test(m[0]) && /\s/.test(value)) continue
    if (value && !value.startsWith(REDACTED) && !STAND_IN.test(value) && !nameStrength(value.replace(/-/g, '_')) && !/^(?:string|number|undefined|object|boolean|function)$/.test(value) && secretLike(value, strength, true)) spans.push([start, end])
    BESIDE.lastIndex = Math.max(end, m.index + m[1]!.length)
  }
  MARKUP.lastIndex = 0
  for (let m = MARKUP.exec(text); m; m = MARKUP.exec(text)) {
    const strength = nameStrength((m[1] ?? m[2]!).replace(/\W+/g, '_')), at = MARKUP.lastIndex
    if (strength !== STRONG) { MARKUP.lastIndex = m.index + 1; continue }
    const end = at + upTo(text, at, m[3] ?? '<'), value = text.slice(at, end).trimEnd()
    if (!value.startsWith(REDACTED) && !STAND_IN.test(value) && !/^[{$]/.test(value) && secretLike(value, strength, false)) spans.push([at, at + value.length])
  }
  return spans
}
const TITLE = /(?:^|\n)([ \t>]{0,8})((?:[-*+]|\d{1,3}[.)])[ \t]{1,4})?(?:#{1,6}[ \t]{1,4}[*_]{0,3}|[*_]{2,3}|(?=[^\n]{0,60}(?:[Pp]hrase|[Ww]ords?|[Mm]nemonic)[^\n]{0,44}:[ \t]{0,40}\r?\n))(?:\d{1,3}[.)]?[ \t]{1,4})?(?:[^\w\s`*#|]{1,8}[ \t]{1,4})?`?([A-Za-z_](?:[\w -]{0,60}\w)?)`?(?:[ \t]{1,4}\([^()\n]{0,40}\))?[*_]{0,3}:?[*_]{0,3}(?:<br ?\/?>|\\)?[ \t]{0,40}\r?(?=\n)/g
const UNDERLINED = /(?:^|\n)([ \t>]{0,8}([A-Za-z_](?:[\w -]{0,60}\w)?):?[ \t]{0,8}\r?\n)[ \t>]{0,8}(=*|-*)[ \t]{0,8}\r?(?=\n|$)/g
const HTML_TITLE = /<(h[1-6]|dt|th|td|b|strong|label)(?:[ \t][^<>\n]{0,200})?>[ \t]{0,8}([A-Za-z_](?:[\w -]{0,60}\w)?)[ \t]{0,8}:?[ \t]{0,8}<\/\1>:?/gi
const HTML_VALUE = /\s{0,40}(?:<(?:p|pre|code|div|span|td|dd|b|strong|br)(?:[ \t][^<>\n]{0,200})?\/?>\s{0,40}){1,3}([^<\s]{1,300})/iy
const DRAWN_RULE = /\n[ \t>]{0,8}[+├╞]?[-=─═]{2,200}(?:[+┼╪][-=─═]{1,200}){1,60}[+┤╡]?[ \t]{0,40}\r?(?=\n)/g
const DRAWN_LINE = /^[ \t>]{0,8}[+├╞]?[-=─═]{2,200}(?:[+┼╪][-=─═]{1,200}){1,60}[+┤╡]?[ \t]{0,40}\r?$/
const FIELDS = /(?:^|\n)([\w "'-]{1,60}(?:[,;\t][\w "'-]{1,60}){1,60})\r?(?=\n)/g
const TABLE_RULE = /\n[ \t>]{0,8}(?=[^\n]{0,2000}\|)\|?[ \t]{0,40}:?-{1,200}:?[ \t]{0,40}(?:\|[ \t]{0,40}(?::?-{1,200}:?[ \t]{0,40})?){0,60}\r?(?=\n)/g
const TABLE_ROWS = 1000, TABLE_LENGTH = 64_000
const titleStrength = (name: string) => (PHRASE_NAMED.test(name) ? STRONG : nameStrength(name.replace(/^key[ -]+(?=\w)/i, '').replace(/[ -]+/g, '_')))
const PLACE = /^(?:[a-z][a-z\d+.-]{0,20}:\/\/|[~.]{0,2}\/(?:[\w.@-]+\/){1,20}[\w.@-]*\.\w{1,8}(?::\d+)?$|(?:~|\/(?:home|Users|root|etc|var|tmp|opt|srv|usr|mnt|private|Volumes|Applications))\/|(?:[\w.@-]+\/){1,20}[\w@-][\w.@-]*\.[A-Za-z]{1,8}(?::\d+)?$)/
function underName(name: string, value: string, code: boolean) {
  const said = name.trim(), strength = titleStrength(said)
  if (strength && phraseTitle(said) && SEED_PHRASE.test(value)) return true
  if (!strength || !value || /\s/.test(value) || PLACE.test(value) || nameStrength(/^([A-Za-z_]\w{0,80})=./.exec(value)?.[1] ?? '') || value.includes(REDACTED) || STAND_IN.test(value) || /^0x[\da-f]+$/i.test(value)) return false
  if (RANDOM.test(value)) return true
  if (strength !== STRONG || /^(?:\w*[a-z])?tokens?$/i.test(said) || said.split(/[ _-]+/).length > 4 || value.includes('…') || (!code && /^[\d.,]+(?:e[+-]?\d+)?$/i.test(value))) return false
  const mixed = value.length >= 6 && /\d/.test(value) && /[A-Za-z]/.test(value)
  return mixed || (code && CREDENTIAL.test(said) && secretLike(value, strength, true) && !/^[A-Z]+(?:_[A-Z]+)+$/.test(value))
}
const bare = (text: string, from: number, to: number): [number, number, boolean] => {
  const said = text.slice(from, to).trimEnd(), lead = /^[\s>]*(?:[-*+•][ \t]+)?[*_]{0,3}[`"']?/.exec(said)![0].length, tail = /[`"']?[*_]{0,3}$/.exec(said.slice(Math.max(lead, said.length - 8)))![0].length
  return [from + lead, Math.max(from + lead, from + said.length - tail), /[`"']$/.test(said.slice(0, lead))]
}
const cells = (text: string, from: number, to: number) => {
  const out: Span[] = []
  let a = from + /^[ \t>]*[|│]?/.exec(text.slice(from, Math.min(to, from + 80)))![0].length
  for (let i = a; i <= to && out.length < 60; i++) if (i === to || ((text[i] === '|' || text[i] === '│') && text[i - 1] !== '\\')) { out.push([a, i]); a = i + 1 }
  return out
}
const ofSecret = (name: string) => /^[A-Za-z_][\w -]*$/.test(name) && titleStrength(name) > 0
const ofField = (name: string) => titleStrength(name) === STRONG && (!/token/i.test(name) || /(?:api|access|auth|bot|refresh|secret)[ _-]?token/i.test(name))
const heads = (text: string, from: number, to: number) => cells(text, from, to).map(([a, b]) => { const [start, end] = bare(text, a, b); return text.slice(start, end).replace(/^[^\w`]{1,8}[ \t]+|[ \t]+\([^()]*\)$/g, '') })
function titled(text: string, reads: Reads): Span[] {
  const spans: Span[] = []
  TITLE.lastIndex = 0
  for (let m = TITLE.exec(text); m; m = TITLE.exec(text)) {
    const name = m[3]!, strength = titleStrength(name), at = TITLE.lastIndex
    if (!strength) continue
    const block = fenced(text, at, name, strength)
    if (block) { spans.push(...block.hide); reads(m.index + 1, block.end); continue }
    let from = at + 1, eol = text.indexOf('\n', from)
    for (let empty = 0; empty < 2 && eol >= 0 && !text.slice(from, eol).trim(); empty++) { from = eol + 1; eol = text.indexOf('\n', from) }
    const [start, end, code] = bare(text, from, eol < 0 ? text.length : eol)
    const next = m[2] !== undefined && /^([ \t>]*)[-*+•][ \t]/.exec(text.slice(from, from + 40))
    if (!(next && next[1]!.length <= m[1]!.length) && underName(name, text.slice(start, end), code)) spans.push([start, end])
    reads(m.index + 1, eol < 0 ? text.length : from)
  }
  UNDERLINED.lastIndex = 0
  for (let m = UNDERLINED.exec(text); m; m = UNDERLINED.exec(text)) {
    const name = m[2]!, end = UNDERLINED.lastIndex
    UNDERLINED.lastIndex = m.index + m[0].indexOf('\n', 1)
    if (!titleStrength(name)) continue
    if (end === text.length) { reads(m.index + 1, end); continue }
    if (m[3]!.length < 3) continue
    let from = end + 1, eol = text.indexOf('\n', from)
    for (let empty = 0; empty < 2 && eol >= 0 && !text.slice(from, eol).trim(); empty++) { from = eol + 1; eol = text.indexOf('\n', from) }
    const [start, stop, code] = bare(text, from, eol < 0 ? text.length : eol)
    if (underName(name, text.slice(start, stop), code)) spans.push([start, stop])
    reads(m.index + 1, eol < 0 ? text.length : from)
  }
  HTML_TITLE.lastIndex = 0
  for (let m = HTML_TITLE.exec(text); m; m = HTML_TITLE.exec(text)) {
    if (!titleStrength(m[2]!)) continue
    HTML_VALUE.lastIndex = HTML_TITLE.lastIndex
    const value = HTML_VALUE.exec(text), end = value ? HTML_VALUE.lastIndex : HTML_TITLE.lastIndex
    if (value && underName(m[2]!, value[1]!, /<(?:pre|code)\b/i.test(value[0]))) spans.push([end - value[1]!.length, end])
    const rest = value ? '' : text.slice(end, end + 700)
    reads(m.index, value || !/^\s*(?:<[^<>\n]*>\s*){0,3}(?:<[^<>\n]*)?$/.test(rest) ? end : text.length)
  }
  FIELDS.lastIndex = 0
  for (let m = FIELDS.exec(text); m; m = FIELDS.exec(text)) {
    const apart = /[,;\t]/.exec(m[1]!)![0], split = (line: string) => line.replace(/\r$/, '').split(apart), names = split(m[1]!).map((name) => name.replace(/^(["'])(.*)\1$/, '$2'))
    if (names.some((name) => !/^[A-Za-z_][\w -]*$/.test(name)) || !names.some(ofField)) continue
    let line = FIELDS.lastIndex + 1, end = FIELDS.lastIndex
    for (let row = 0; row < TABLE_ROWS && line - m.index < TABLE_LENGTH; row++) {
      const newline = text.indexOf('\n', line), eol = newline < 0 ? text.length : newline, values = split(text.slice(line, Math.min(eol, line + 4000)))
      if (newline >= 0 && values.length !== names.length) break
      let at = line
      values.forEach((value, n) => { const [start, stop] = bare(text, at, at + value.length); if (names[n] && ofField(names[n]!) && underName(names[n]!, text.slice(start, stop), false)) spans.push([start, stop]); at += value.length + 1 })
      end = eol
      if (newline < 0) break
      line = eol + 1
    }
    reads(m.index, line >= text.length ? text.length : end)
    FIELDS.lastIndex = Math.max(FIELDS.lastIndex, end)
  }
  for (const rule of [TABLE_RULE, DRAWN_RULE]) for (let m = (rule.lastIndex = 0, rule.exec(text)); m; m = rule.exec(text)) {
    const begin = text.lastIndexOf('\n', m.index - 1) + 1
    if (m.index - begin > 4000 || (rule === DRAWN_RULE && !/[|│]/.test(text.slice(begin, m.index)))) continue
    const names = heads(text, begin, m.index)
    if (!names.some(ofSecret)) continue
    let line = rule.lastIndex + 1, end = rule.lastIndex
    for (let row = 0; row < TABLE_ROWS && line <= text.length && line - begin < TABLE_LENGTH; row++) {
      const newline = text.indexOf('\n', line), eol = newline < 0 ? text.length : newline, said = text.slice(line, eol)
      if (newline >= 0 && !/[|│]/.test(said) && !DRAWN_LINE.test(said)) break
      cells(text, line, eol).forEach(([a, b], n) => { const [start, stop, code] = bare(text, a, b); if (names[n] && underName(names[n]!, text.slice(start, stop), code)) spans.push([start, stop]) })
      end = eol
      if (newline < 0) break
      line = eol + 1
      if (line >= text.length) { end = text.length; break }
    }
    reads(begin, end)
    rule.lastIndex = Math.max(rule.lastIndex, end)
  }
  const last = text.lastIndexOf('\n'), before = last > 0 ? text.lastIndexOf('\n', last - 1) + 1 : 0
  if (last > 0 && last - before < 4000 && text.length - last < 2000 && /^[\s>|:=+─═├╞┼╪┤╡-]*$/.test(text.slice(last)) && /[|│]/.test(text.slice(before, last)) && heads(text, before, last).some(ofSecret)) reads(before, text.length)
  return spans
}
const BY_HAND: Array<[rule: RegExp, could: (value: string) => boolean]> = [
  [/(?<![\w$.-])(?:PIN|PUK|[Pp]in|[Pp]uk)(?:[ _-]?(?:CODE|[Cc]ode))?[*_"'`\\]{0,4}(?:[ \t]{0,8}(?::=|[:=–—])(?!=)[*_]{0,3}|[ \t]{1,8}(?:is|was)(?=[ \t]))[ \t]{0,8}[*_"'`\\]{0,4}(\d{4,12})(?![\w%]|[.,:/-]\d)/g, () => true],
  [/(?<![\w$.-])(?:wpa_)?(?:psk|pw)[*_"'`\\]{0,4}[ \t]{0,8}(?::=|[:=–—])(?!=)[*_]{0,3}[ \t]{0,8}[*_"'`\\]{0,4}(?=[^\s"'`\\]{0,200}\d)(?=[^\s"'`\\]{0,200}[A-Za-z])([^\s"'`\\,;<>(){}[\]*|]{6,128})(?![\w([])/gi, (value) => !/^[~.]{0,2}\//.test(value) && !PLACE.test(value) && secretLike(value, COUNTED, true)],
  [/(?<![\w./@:%+-])(?!(?:mailto|sips?|xmpp|acct|npm|ssh|git|tel|cc|bcc|from|to):)[A-Za-z_][\w.-]{0,60}:([^\s:@/"'`\\]{4,200})(?=@(?:localhost|[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}):\d{2,5}(?!\w))/gi, (value) => secretLike(value, COUNTED, true)],
  [/:(?:\\{1,4}\/){2}[^\s:@/\\"'`<>[]{0,256}:([^\s@/\\"'`<>]{1,1024})(?=@)/g, () => true],
  [/%3A(?:%2F){2}(?:[^\s:%@&?#"'`/]|%(?!40|3A|2F|3F|23)[\dA-F]{2}){0,256}(?::|%3A)((?:[^\s%@&?#"'`/]|%(?!40|2F|3F|23)[\dA-F]{2}){1,1024})(?=@|%40)/gi, () => true],
  [/\bwpa_passphrase[ \t]{1,8}(?:"[^"\n]{1,64}"|'[^'\n]{1,64}'|[^\s"']{1,64})[ \t]{1,8}["']?([^\s"'`|;<>]{8,63})/g, (value) => secretLike(value, WEAK, false)],
  [/\bnet1?(?:\.exe)?[ \t]{1,8}user[ \t]{1,8}(?:"[^"\n]{1,64}"|[^\s"'/]{1,64})[ \t]{1,8}["']?(?=[^\s"'\/]{0,200}\d|[^\s"'\/]{1,200}["']?[ \t]{1,8}\/(?:add|domain|active|expires)\b)([^\s"'\/][^\s"']{3,200})/gi, (value) => secretLike(value, COUNTED, true)],
  [/(?<=^|[\s{,\\])\\{0,7}["']_?auth\\{0,7}["'][ \t]{0,8}:[ \t]{0,8}\\{0,7}["'](?=[^\s"']{0,400}\d)([A-Za-z\d+/]{8,2000}={0,2})(?=\\{0,7}["'])/g, () => true],
]
const IN_CODE = 2
const LOGIN_PAIR = /(?<!\w)(?:user(?:[ _-]?name)?|login|e-?mail|account)[ \t]{0,4}[/&+][ \t]{0,4}(?:password|passphrase|passcode|pass|pw)[*_`"']{0,4}[ \t]{0,8}(?:[:=–—][*_]{0,3}[ \t]{0,8}(?:\r?\n)?|\r?\n)/gi
const LOGIN_VALUES = /[ \t>*_`"'-]{0,8}[^\s,;|]{1,100}?[*_`"']{0,4}([ \t]{0,8}[/,:|][ \t]{0,8}|[ \t]{1,8})[*_`"']{0,4}([^\s*`"'/,|]{4,200})/y
function byHand(text: string, page: boolean, reads: Reads): Span[] {
  const spans: Span[] = []
  for (const [rule, could] of page ? BY_HAND.slice(IN_CODE) : BY_HAND) for (const m of text.matchAll(rule)) {
    const end = m.index + m[0].length, value = m[1]!
    if (!STAND_IN.test(value) && !value.includes(REDACTED) && could(value)) spans.push([end - value.length, end])
  }
  LOGIN_PAIR.lastIndex = 0
  for (let m = LOGIN_PAIR.exec(text); m; m = LOGIN_PAIR.exec(text)) {
    const at = LOGIN_VALUES.lastIndex = LOGIN_PAIR.lastIndex, value = LOGIN_VALUES.exec(text)
    if (value && !STAND_IN.test(value[2]!) && !PLACE.test(value[2]!) && secretLike(value[2]!, value[1]!.trim() ? COUNTED : WEAK, false)) spans.push([LOGIN_VALUES.lastIndex - value[2]!.length, LOGIN_VALUES.lastIndex])
    if (m[0].includes('\n')) reads(m.index, at)
  }
  return spans
}
const VALUE_FIRST = new RegExp(`(?<![\\w-])${MARK}(?:value|val|default|content)${MARK}[ \\t]{0,8}(?::|=(?=[ \\t]{0,8}["']))[ \\t]{0,8}(?=\\S)`, 'gi')
const NAME_AFTER = new RegExp(`${MARK}${BETWEEN}${APART}${MARK}(?:name|key|id|label|variable|var|field|header)${MARK}[ \\t]{0,8}[:=][ \\t]{0,8}${MARK}([A-Za-z_][\\w-]{0,80})(?=${MARK}[ \\t]{0,8}(?:[,}\\])\\r\\n#]|$))`, 'iy')
const FIELD_LINE = /^[ \t]*(?:["'][\w-]{1,60}["']|[A-Za-z_][\w-]{0,60})[ \t]*:/
const INPUT = /<[A-Za-z][\w.:-]{0,40}(?=[ \t])[^<>\n]{0,200}?[ \t]value=(["'])([^"'\n]{1,400})\1[^<>\n]{0,200}?[ \t](?:name|key|id|type)=["']([A-Za-z_][\w.:-]{0,80})["']/g
const NAMED_AFTER = /(?<=\S)[ \t]{1,8}(?:(?:is|was|as|=>|->|→|#|\/\/|(?<=["'`][*_]{0,3}[ \t]{1,8})for)[ \t]{1,8}|\()(?=[*_`"']{0,3}[A-Za-z_])/g
const NAMELIKE = /^[A-Za-z]+\d{0,2}(?:_(?:[A-Za-z]+\d{0,2}|\d{1,2}))*$/
const VERSIONED = /^[A-Za-z]+\d{0,2}(?:[-_.:](?:[A-Za-z]+\d{0,2}|\d{1,8}[A-Za-z]?))*$/
const ARTICLE = /^(?:the|a|an|my|your|our|his|her|their|its|this|that)$/i
const GOES_FURTHER = /^(?:for|of|to|on|in|at|from|by|with|and|or|but|so|now|there|here|until|again|you|we|i|it)$/i
const QUOTED_ENV = /(?:\bEnvironment=[^\n"']{0,200}|(?<=[ \t])(?:-e|--env|--build-arg|--set)[ \t=]{1,4}|\bexport[ \t]{1,4})(["'])([A-Za-z_]\w{0,80})=(?=\S)/g
const ENV_LENGTH = 400
const WORDS_AFTER = /(?:^|\n)[ \t>]{0,8}(?:(?:[-*+•]|\d{1,3}[.)])[ \t]{1,4})?[*_`"']{0,3}([A-Za-z](?:[\w -]{0,60}\w)?)[*_`"']{0,3}:[*_]{0,3}[ \t]{1,8}(?=[^\s"'`([{<])([^\n]{1,200})/g
const SPACED_NAME = /(?:^|[ _-]|[a-z](?=P))pass(?:word|wd|code)$|(?:^|[ _-])pwd$/i
const TELLS = /^(?:the|a|an|my|our|is|are|be|been|must|should|can|was|were|to|for|your|you|see|ask|it|this|that|has|have|had|not|no|will|same|if|when|new|required|optional|string)$/i
const SAID_WORD = /^[\p{L}\p{N}!@#$%^&*+_'’-]{1,60}[.,!?]?$/u
function behind(text: string, page: boolean, reads: Reads): Span[] {
  const spans: Span[] = []
  const give = (start: number, end: number, name: string, quoted: boolean) => {
    const value = text.slice(start, end), strength = nameStrength(name.replace(/\W+/g, '_'))
    if (strength && value && !value.startsWith(REDACTED) && !STAND_IN.test(value) && value.toLowerCase() !== name.toLowerCase() && secretLike(value, strength, quoted)) spans.push([start, end])
  }
  const lineEnd = (at: number) => { const eol = text.indexOf('\n', at); return eol < 0 ? text.length : eol }
  let eol = -1
  VALUE_FIRST.lastIndex = 0
  while (VALUE_FIRST.test(text)) {
    const at = VALUE_FIRST.lastIndex
    if (at > eol) eol = lineEnd(at)
    const near = text.slice(at, Math.min(eol, at + ENV_LENGTH))
    let [start, end] = argument(text, at, true)
    const quoted = start > at
    if (!quoted && !/[,}]/.test(near)) end = at + near.replace(/[ \t]#.*$/, '').trimEnd().length
    NAME_AFTER.lastIndex = end
    const name = NAME_AFTER.exec(text)?.[1]
    if (name) give(start, end, name, quoted)
    let to = name ? NAME_AFTER.lastIndex : eol
    if (!name) for (let line = 0; line < 5 && to < text.length; line++) { const next = lineEnd(to + 1), said = text.slice(to + 1, Math.min(next, to + 200)); to = next; if (next < text.length && !FIELD_LINE.test(said)) break }
    reads(at, to)
    VALUE_FIRST.lastIndex = Math.max(at, end)
  }
  for (const m of text.matchAll(INPUT)) { const at = m.index + m[0].indexOf(m[2]!, m[0].search(/[ \t]value=/) + 7); give(at, at + m[2]!.length, m[3]!, false) }
  NAMED_AFTER.lastIndex = 0
  for (let m = NAMED_AFTER.exec(text); m; m = NAMED_AFTER.exec(text)) {
    let from = m.index
    while (from > 0 && m.index - from <= 256 && !/\s/.test(text[from - 1]!)) from--
    const said = text.slice(from, m.index), lead = /^[*_("'`]*/.exec(said)![0], value = said.slice(lead.length).replace(/[*_"'`]{1,4}$/, ''), code = /["'`]/.test(lead)
    if (value.length < 5 || value.length > 256) continue
    const after = /^[^.,;:!?)\n]*/.exec(text.slice(NAMED_AFTER.lastIndex, NAMED_AFTER.lastIndex + 80))![0].replace(/[*_`"']+(?=\s|$)|(?<=^|\s)[*_`"']+/g, '').trim().split(/\s+/)
    if (ARTICLE.test(after[0]!)) after.shift()
    const more = after.findIndex((word) => GOES_FURTHER.test(word)), name = after.slice(0, more < 0 ? undefined : more).join(' ')
    const last = name.split(' ').at(-1)!
    if (m[0].endsWith('(') && (/^secrets?$|s$/i.test(last) || !/\d/.test(value))) continue
    const spoken = /^[ \t]+(?:is|was|as|for)\b/.test(m[0]), named = nameStrength(value) > 0
    if (spoken ? named && /^[A-Za-z]+(?:_[A-Za-z\d]+)*$/.test(value) : NAMELIKE.test(value) && (named || value.includes('_'))) continue
    if (!CREDENTIAL.test(last) && !CREDENTIAL_WORDS.has(last.toLowerCase()) && VERSIONED.test(value)) continue
    if (/^[A-Za-z_][\w -]*$/.test(name) && name.split(' ').length <= 4 && nameStrength(last) && underName(name, value, code)) spans.push([from + lead.length, from + lead.length + value.length])
  }
  QUOTED_ENV.lastIndex = 0
  for (let m = QUOTED_ENV.exec(text); m; m = QUOTED_ENV.exec(text)) {
    const at = QUOTED_ENV.lastIndex, near = text.slice(at, at + ENV_LENGTH)
    let end = 0
    while (end < near.length && near[end] !== m[1]) end += near[end] === '\\' ? 2 : 1
    const closed = end < near.length
    if (!closed) end = Math.min(...[near.indexOf('\n'), near.length].filter((n) => n >= 0))
    if (nameStrength(m[2]!) === STRONG) { give(at, at + end, m[2]!, true); reads(m.index, closed ? at + end : at + near.length) }
    QUOTED_ENV.lastIndex = at + end
  }
  WORDS_AFTER.lastIndex = 0
  if (!page) for (let m = WORDS_AFTER.exec(text); m; m = WORDS_AFTER.exec(text)) {
    const start = WORDS_AFTER.lastIndex - m[2]!.length, line = m[2]!.replace(/[ \t]\(.*$/, '').trimEnd(), words = line.split(/[ \t]+/)
    if (!SPACED_NAME.test(m[1]!) || words.length < 2 || words.length > 8 || words.some((word) => TELLS.test(word) || !SAID_WORD.test(word) || NO_TEXT.test(word))) continue
    if (/\d/.test(words[0]!) && words.slice(1).every((word) => PLAIN_WORD.test(word) && !/^[A-Z]/.test(word))) continue
    give(start, start + line.length, 'password', false)
  }
  return spans
}
function upTo(text: string, at: number, mark: string) {
  const near = text.slice(at, at + 4096), line = near.indexOf('\n'), end = near.indexOf(mark)
  return end < 0 || (line >= 0 && line < end) ? 0 : end
}

const BASE64_RUN = /[A-Za-z0-9+/]{1024}/g, BASE64_LETTER = /[A-Za-z0-9+/]/, DATA_URL = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,$/
export function encodedRuns(text: string) {
  const runs: Array<{ index: number; 0: string }> = []
  let from = 0
  BASE64_RUN.lastIndex = 0
  for (let m = BASE64_RUN.exec(text); m; m = BASE64_RUN.exec(text)) {
    let end = BASE64_RUN.lastIndex
    while (end < text.length && BASE64_LETTER.test(text[end]!)) end++
    const lead = DATA_URL.exec(text.slice(Math.max(from, m.index - 300), m.index))?.[0].length ?? 0
    for (let n = 0; n < 2 && text[end] === '='; n++) end++
    const run = text.slice(m.index - lead, end)
    if (lead || /[+/]/.test(run)) runs.push({ index: m.index - lead, 0: run })
    BASE64_RUN.lastIndex = from = end
  }
  return runs
}

const AGAINST_REFERENCE = /(([\uE000-\uF8FF])\2{9,}["'`]{0,2})(?!redacted)(?=[^\s\uE000-\uF8FF]{0,300}?[\p{L}\p{N}]{4})[\p{L}\p{N}](?:(?!<\/)[^\s"'`\uE000-\uF8FF]){3,}/gu
export const mask = (text: string, blocks?: Span[], page = false) => aroundReferences(text, (marked) => maskText(marked, blocks, page).replace(AGAINST_REFERENCE, `$1${REDACTED}`))
function maskText(text: string, blocks?: Span[], page = false) {
  if (text.length < 1024) return maskPlain(text, 0, blocks, page)
  let out = '', from = 0
  for (const run of encodedRuns(text)) {
    out += maskPlain(text.slice(from, run.index), from, blocks, page) + run[0]
    from = run.index + run[0].length
  }
  return from ? out + maskPlain(text.slice(from), from, blocks, page) : maskPlain(text, 0, blocks, page)
}

export function maskShapes(text: string, at = 0, blocks?: Span[]) {
  let safe = text.replace(PEM, (block, _label, index: number) => { blocks?.push([at + index, at + index + block.length]); return hide(block) })
  for (const [kind, regex] of Object.entries(SECRET_PATTERNS)) if (kind !== 'env_secret') safe = safe.replace(regex, hide)
  safe = safe.replace(AUTHORIZATION, (all, lead: string, value: string) => (secretLike(value, WEAK, false) ? lead + hide(value) : all))
  safe = safe.replace(BEARER, (all, lead: string) => lead + hide(all.slice(lead.length))).replace(URL_PASSWORD, (all, lead: string) => lead + hide(all.slice(lead.length)))
  return maskRows(maskAddresses(safe)).replace(URL_USER, (all, user: string) => all.slice(0, -user.length) + hide(user))
}

const REMARK_BETWEEN = /(?<=([=:,(|?][ \t]{0,8})?)\/\*(?:[^*\n]|\*(?!\/)){0,400}\*\/(?=([ \t]{0,8}(?:[=:|?!\]]|\/\*))?)/g
const withoutRemarks = (text: string) => (text.includes('/*') ? text.replace(REMARK_BETWEEN, (remark, before?: string, after?: string) => (before ?? after ? ' '.repeat(remark.length) : remark)) : text)
const spansOf = (text: string, page: boolean, reads: Reads): Span[] => [...argued(text, page, reads), ...assigned(text, page, reads), ...besides(text), ...titled(text, reads), ...byHand(text, page, reads), ...behind(text, page, reads)]
export function spansIn(text: string, page = false, reads: Reads = () => {}): Span[] {
  const plain = withoutRemarks(text), spans = spansOf(text, page, reads)
  return plain === text ? spans : [...spans, ...spansOf(plain, page, reads)]
}

function maskPlain(text: string, at = 0, blocks?: Span[], page = false) {
  const safe = maskShapes(text, at, blocks)
  const read: Span[] = [], reads: Reads = (start, end) => { read.push([start, end]) }
  const spans = spansIn(safe, page, reads), start = blocks ? stillOpen(safe, read) : -1
  if (blocks && start >= 0) {
    if (blocks.some(([from]) => from >= at)) blocks.push([at, at + text.length])
    else {
      let line = text.length
      for (let i = safe.indexOf('\n', start); i >= 0; i = safe.indexOf('\n', i + 1)) line = text.lastIndexOf('\n', line - 1)
      blocks.push([Math.max(at, at + line - 1), at + text.length])
    }
  }
  return hideSpans(safe, spans)
}

export const maskSecrets = (text: string, page = false) => mask(text, undefined, page)

export class MaskedText {
  static readonly empty = new MaskedText('', '', '', '')
  private constructor(private readonly kept: string, private readonly keptShown: string, private readonly open: string, private readonly openShown: string) {}
  get length() { return this.kept.length + this.open.length }
  get shown() { return this.keptShown + this.openShown }
  get clear() { return this.kept === this.keptShown && this.open === this.openShown }

  write(offset: number, text: string): { text: MaskedText; from: number; rest: string } {
    const base = offset < this.kept.length ? new MaskedText('', '', this.kept + this.open, this.shown) : this
    const open = base.open.slice(0, offset - base.kept.length) + text
    const blocks: Span[] = []
    const shown = mask(open, blocks)
    let same = 0
    while (same < shown.length && shown.charCodeAt(same) === base.openShown.charCodeAt(same)) same++
    let cut = open.lastIndexOf('\n') + 1
    for (let i = blocks.length - 1; i >= 0 && cut; i--) if (blocks[i]![0] < cut && cut <= blocks[i]![1]) cut = open.lastIndexOf('\n', blocks[i]![0]) + 1
    const after = cut ? mask(open.slice(cut)) : shown
    const next = cut ? new MaskedText(base.kept + open.slice(0, cut), base.keptShown + shown.slice(0, shown.length - after.length), open.slice(cut), after) : new MaskedText(base.kept, base.keptShown, open, shown)
    return { text: next, from: base.keptShown.length + same, rest: shown.slice(same) }
  }
}

const beside = (value: unknown, strength: number) => (strength && typeof value === 'string' && !/\s/.test(value) && secretLike(value, strength, true) ? REDACTED : value)

export class TooDeep extends Error {}
export function maskJson(value: unknown, ids: boolean, depth = 0, inList = false): unknown {
  if (typeof value === 'string') return value.length < 5 ? value : mask(value)
  if (!value || typeof value !== 'object') return value
  if (depth > 32) throw new TooDeep()
  if (Array.isArray(value)) {
    const list = value.map(x => maskJson(x, ids, depth + 1, true))
    const row = inList ? labelStrength(list[0]) : NOT_SECRET
    return row ? list.map((x, i) => (i ? beside(x, row) : x)) : list
  }
  const o = Object.fromEntries(Object.entries(value).map(([k, x]) => [k, ids && (k === 'id' || k === 'kind') ? x : beside(maskJson(x, ids, depth + 1), labelStrength(k))]))
  if ('value' in o) o['value'] = beside(o['value'], labelStrength(o['label'] ?? o['name'] ?? o['key']))
  const { columns, rows } = o as { columns?: unknown; rows?: unknown }
  if (Array.isArray(columns) && Array.isArray(rows)) {
    const secret = columns.map(labelStrength)
    if (secret.some(Boolean)) o['rows'] = rows.map(row => (Array.isArray(row) ? row.map((x, i) => beside(x, secret[i] ?? NOT_SECRET)) : row))
  }
  return o
}
