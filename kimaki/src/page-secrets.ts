import { CREDENTIAL, CREDENTIAL_WORDS, NO_TEXT, RANDOM, REDACTED, STAND_IN, STATE, STRONG, maskSecrets, maskShapes, nameStrength, phraseName, spansIn, words } from './mask-secrets.ts'
import { aroundReferences } from './secret-patterns.ts'

export type Place = { at: number; name: string }

type Bound = { name: string; strength: number; far: boolean }
type Frame = {
  open: string; bound: Bound | null; base: Bound | null
  asks: number; count: number; first: string; only: string
  head: boolean; index: boolean; body: boolean; callee: string
  bytes: number; steps: number; number: number; words: number
  field: string; pair: string
  start: number; said: string
}
const KINDS = /^(?:utf-?(?:8|16le)|hex|base64(?:url)?|ascii|latin1|binary|array|string|number|boolean|undefined|object|function|symbol|bigint|text|hidden)$/
const SETS = /^(?:set|append|header|add|put|store|save|define|write|insert)/i
const JOINS = new Set(['in', 'of', 'instanceof', 'as', 'satisfies'])
const HEADS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch'])
const KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'try', 'finally', 'void', 'delete', 'throw', 'new', 'await', 'yield', 'default', 'extends', 'const', 'let', 'var', 'export', 'static', 'readonly', 'public', 'private', 'protected', 'declare', 'async', 'function', 'class', 'get', 'set', 'import', 'from', ...HEADS])
const SPACE = /[\s\uFEFF]+/y, WORD = /[\w$\u0080-\uFFFF]+/y
const MARK = />>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d)|\+\+|--|[-+*/%&|^]=|[^]/y
const PAIR = /^(?:name|key|label|variable|var|field|header)$/i, ENV = /^[A-Z][A-Z\d]*(?:_[A-Z\d]+)+$/
const HOLDER = /^(?:value|current|default|defaultValue)$/
const BYTES = 16, FEW_BYTES = 8, PHRASE = 12, REGEX_LENGTH = 5000
function closes(code: string, at: number, mark: string) {
  for (let i = at; i < code.length; i++) {
    const c = code[i]
    if (c === '\\') { if (code[i + 1] === '\r' && code[i + 2] === '\n') i++; i++ } else if (c === mark) return i
    else if (mark === '`' ? c === '$' && code[i + 1] === '{' : c === '\n' || c === '\r') return mark === '`' ? i : -1
  }
  return mark === '`' ? code.length : -1
}
function regexEnd(code: string, at: number) {
  let list = false
  for (let i = at + 1; i < code.length && i < at + REGEX_LENGTH; i++) {
    const c = code[i]
    if (c === '\n' || c === '\r') return -1
    if (c === '\\') i++
    else if (c === '[') list = true
    else if (c === ']') list = false
    else if (c === '/' && !list) return i + 1
  }
  return -1
}

const nameWords = (name: string) => words(name.replace(/-/g, '_'))
const strengthOf = (name: string) => (name.length > 100 ? 0 : nameStrength(name.replace(/-/g, '_')))
export function scriptSecrets(code: string, say: (place: Place) => void) {
  const frame = (open: string, base: Bound | null): Frame => ({ open, bound: base, base, asks: 0, count: 0, first: '', only: '', head: false, index: false, body: false, callee: '', bytes: 0, steps: 0, number: -9, words: 0, field: '', pair: '', start: 0, said: '' })
  const stack: Frame[] = [], strengths = new Map<string, number>()
  let f = frame('', null), last = '', before = '', operand = false, name = '', owner = '', compared = '', string = '', stringAt = 0, turned = false
  const strength = (of: string) => {
    let s = strengths.get(of)
    if (s === undefined) strengths.set(of, s = strengthOf(of.replace(/^\$+|\$+$/g, '')))
    return s
  }
  const judge = (value: string, at: number, bound: Bound) => { if (looksSecret(value, bound)) say({ at, name: bound.name }) }
  const bind = (to: string) => {
    const s = strength(to)
    if (s) { if (!f.bound || s >= f.bound.strength || f.bound.far) f.bound = { name: to, strength: s, far: false } }
    else if (f.bound?.far) f.bound = null
    else if (f.bound && f.open === '{' && DESCRIBES.has(words(to).at(-1) ?? '')) f.bound = { ...f.bound, far: true }
  }
  const step = (piece: string, value = '', literal = false) => {
    if (f.count === 0 && last === f.open) { f.only = value; if (literal) f.first = value } else f.only = ''
    before = last
    last = piece
  }
  const literal = (value: string, at: number) => {
    if (operand) f.bound = f.base
    if (!(f.open === '{' && !f.body && (last === '{' || last === ','))) {
      if (f.bound) judge(value, at, f.index && !f.count ? { ...f.bound, far: true } : f.bound)
      if (compared) judge(value, at, { name: compared, strength: STRONG, far: false })
      if (f.open === '{' && PAIR.test(f.field)) f.pair = value
      else if (f.open === '{' && f.pair && /^val(?:ue)?$/i.test(f.field) && strength(f.pair) === STRONG && (random(value) || ENV.test(f.pair))) judge(value, at, { name: f.pair, strength: STRONG, far: false })
      if (f.open === '[' && f.bound && !f.bound.far && phraseName(f.bound.name) && /^[a-z]{3,8}$/.test(value) && ++f.words === PHRASE) say({ at, name: f.bound.name })
      if (last === ',' && f.count === 1 && f.first && strength(f.first) === STRONG && (random(value) || (f.open === '(' ? SETS.test(f.callee) : f.open === '[' && /[[(]/.test(stack.at(-1)?.open ?? '')))) judge(value, at, { name: f.first, strength: STRONG, far: false })
    }
    said(value, at + 1, say)
    step('string', value, true)
    operand = true
    name = string = value
    stringAt = at
    owner = compared = ''
  }
  for (let i = 0; i < code.length;) {
    const c = code[i]!
    SPACE.lastIndex = i
    if (SPACE.test(code)) { i = SPACE.lastIndex; continue }
    if (c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      const line = code[i + 1] === '/', close = code.indexOf(line ? '\n' : '*/', i + 2), end = close < 0 ? code.length : close
      said(code.slice(i + 2, end), i + 2, say)
      i = line || close < 0 ? end : end + 2
      continue
    }
    if (c === '`' || (c === '}' && f.open === '${')) {
      let start = i, text = ''
      if (c === '}') { start = f.start; text = f.said; f = stack.pop()!; operand = false; last = '`' }
      else if (operand && !/\s/.test(code[i - 1]!)) operand = false
      const end = closes(code, i + 1, '`')
      text += code.slice(i + 1, end)
      i = end + 1
      if (code[end] !== '$') { literal(text, start); continue }
      stack.push(f)
      f = Object.assign(frame('${', f.bound), { start, said: text })
      last = '${'
      operand = false
      name = compared = ''
      i++
      continue
    }
    if (c === '"' || c === "'") {
      const end = closes(code, i + 1, c)
      if (end < 0) { i++; continue }
      literal(code.slice(i + 1, end), i)
      i = end + 1
      continue
    }
    WORD.lastIndex = i
    const word = WORD.exec(code)?.[0]
    if (word) {
      const at = i, member = last === '.' || last === '?.'
      i += word.length
      if (c >= '0' && c <= '9') {
        const n = Number(word)
        if (f.open !== '[' || !(n < 256)) f.bytes = -Infinity
        else {
          if (n === f.number + 1) f.steps++
          f.number = n
          if ((++f.bytes === BYTES || (f.bytes === FEW_BYTES && f.bound && /(?:secret|private).*key/i.test(f.bound.name))) && f.steps < f.bytes / 2 && f.bound && nameWords(f.bound.name).some((part) => /^(?:seed|key|secret|token|mnemonic|private|wallet)s?$/.test(part))) say({ at, name: f.bound.name })
        }
        step('number', word)
        operand = true
        name = compared = ''
        continue
      }
      if (!member) {
        if (operand && JOINS.has(word)) { operand = false; last = word; name = ''; continue }
        if (operand) { f.bound = f.base; f.asks = 0 }
        if (KEYWORDS.has(word)) {
          if (word === 'case' || word === 'default') f.asks++
          operand = false
          step(word)
          name = word
          owner = compared = ''
          continue
        }
      }
      if (!member) turned = before === 'string' && /^[!=]==?$/.test(last)
      if (turned && strength(word) === STRONG) judge(string, stringAt, { name: word, strength: STRONG, far: false })
      owner = member ? name || owner : ''
      step('word', word)
      operand = true
      name = word
      compared = ''
      continue
    }
    if (c === '/' && !operand) {
      const end = regexEnd(code, i)
      if (end > 0) { step('regex'); operand = true; name = compared = ''; i = end; continue }
    }
    MARK.lastIndex = i
    const mark = MARK.exec(code)![0], named = owner && HOLDER.test(name) ? owner : name, was: boolean = operand
    i += mark.length
    compared = ''
    operand = false
    switch (mark) {
      case '=': case '+=': case '||=': case '&&=': case '??=': if (named) bind(named); name = ''; break
      case '||': case '??': if (named && last !== 'string') bind(named); name = ''; break
      case '==': case '===': case '!=': case '!==': if (strength(name) === STRONG) compared = name; break
      case '?': f.asks++; break
      case ':':
        if (last === '?') { f.asks--; bind(name) } else if (f.asks > 0) f.asks--
        else if (named) { bind(named); f.field = named }
        name = ''
        break
      case '.': case '?.': break
      case ',': f.bound = f.base; f.asks = 0; f.count++; f.field = name = ''; break
      case ';': f.bound = f.base; f.asks = 0; name = ''; break
      case '(': case '[': case '{': {
        const body = mark === '{' && (/^(?:|[;{})]|=>|word)$/.test(last) || (KEYWORDS.has(last) && last !== 'return' && last !== 'default')), head = HEADS.has(last)
        const base = head || (mark === '(' && name === 'PublicKey') ? null : f.bound && body ? { ...f.bound, far: true } : f.bound
        stack.push(f)
        f = Object.assign(frame(mark, base), { head, body, index: mark === '[' && was, callee: name })
        name = ''
        break
      }
      case ')': case ']': case '}': {
        const { head, body, index, only, count } = f
        f = stack.pop() ?? frame('', null)
        operand = !head && !body
        name = mark === ']' && index && !count ? only : ''
        break
      }
      case '++': case '--': operand = was; break
      case '!': operand = was; break
      default: name = ''
    }
    step(mark)
  }
}

const ISSUED = new Set(['api', 'secret', 'private', 'priv', 'access', 'auth', 'bearer', 'refresh', 'encryption', 'signing', 'master', 'client', 'rpc', 'service', 'account', 'license', 'webhook', 'admin', 'deploy', 'ssh', 'wallet', 'bot', 'hmac', 'jwt', 'session'])
const LOGIN = new Set(['db', 'database', 'user', 'admin', 'root', 'login', 'smtp', 'mysql', 'postgres', 'pg', 'redis', 'mongo', 'ftp', 'ssh', 'wifi', 'my', 'email', 'mail', 'account', 'proxy', 'basic', 'auth', 'http', 'sudo'])
const DESCRIBES = new Set(['type', 'types', 'name', 'names', 'label', 'placeholder', 'hint', 'title', 'text', 'message', 'msg', 'error', 'field', 'input', 'id', 'selector', 'class', 'url', 'uri', 'path', 'file', 'postfix', 'prefix', 'suffix', 'regex', 'regexp', 'pattern', 'format', 'kind', 'mode', 'method', 'algorithm', 'alg', 'header', 'param', 'event', 'icon', 'color', 'style', 'description', 'help', 'link', 'element', 'el', 'length', 'policy', 'strength', 'state', 'status', 'lengths', 'iv', 'cipher', 'ciphertext', 'host', 'size', 'disabled', 'limit', 'string', 'info', 'protected', 'exception', 'balance', 'locale', 'language', 'rule', 'rules', 'button', 'dialog'])
const COMMON = new Set(['access', 'type', 'current', 'new', 'old', 'auth', 'wrong', 'invalid', 'missing', 'weak', 'reset', 'forgot', 'forgotten', 'user', 'client', 'id', 'x', 'the', 'your', 'enter', 'my', 'a', 'no', 'bad', 'show', 'hide', 'confirm', 'repeat', 'change', 'set', 'required', 'expired', 'refresh', 'bearer', 'csrf', 'xsrf', 'session', 'api', 'token', 'tokens', 'key', 'keys', 'password', 'passwords', 'passwd', 'pass', 'secret', 'secrets', 'passphrase', 'private', 'public', 'is', 'too', 'short', 'unexpected', 'illegal', 'input', 'field', 'form', 'login', 'text', 'name', 'error'])
const SECRET_SAID = /pass(?:word|phrase|code)?|secret|token|key|phrase|seed/i
const sentence = (value: string) => { const said = value.trim().split(/\s+/); return said.length > 1 && said.every((word) => /^["'“‘(]?(?:[A-Za-z]+(?:['’-][a-z]+)*|\d{1,2})["'”’)]?[.,:;!?…]*$/.test(word)) && (SECRET_SAID.test(value) || (said.length > 2 && /[.:!?…]$/.test(value)) || (said.length > 4 && /^[A-Z][a-z]* /.test(value))) }
const WALLET = /^[a-z]{3,8}(?:[ ,]+[a-z]{3,8}){11,}$/
const ALPHABET = /abcdefghijklm|0123456789|1234567890/i
function random(value: string) {
  if (/\s/.test(value) || value.length < 6 || /^0x[\da-f]{1,8}$/i.test(value) || /^[\w+.-]*:\/\/|^\.{0,2}\//.test(value) || ALPHABET.test(value)) return false
  if (/^\d{6,}$/.test(value)) return true
  if (/^[A-Za-z\d]{12,}$/.test(value) && value.length < 3 * words(value).length) return true
  if (!/^[\w+/=.:@!#$%^&*~-]+$/.test(value)) return false
  const odd = value.split(/[^A-Za-z\d]+/).filter((part) => /[A-Za-z]/.test(part) && !/^[A-Za-z]*\d{0,3}$/.test(part)).join('')
  return odd.length > 3 && value.length > 7 && (odd.match(/\d/g)?.length ?? 0) > 1
}

export function looksSecret(value: string, { name, strength, far }: Bound) {
  if (value === REDACTED || !value || NO_TEXT.test(value) || STATE.test(value) || STAND_IN.test(value) || KINDS.test(value)) return false
  const letters = (text: string) => text.replace(/[^A-Za-z\d]/g, '').toLowerCase()
  if (letters(value) === letters(name)) return false
  if (far) return RANDOM.test(value) && random(value)
  if (phraseName(name.replace(/-/g, '_')) && /^[a-z]{3,}(?:[ ,]+[a-z]{3,}){2,}$/.test(value) && (!sentence(value) || WALLET.test(value))) return true
  const own = nameWords(name), pass = own.includes('pass')
  if (random(value) || (own.at(-1) === 'token' && /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[\w-]{10,}$/.test(value))) return true
  if (pass && own.length === 1) return !/\s/.test(value) && /[^A-Za-z_-]/.test(value) && value.length > 5
  if (strength !== STRONG || DESCRIBES.has(own.at(-1)!)) return false
  const chosen = CREDENTIAL.test(name) || own.some((word) => CREDENTIAL_WORDS.has(word)) || (pass && own.some((word) => LOGIN.has(word)))
  const issued = own.some((word) => word === 'token' || word === 'key' || word === 'keys') && own.some((word) => ISSUED.has(word))
  if ((!chosen && !issued) || sentence(value)) return false
  return !(/^[A-Za-z _./-]+$/.test(value) && words(value.replace(/[^A-Za-z]+/g, '_')).every((word) => COMMON.has(word) || own.includes(word)))
}

const SAYS = /key|pass|pwd|secret|token|mnemonic|private|seed|phrase|cookie|login|curl/i
const NAME_BEFORE = /([A-Za-z_$][\w$-]{0,80})["'`\\]*\]?[^\w$]*$/
const bare = (value: string) => value.replace(/^[\s"'`\\([{<]+|[\s"'`\\)\]}>,.;:=]+$/g, '')
const nameBefore = (text: string, at: number) => { const name = NAME_BEFORE.exec(text.slice(Math.max(0, at - 120), at))?.[1] ?? ''; return strengthOf(name) && !random(name) ? name : '' }
function said(text: string, at: number, say: (place: Place) => void) {
  if (text.length < 8 || !SAYS.test(text)) return
  for (const [start, end] of spansIn(text)) {
    const name = nameBefore(text, start), value = text.slice(start, end).replace(/\\{1,7}[nrt]/g, ' '), whole = bare(value)
    if (value.trim().split(/\s+/, 6).some((piece) => random(bare(piece))) || (name && looksSecret(whole, { name, strength: strengthOf(name), far: false }) && !/[\s()[\]{}<>$\\|]/.test(whole))) say({ at: at + start, name })
  }
}

const SCRIPT = /<script\b([^>]{0,4000})>/gi
const NO_CODE = /\btype\s*=\s*["']?[^"'\s>]*(?:html|template|handlebars|mustache|markdown|plain)/i
const MOST = 5
const TAG = /<[A-Za-z][^<>]{0,4000}>/g, FIELD = /(?<=\s)([\w:-]{1,80})=(["'])([\w .:-]{0,200})\2/g
const plainFields = (html: string) => html.replace(TAG, (tag) => tag.replace(FIELD, (field, name: string, _mark, value: string) => {
  const strength = nameStrength(name.replace(/[:-]/g, '_'))
  return strength && !looksSecret(value, { name: name.replace(/[:-]/g, '_'), strength, far: false }) ? ' '.repeat(field.length) : field
}))
function differences(text: string, rule: (text: string) => string, say: (place: Place) => void) {
  for (let from = 0, n = 0; n < MOST; n++) {
    const rest = text.slice(from), masked = rule(rest)
    if (masked === rest) return
    let at = 0
    while (rest[at] === masked[at]) at++
    say({ at: from + at, name: nameBefore(rest, at) })
    const line = rest.indexOf('\n', at)
    if (line < 0) return
    from += line
  }
}
export function textSecrets(text: string): Place[] {
  const found: Place[] = []
  differences(text, (part) => maskSecrets(part), (place) => found.push(place))
  return found
}
export function pageSecrets(html: string): Place[] {
  const found = new Map<number, Place>(), say = (place: Place) => { if (found.size < 100) found.set(place.at, place) }
  let outside = '', from = 0
  SCRIPT.lastIndex = 0
  for (let m = SCRIPT.exec(html); m; m = SCRIPT.exec(html)) {
    if (NO_CODE.test(m[1]!)) continue
    const start = SCRIPT.lastIndex, close = html.slice(start).search(/<\/script/i), end = close < 0 ? html.length : start + close
    const code = html.slice(start, end)
    scriptSecrets(code, ({ at, name }) => say({ at: start + at, name }))
    outside += html.slice(from, start) + code.replace(/[^\n]+/g, (line) => ' '.repeat(line.length))
    from = SCRIPT.lastIndex = end
  }
  outside += html.slice(from)
  differences(html, (text) => aroundReferences(text, (marked) => maskShapes(marked)), say)
  differences(plainFields(outside), (text) => maskSecrets(text, true), say)
  return [...found.values()].sort((a, b) => a.at - b.at)
}
