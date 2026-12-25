export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'accent'
export type Stat = { value: string; label: string; note?: string }
export type Callout = { tone: Tone; title: string; text: string }
export type Picture = { src: string; caption?: string; width?: number }
export type Choice = { label: string; primary: boolean }
export type Item = {
  id: string
  title: string
  badge?: string
  tone?: Tone
  text: string[]
  bullets: string[]
  choices: Choice[]
  multi: string[]
  free: boolean
  free_hint?: string
  pairs: Picture[][]
  pictures: Picture[]
}
export type Section = { title: string; hint?: string; submit_here: boolean; items: Item[] }
export type TimelineEntry = { when: string; what: string }
export type Briefing = { id: string; title: string; subtitle?: string; send?: string; stats: Stat[]; callouts: Callout[]; sections: Section[]; timeline: TimelineEntry[] }

export type Pick = { skip: true } | { choice?: string; ticked?: string[]; text?: string }
export type Picks = Record<string, Pick>
export type Answer = { id: string; title: string; state: 'answered' | 'skipped' | 'open'; answer: string | null }
export type Sent = { v: number; at: string; picks: Picks; user?: string }

export const NEWEST_ONLY = 'Answers go from the newest version'
export const DEFAULT_ID = 'briefing'

export const BRIEFING_CAPS = {
  sections: 12, items: 100, stats: 8, callouts: 4, timeline: 20, paragraphs: 12, paragraph: 2000, bullets: 20, bullet: 600,
  title: 200, subtitle: 600, hint: 120, badge: 40, label: 120, choices: 12, multi: 24, freeHint: 120, pictures: 8, pairs: 4,
  caption: 200, value: 40, statLabel: 120, note: 120, calloutTitle: 120, callout: 2000, when: 40, what: 300, send: 40,
  answer: 4000, picture: 8 * 1024 * 1024,
} as const

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
const PICTURE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/
const TONES: readonly Tone[] = ['ok', 'warn', 'bad', 'info', 'accent']

class Invalid extends Error {}
const fail = (why: string): never => {
  throw new Invalid(why)
}
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

function only(v: Obj, name: string, allowed: readonly string[]) {
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${name} has an unknown field "${key.slice(0, 24)}"`)
}
function text(v: unknown, max: number, name: string, lines = false): string {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v)
  if (typeof v !== 'string') return fail(`${name} must be text`)
  const s = v.replace(/\r\n?/g, '\n').trim()
  if (!s) return fail(`${name} is empty`)
  if (s.length > max) return fail(`${name} is longer than ${max} characters`)
  if (CONTROL.test(s) || (!lines && s.includes('\n'))) return fail(`${name} must be ${lines ? 'text' : 'one line'} without control characters`)
  return s
}
const opt = (v: unknown, max: number, name: string, lines = false) => (v === undefined ? undefined : text(v, max, name, lines))
function list(v: unknown, max: number, name: string, min = 0): unknown[] {
  if (v === undefined && min === 0) return []
  if (!Array.isArray(v)) return fail(`${name} must be a list`)
  if (v.length < min || v.length > max) return fail(`${name} must have ${min} to ${max} entries`)
  return v
}
const tone = (v: unknown, name: string, fallback?: Tone) => (v === undefined ? fallback : (TONES as readonly unknown[]).includes(v) ? (v as Tone) : fail(`${name} must be one of ${TONES.join(', ')}`))
function clean<T extends Obj>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return o
}

function picture(v: unknown, name: string): Picture {
  if (!isObj(v)) return fail(`${name} must be an object`)
  only(v, name, ['src', 'path', 'caption', 'width'])
  if (v.src === undefined && typeof v.path === 'string') fail(`${name} names a file ("path"): inline it as "src", a data: URL (briefing.py and Kimaki do this when they publish)`)
  if (typeof v.src !== 'string' || v.src.length > BRIEFING_CAPS.picture || !PICTURE.test(v.src)) fail(`${name} src must be a PNG, JPEG, GIF or WebP data: URL of at most 8 MiB`)
  if (v.width !== undefined && (typeof v.width !== 'number' || !Number.isInteger(v.width) || v.width < 40 || v.width > 4000)) fail(`${name} width must be a whole number from 40 to 4000`)
  return clean({ src: v.src as string, caption: opt(v.caption, BRIEFING_CAPS.caption, `${name} caption`), width: v.width as number | undefined })
}

function checkItem(v: unknown, where: string): Item {
  if (!isObj(v)) return fail(`${where} must be an object`)
  only(v, where, ['id', 'title', 'badge', 'tone', 'text', 'bullets', 'choices', 'multi', 'free', 'free_hint', 'pairs', 'pictures'])
  if (typeof v.id !== 'string' || !ID.test(v.id)) fail(`${where} id must be 1 to 32 letters, digits, - or _, starting with a letter or a digit`)
  const labels = new Set<string>()
  const unique = (label: string, what: string) => {
    if (labels.has(label)) fail(`${where} has "${label.slice(0, 40)}" twice in its ${what}`)
    labels.add(label)
    return label
  }
  const choices = list(v.choices, BRIEFING_CAPS.choices, `${where} choices`).map((c, i): Choice => {
    if (!isObj(c)) return fail(`${where} choice ${i + 1} must be an object`)
    only(c, `${where} choice ${i + 1}`, ['label', 'primary'])
    if (c.primary !== undefined && typeof c.primary !== 'boolean') fail(`${where} choice ${i + 1} primary must be true or false`)
    return { label: unique(text(c.label, BRIEFING_CAPS.label, `${where} choice ${i + 1} label`), 'choices'), primary: c.primary === true }
  })
  labels.clear()
  const multi = list(v.multi, BRIEFING_CAPS.multi, `${where} multi`).map((m, i) => unique(text(m, BRIEFING_CAPS.label, `${where} multi ${i + 1}`), 'boxes'))
  if (v.free !== undefined && typeof v.free !== 'boolean') fail(`${where} free must be true or false`)
  return clean({
    id: v.id as string,
    title: text(v.title, BRIEFING_CAPS.title, `${where} title`),
    badge: opt(v.badge, BRIEFING_CAPS.badge, `${where} badge`),
    tone: tone(v.tone, `${where} tone`),
    text: list(v.text, BRIEFING_CAPS.paragraphs, `${where} text`).map((p, i) => text(p, BRIEFING_CAPS.paragraph, `${where} text ${i + 1}`, true)),
    bullets: list(v.bullets, BRIEFING_CAPS.bullets, `${where} bullets`).map((b, i) => text(b, BRIEFING_CAPS.bullet, `${where} bullet ${i + 1}`)),
    choices,
    multi,
    free: v.free === true,
    free_hint: opt(v.free_hint, BRIEFING_CAPS.freeHint, `${where} free_hint`),
    pairs: list(v.pairs, BRIEFING_CAPS.pairs, `${where} pairs`).map((pair, i) => list(pair, 2, `${where} pair ${i + 1}`, 2).map((p, j) => picture(p, `${where} pair ${i + 1} picture ${j + 1}`))),
    pictures: list(v.pictures, BRIEFING_CAPS.pictures, `${where} pictures`).map((p, i) => picture(p, `${where} picture ${i + 1}`)),
  })
}

export const asks = (item: Item) => item.choices.length > 0 || item.multi.length > 0 || item.free

export function checkBriefing(value: unknown): { briefing: Briefing } | { invalid: string } {
  try {
    if (!isObj(value)) return fail('a Briefing is a JSON object')
    only(value, 'the Briefing', ['id', 'title', 'subtitle', 'send', 'stats', 'callouts', 'sections', 'timeline'])
    if (value.id !== undefined && (typeof value.id !== 'string' || !ID.test(value.id))) fail('id must be 1 to 32 letters, digits, - or _, starting with a letter or a digit')
    const ids = new Set<string>()
    let count = 0
    const sections = list(value.sections, BRIEFING_CAPS.sections, 'sections', 1).map((s, i): Section => {
      const where = `section ${i + 1}`
      if (!isObj(s)) return fail(`${where} must be an object`)
      only(s, where, ['title', 'hint', 'submit_here', 'items'])
      if (s.submit_here !== undefined && typeof s.submit_here !== 'boolean') fail(`${where} submit_here must be true or false`)
      const items = list(s.items, BRIEFING_CAPS.items, `${where} items`, 1).map((x, j) => {
        const item = checkItem(x, `${where} item ${j + 1}`)
        if (ids.has(item.id)) fail(`two items have id "${item.id}"`)
        ids.add(item.id)
        return item
      })
      count += items.length
      return clean({ title: text(s.title, BRIEFING_CAPS.title, `${where} title`), hint: opt(s.hint, BRIEFING_CAPS.hint, `${where} hint`), submit_here: s.submit_here === true, items })
    })
    if (count > BRIEFING_CAPS.items) fail(`a Briefing holds at most ${BRIEFING_CAPS.items} items`)
    if (sections.filter((s) => s.submit_here).length > 1) fail('only one section can hold the answers bar (submit_here)')
    return {
      briefing: clean({
        id: (value.id as string | undefined) ?? DEFAULT_ID,
        title: text(value.title, BRIEFING_CAPS.title, 'title'),
        subtitle: opt(value.subtitle, BRIEFING_CAPS.subtitle, 'subtitle'),
        send: opt(value.send, BRIEFING_CAPS.send, 'send'),
        stats: list(value.stats, BRIEFING_CAPS.stats, 'stats').map((x, i) => {
          if (!isObj(x)) return fail(`stat ${i + 1} must be an object`)
          only(x, `stat ${i + 1}`, ['value', 'label', 'note'])
          return clean({ value: text(x.value, BRIEFING_CAPS.value, `stat ${i + 1} value`), label: text(x.label, BRIEFING_CAPS.statLabel, `stat ${i + 1} label`), note: opt(x.note, BRIEFING_CAPS.note, `stat ${i + 1} note`) })
        }),
        callouts: list(value.callouts, BRIEFING_CAPS.callouts, 'callouts').map((x, i): Callout => {
          if (!isObj(x)) return fail(`callout ${i + 1} must be an object`)
          only(x, `callout ${i + 1}`, ['tone', 'title', 'text'])
          return { tone: tone(x.tone, `callout ${i + 1} tone`, 'warn')!, title: text(x.title, BRIEFING_CAPS.calloutTitle, `callout ${i + 1} title`), text: text(x.text, BRIEFING_CAPS.callout, `callout ${i + 1} text`, true) }
        }),
        sections,
        timeline: list(value.timeline, BRIEFING_CAPS.timeline, 'timeline').map((x, i) => {
          if (!isObj(x)) return fail(`timeline ${i + 1} must be an object`)
          only(x, `timeline ${i + 1}`, ['when', 'what'])
          return { when: text(x.when, BRIEFING_CAPS.when, `timeline ${i + 1} when`), what: text(x.what, BRIEFING_CAPS.what, `timeline ${i + 1} what`) }
        }),
      }),
    }
  } catch (error) {
    if (error instanceof Invalid) return { invalid: `The Briefing did not validate: ${error.message}` }
    throw error
  }
}

export const askItems = (b: Briefing) => b.sections.flatMap((s) => s.items.filter(asks))
export const barSection = (b: Briefing) => {
  const marked = b.sections.findIndex((s) => s.submit_here)
  return marked >= 0 ? marked : b.sections.findIndex((s) => s.items.some(asks))
}

const isSkip = (p: Pick): p is { skip: true } => 'skip' in p
export const answered = (p: Pick | undefined) => Boolean(p && (isSkip(p) || p.choice || p.ticked?.length || p.text))

function fit(item: Item, raw: unknown, strict: boolean): Pick | undefined {
  const no = (why: string) => (strict ? fail(`${item.id}: ${why}`) : undefined)
  if (!isObj(raw)) return no('an answer is an object')
  if (raw.skip !== undefined) {
    if (raw.skip !== true || Object.keys(raw).length !== 1) return no('a skipped item has only "skip": true')
    return { skip: true }
  }
  for (const key of Object.keys(raw)) if (key !== 'choice' && key !== 'ticked' && key !== 'text') return no(`unknown field "${key.slice(0, 24)}"`)
  const out: { choice?: string; ticked?: string[]; text?: string } = {}
  if (raw.choice !== undefined) {
    if (typeof raw.choice === 'string' && item.choices.some((c) => c.label === raw.choice)) out.choice = raw.choice
    else if (strict) return no(`no choice "${String(raw.choice).slice(0, 40)}"`)
  }
  if (raw.ticked !== undefined) {
    if (!Array.isArray(raw.ticked)) return no('ticked must be a list')
    for (const t of raw.ticked) if (strict && (typeof t !== 'string' || !item.multi.includes(t))) return no(`no box "${String(t).slice(0, 40)}"`)
    const ticked = item.multi.filter((m) => (raw.ticked as unknown[]).includes(m))
    if (ticked.length) out.ticked = ticked
  }
  if (raw.text !== undefined) {
    if (!item.free) return no('this item takes no words')
    if (typeof raw.text !== 'string') return no('text must be text')
    const t = raw.text.replace(/\r\n?/g, '\n').trim()
    if (t.length > BRIEFING_CAPS.answer) return no(`text is longer than ${BRIEFING_CAPS.answer} characters`)
    if (CONTROL.test(t)) return no('text has control characters')
    if (t) out.text = t
  }
  return out
}

export function checkPicks(b: Briefing, value: unknown): { picks: Picks } | { invalid: string } {
  try {
    if (!isObj(value)) return fail('answers are an object of item id to answer')
    const items = askItems(b)
    const out: Picks = {}
    for (const [key, raw] of Object.entries(value)) {
      const item = items.find((i) => i.id === key) ?? fail(`there is no item "${key.slice(0, 32)}" that asks`)
      const p = fit(item, raw, true)!
      if (answered(p)) out[key] = p
    }
    if (!Object.keys(out).length) fail('nothing is answered or skipped yet')
    return { picks: out }
  } catch (error) {
    if (error instanceof Invalid) return { invalid: `The answers did not validate: ${error.message}` }
    throw error
  }
}

export function carryPicks(b: Briefing, value: unknown): Picks {
  const out: Picks = {}
  if (!isObj(value)) return out
  for (const item of askItems(b)) {
    const p = value[item.id] === undefined ? undefined : fit(item, value[item.id], false)
    if (p && answered(p)) out[item.id] = p
  }
  return out
}

export function answerOf(p: Pick | undefined): string | null {
  if (!p || isSkip(p)) return null
  const parts = [p.choice, p.ticked?.length ? p.ticked.join(', ') : undefined, p.text].filter((x): x is string => Boolean(x))
  return parts.length ? parts.join(' | ') : null
}

export function answersOf(b: Briefing, picks: Picks): Answer[] {
  return askItems(b).map((item) => {
    const p = picks[item.id]
    const state = !answered(p) ? 'open' : isSkip(p!) ? 'skipped' : 'answered'
    return { id: item.id, title: item.title, state, answer: state === 'answered' ? answerOf(p) : null }
  })
}

export function tally(b: Briefing, picks: Picks) {
  const all = answersOf(b, picks)
  const n = (state: Answer['state']) => all.filter((a) => a.state === state).length
  return { answered: n('answered'), skipped: n('skipped'), open: n('open') }
}

export function answersText(b: Briefing, picks: Picks, previous?: Picks): string {
  const { answered: a, skipped, open } = tally(b, picks)
  const counts = [`${a} answered`, skipped && `${skipped} skipped`, open && `${open} left open`].filter(Boolean).join(', ')
  const lines = [`Answers to ${b.title} (${counts})`]
  const left: string[] = []
  for (const item of answersOf(b, picks)) {
    if (item.state === 'open') {
      left.push(item.title)
      continue
    }
    const words = item.state === 'skipped' ? 'skipped' : item.answer!
    const before = previous?.[item.id]
    const was = before && JSON.stringify(before) !== JSON.stringify(picks[item.id]) ? (answerOf(before) ?? (answered(before) ? 'skipped' : null)) : null
    lines.push(`${item.title}: ${words}${was ? ` (changed from: ${was})` : ''}`)
  }
  if (left.length) lines.push(`Left open: ${left.join('; ')}`)
  return lines.join('\n')
}

export function answersPrompt(sent: { item: string; text: string; answers: Answer[] }): string {
  return `${sent.text}\n\nWorkspace ${sent.item}: answers ${JSON.stringify({ answers: sent.answers })}`
}

const MARK = /<(\/?)(b|i|code)>/g
const ENTITY: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
export function marks(s: string): Array<{ text: string; b?: true; i?: true; code?: true }> {
  const out: Array<{ text: string; b?: true; i?: true; code?: true }> = []
  const on = { b: 0, i: 0, code: 0 }
  let at = 0
  const push = (t: string) => {
    if (!t) return
    const run: { text: string; b?: true; i?: true; code?: true } = { text: t.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITY[e]!) }
    if (on.b) run.b = true
    if (on.i) run.i = true
    if (on.code) run.code = true
    out.push(run)
  }
  for (const m of s.matchAll(MARK)) {
    push(s.slice(at, m.index))
    const tag = m[2] as 'b' | 'i' | 'code'
    on[tag] = Math.max(0, on[tag] + (m[1] ? -1 : 1))
    at = m.index! + m[0].length
  }
  push(s.slice(at))
  return out
}
const plain = (s: string) => marks(s).map((r) => r.text).join('')

export function briefingPlain(b: Briefing): string {
  const out: string[] = [`**${b.title}**`]
  if (b.subtitle) out.push(b.subtitle)
  if (b.stats.length) out.push(b.stats.map((s) => `${s.value} ${s.label}${s.note ? ` (${s.note})` : ''}`).join(' · '))
  for (const c of b.callouts) out.push(`**${c.title}:** ${plain(c.text)}`)
  for (const s of b.sections) {
    out.push(`__${s.title}__${s.hint ? ` (${s.hint})` : ''}`)
    for (const item of s.items) {
      const body = [`**${item.title}**${item.badge ? ` (${item.badge})` : ''}`]
      for (const p of item.text) body.push(plain(p))
      for (const bullet of item.bullets) body.push(`- ${plain(bullet)}`)
      if (item.choices.length) body.push(`Pick one: ${item.choices.map((c) => c.label).join(' / ')}`)
      if (item.multi.length) body.push(`Tick any: ${item.multi.join(' / ')}`)
      if (item.free) body.push(`Write: ${item.free_hint ?? 'anything to add'}`)
      const pictures = item.pictures.length + item.pairs.length * 2
      if (pictures) body.push(`${pictures} ${pictures === 1 ? 'picture' : 'pictures'} in the Workspace`)
      out.push(body.join('\n'))
    }
  }
  if (b.timeline.length) out.push(`__What happens next__\n${b.timeline.map((t) => `${t.when}: ${t.what}`).join('\n')}`)
  return out.join('\n\n')
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function briefingPage(b: Briefing, title: string): string {
  const json = JSON.stringify(b).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/kit/v3/kit.css">
<script type="module" src="/kit/v3/kit.js"></script>
</head>
<body class="vk">
<main class="vk-page vk-stack">
<script type="application/json" data-vk-briefing>${json}</script>
</main>
</body>
</html>
`
}
