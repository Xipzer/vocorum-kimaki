export const BOARD_BYTES = 1024 * 1024
export const BOARD_TOTAL_BYTES = 16 * 1024 * 1024
export const BOARD_VERSIONS = 20
export const BOARD_BLOCKS = 200
export const BLOCK_BYTES = 256 * 1024
const overBlock = (body: string) => body.length > BLOCK_BYTES || (body.length * 3 > BLOCK_BYTES && new TextEncoder().encode(body).length > BLOCK_BYTES)

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted'
export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type StatusItem = { label: string; value: string; tone?: Tone }
export type ProgressItem = { label: string; value: number; max: number; detail?: string }
export type FileItem = { path: string; change: 'A' | 'M' | 'D' | 'R'; from?: string; add?: number; del?: number }
export type StepItem = { label: string; tool?: string; outcome: StepState; started?: string; ended?: string; active?: true }
export type Failure = { name: string; message?: string }
export type Option = { id: string; label: string; send: string; style: 'primary' | 'secondary' | 'danger' }
export type Series = { name: string; values: number[] }
export type Cell = string | number | null
export type AskState = 'open' | 'doing' | 'done' | 'waiting-you' | 'waiting-agent' | 'not-doing'
export type Ask = { id: string; text: string; state: AskState; note?: string }
export type RequestItem = { id: string; at: string; words: string; message?: string; asks: Ask[] }

type Common = { id?: string; redacted?: true }
export type Block = Common & (
  | { kind: 'step'; label: string; state: StepState; tool?: string; started?: string; ended?: string; detail?: string }
  | { kind: 'steps'; items: StepItem[] }
  | { kind: 'status'; items: StatusItem[] }
  | { kind: 'progress'; items: ProgressItem[] }
  | { kind: 'files'; items: FileItem[] }
  | { kind: 'diff'; path: string; patch?: string; add?: number; del?: number; summary?: string; file?: string }
  | { kind: 'tests'; passed: number; failed: number; skipped: number; ms?: number; command?: string; failures: Failure[]; file?: string }
  | { kind: 'table'; columns: string[]; rows: Cell[][] }
  | { kind: 'chart'; type: 'bar' | 'line'; labels: string[]; series: Series[]; unit?: string }
  | { kind: 'image'; file: string; alt: string; caption?: string }
  | { kind: 'preview'; title: string; url?: string; shots: string[]; note?: string }
  | { kind: 'log'; title?: string; lines: string[]; total?: number; file?: string }
  | { kind: 'actions'; prompt?: string; options: Option[] }
  | { kind: 'requests'; items: RequestItem[] }
)
export type Kind = Block['kind']

export const BLOCK_KINDS: readonly Kind[] = ['step', 'steps', 'status', 'progress', 'files', 'diff', 'tests', 'table', 'chart', 'image', 'preview', 'log', 'actions', 'requests']
export const WIDE: ReadonlySet<Kind> = new Set<Kind>(['step', 'steps', 'diff', 'table', 'chart', 'log', 'preview', 'actions', 'requests'])

export const CAPS = {
  label: 120, detail: 200, tool: 40, statusItems: 12, statusLabel: 40, statusValue: 120, progressItems: 6,
  files: 60, path: 240, steps: 40, patch: 12_000, patchLines: 400, patchLine: 400, failures: 20, failure: 400,
  columns: 8, rows: 100, cell: 160, series: 3, points: 60, chartLabel: 20, shots: 3, url: 400, logLines: 200,
  logLine: 300, options: 4, optionId: 32, optionLabel: 48, send: 500, fileName: 160,
  requests: 40, asks: 12, words: 200, ask: 160, note: 160,
} as const

class Invalid extends Error {}
const fail = (why: string): never => { throw new Invalid(why) }
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const CONTROL = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/

function fields(v: Obj, kind: string, allowed: readonly string[]) {
  for (const key of Object.keys(v)) if (!allowed.includes(key) && key !== 'id' && key !== 'redacted') fail(`${kind} has an unknown field "${key.slice(0, 24)}"`)
}
function text(v: unknown, max: number, name: string): string {
  if (typeof v !== 'string') return fail(`${name} must be text`)
  const s = v.trim()
  if (!s) return fail(`${name} is empty`)
  if (s.length > max) return fail(`${name} is longer than ${max} characters`)
  if (CONTROL.test(s)) return fail(`${name} has control characters`)
  return s
}
const opt = (v: unknown, max: number, name: string) => (v === undefined ? undefined : text(v, max, name))
function num(v: unknown, name: string, min = 0, max = 1e12, integer = false): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) return fail(`${name} must be a number from ${min} to ${max}`)
  return v
}
const count = (v: unknown, name: string, max = 1e9) => num(v, name, 0, max, true)
const optCount = (v: unknown, name: string, max = 1e9) => (v === undefined ? undefined : count(v, name, max))
function list(v: unknown, max: number, name: string, min = 1): unknown[] {
  if (!Array.isArray(v)) return fail(`${name} must be a list`)
  if (v.length < min || v.length > max) return fail(`${name} must have ${min} to ${max} entries`)
  return v
}
function pick<T extends string>(v: unknown, allowed: readonly T[], name: string, fallback?: T): T {
  if (v === undefined && fallback !== undefined) return fallback
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) return fail(`${name} must be one of ${allowed.join(', ')}`)
  return v as T
}
function item(v: unknown, name: string, allowed: readonly string[]): Obj {
  if (!isObj(v)) return fail(`${name} entries must be objects`)
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${name} entry has an unknown field "${key.slice(0, 24)}"`)
  return v
}
const TONES = ['ok', 'warn', 'bad', 'info', 'muted'] as const
const STATES = ['pending', 'running', 'done', 'failed', 'skipped'] as const
export const ASK_STATES = ['open', 'doing', 'done', 'waiting-you', 'waiting-agent', 'not-doing'] as const
const tone = (v: unknown) => (v === undefined ? undefined : pick(v, TONES, 'tone'))
function fileName(v: unknown, name = 'file') {
  const s = text(v, CAPS.fileName, name)
  if (/[\\/:]|^\.\.?$/.test(s)) fail(`${name} must be the name of a file in this thread`)
  return s
}
const optFile = (v: unknown) => (v === undefined ? undefined : fileName(v))
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/
function time(v: unknown, name: string) {
  if (v === undefined) return undefined
  if (typeof v !== 'string' || !ISO.test(v) || !Number.isFinite(Date.parse(v))) return fail(`${name} must be an ISO time`)
  return v
}
function multiline(v: unknown, max: number, name: string) {
  if (typeof v !== 'string') return fail(`${name} must be text`)
  const s = v.replace(/\r\n?/g, '\n').replace(/^\n+/, '').trimEnd()
  if (!s) return fail(`${name} is empty`)
  if (s.length > max) return fail(`${name} is longer than ${max} characters`)
  if (MULTILINE_CONTROL.test(s)) return fail(`${name} has control characters`)
  return s
}
const ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,31}'
const ID_ONLY = new RegExp(`^${ID}$`)
export const isBlockId = (v: unknown): v is string => typeof v === 'string' && ID_ONLY.test(v)
function id(v: unknown) {
  if (v === undefined) return undefined
  if (!isBlockId(v)) return fail('id must be 1 to 32 letters, digits, - or _, starting with a letter or a digit')
  return v
}
function clean<T extends Obj>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return o
}

function validate(kind: Kind, v: Obj): Block {
  const common = { id: id(v.id), redacted: v.redacted === undefined ? undefined : v.redacted === true ? true as const : fail('redacted must be true') }
  switch (kind) {
    case 'step':
      fields(v, kind, ['label', 'state', 'tool', 'started', 'ended', 'detail'])
      return { kind, ...common, label: text(v.label, CAPS.label, 'label'), state: pick(v.state, STATES, 'state', 'running'), tool: opt(v.tool, CAPS.tool, 'tool'), started: time(v.started, 'started'), ended: time(v.ended, 'ended'), detail: opt(v.detail, CAPS.detail, 'detail') }
    case 'steps': {
      fields(v, kind, ['items'])
      let active = 0
      const items = list(v.items, CAPS.steps, 'items').map((x) => {
        const o = item(x, 'items', ['label', 'tool', 'outcome', 'started', 'ended', 'active'])
        if (o.active !== undefined && o.active !== true && o.active !== false) fail('active must be true or false')
        if (o.active === true && ++active > 1) fail('only one step can be active')
        return clean({ label: text(o.label, CAPS.label, 'label'), tool: opt(o.tool, CAPS.tool, 'tool'), outcome: pick(o.outcome, STATES, 'outcome', 'pending'), started: time(o.started, 'started'), ended: time(o.ended, 'ended'), active: o.active === true ? true as const : undefined })
      })
      return { kind, ...common, items }
    }
    case 'status':
      fields(v, kind, ['items'])
      return { kind, ...common, items: list(v.items, CAPS.statusItems, 'items').map((x) => { const o = item(x, 'items', ['label', 'value', 'tone']); return clean({ label: text(o.label, CAPS.statusLabel, 'label'), value: text(typeof o.value === 'number' ? String(num(o.value, 'value', -1e12)) : o.value, CAPS.statusValue, 'value'), tone: tone(o.tone) }) }) }
    case 'progress':
      fields(v, kind, ['items'])
      return { kind, ...common, items: list(v.items, CAPS.progressItems, 'items').map((x) => { const o = item(x, 'items', ['label', 'value', 'max', 'detail']); const max = num(o.max, 'max', 1e-9); return clean({ label: text(o.label, 80, 'label'), value: Math.min(num(o.value, 'value'), max), max, detail: opt(o.detail, 80, 'detail') }) }) }
    case 'files':
      fields(v, kind, ['items'])
      return { kind, ...common, items: list(v.items, CAPS.files, 'items').map((x) => { const o = item(x, 'items', ['path', 'change', 'from', 'add', 'del']); return clean({ path: text(o.path, CAPS.path, 'path'), change: pick(o.change, ['A', 'M', 'D', 'R'] as const, 'change', 'M'), from: opt(o.from, CAPS.path, 'from'), add: optCount(o.add, 'add', 1e7), del: optCount(o.del, 'del', 1e7) }) }) }
    case 'diff': {
      fields(v, kind, ['path', 'patch', 'add', 'del', 'summary', 'file'])
      const patch = v.patch === undefined ? undefined : multiline(v.patch, CAPS.patch, 'patch')
      if (patch) {
        const lines = patch.split('\n')
        if (lines.length > CAPS.patchLines) fail(`patch has more than ${CAPS.patchLines} lines`)
        if (lines.some((l) => l.length > CAPS.patchLine)) fail(`a patch line is longer than ${CAPS.patchLine} characters`)
      }
      const out = { kind, ...common, path: text(v.path, CAPS.path, 'path'), patch, add: optCount(v.add, 'add', 1e7), del: optCount(v.del, 'del', 1e7), summary: opt(v.summary, CAPS.detail, 'summary'), file: optFile(v.file) }
      if (patch === undefined && out.add === undefined && out.del === undefined && out.file === undefined) fail('diff needs a patch, a diffstat or a file')
      return out
    }
    case 'tests':
      fields(v, kind, ['passed', 'failed', 'skipped', 'ms', 'command', 'failures', 'file'])
      return {
        kind, ...common, passed: count(v.passed, 'passed', 1e7), failed: count(v.failed, 'failed', 1e7), skipped: v.skipped === undefined ? 0 : count(v.skipped, 'skipped', 1e7), ms: v.ms === undefined ? undefined : num(v.ms, 'ms', 0, 7 * 864e5),
        command: opt(v.command, 160, 'command'), failures: v.failures === undefined ? [] : list(v.failures, CAPS.failures, 'failures', 0).map((x) => { const o = item(x, 'failures', ['name', 'message']); return clean({ name: text(o.name, 200, 'name'), message: opt(o.message, CAPS.failure, 'message') }) }), file: optFile(v.file),
      }
    case 'table': {
      fields(v, kind, ['columns', 'rows'])
      const columns = list(v.columns, CAPS.columns, 'columns').map((c) => text(c, 40, 'column'))
      const rows = list(v.rows, CAPS.rows, 'rows', 0).map((r) => list(r, columns.length, 'row', columns.length).map((c): Cell => (c === null || c === '' ? null : typeof c === 'number' ? num(c, 'cell', -1e12) : text(c, CAPS.cell, 'cell'))))
      return { kind, ...common, columns, rows }
    }
    case 'chart': {
      fields(v, kind, ['type', 'labels', 'series', 'unit'])
      const series = list(v.series, CAPS.series, 'series').map((x) => { const o = item(x, 'series', ['name', 'values']); return { name: text(o.name, 40, 'name'), values: list(o.values, CAPS.points, 'values', 2).map((n) => num(n, 'value', -1e12)) } })
      const n = series[0]!.values.length
      if (series.some((s) => s.values.length !== n)) fail('every series needs the same number of values')
      const labels = v.labels === undefined ? [] : list(v.labels, n, 'labels', 0).map((l) => text(l, CAPS.chartLabel, 'label'))
      if (labels.length && labels.length !== 2 && labels.length !== n) fail('labels must name every point, or the first and last')
      return { kind, ...common, type: pick(v.type, ['bar', 'line'] as const, 'type', 'bar'), labels, series, unit: opt(v.unit, 12, 'unit') }
    }
    case 'image':
      fields(v, kind, ['file', 'alt', 'caption'])
      return { kind, ...common, file: fileName(v.file), alt: text(v.alt, 160, 'alt'), caption: opt(v.caption, 160, 'caption') }
    case 'preview': {
      fields(v, kind, ['title', 'url', 'shots', 'note'])
      const url = opt(v.url, CAPS.url, 'url')
      if (url !== undefined) {
        let parsed: URL | null = null
        try { parsed = new URL(url) } catch {  }
        if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || /\s/.test(url)) fail('url must be an https link')
      }
      return { kind, ...common, title: text(v.title, CAPS.label, 'title'), url, shots: v.shots === undefined ? [] : list(v.shots, CAPS.shots, 'shots', 0).map((s) => fileName(s, 'shot')), note: opt(v.note, CAPS.detail, 'note') }
    }
    case 'log': {
      fields(v, kind, ['title', 'lines', 'total', 'file'])
      const lines = list(v.lines, CAPS.logLines, 'lines').map((l) => {
        if (typeof l !== 'string' || l.length > CAPS.logLine || /[\x00-\x08\x0a-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(l)) fail(`log lines must be single lines of up to ${CAPS.logLine} characters`)
        return (l as string).trimEnd()
      })
      const total = optCount(v.total, 'total')
      if (total !== undefined && total < lines.length) fail('total must count at least the lines shown')
      return { kind, ...common, title: opt(v.title, 80, 'title'), lines, total, file: optFile(v.file) }
    }
    case 'actions': {
      fields(v, kind, ['prompt', 'options'])
      const ids = new Set<string>()
      const options = list(v.options, CAPS.options, 'options').map((x) => {
        const o = item(x, 'options', ['id', 'label', 'send', 'style'])
        const oid = id(o.id) ?? fail('each option needs an id')
        if (ids.has(oid)) fail('option ids must differ')
        ids.add(oid)
        return { id: oid, label: text(o.label, CAPS.optionLabel, 'label'), send: multiline(o.send, CAPS.send, 'send'), style: pick(o.style, ['primary', 'secondary', 'danger'] as const, 'style', 'secondary') }
      })
      return { kind, ...common, prompt: opt(v.prompt, CAPS.detail, 'prompt'), options }
    }
    case 'requests': {
      fields(v, kind, ['items'])
      const ids = new Set<string>()
      const own = (value: unknown, what: string) => {
        const oid = id(value) ?? fail(`each ${what} needs an id`)
        if (ids.has(oid)) fail('item and ask ids must differ')
        ids.add(oid)
        return oid
      }
      const items = list(v.items, CAPS.requests, 'items').map((x) => {
        const o = item(x, 'items', ['id', 'at', 'words', 'message', 'asks'])
        if (o.message !== undefined && (typeof o.message !== 'string' || !/^[1-9]\d{0,19}$/.test(o.message))) fail('message must be the id of a message')
        const asks = list(o.asks, CAPS.asks, 'asks').map((y) => {
          const a = item(y, 'asks', ['id', 'text', 'state', 'note'])
          const state = pick(a.state, ASK_STATES, 'state', 'open')
          const note = opt(a.note, CAPS.note, 'note')
          if (note === undefined && (state === 'waiting-you' || state === 'waiting-agent')) fail(`a ${state} ask needs a note saying what it waits on`)
          return clean({ id: own(a.id, 'ask'), text: text(a.text, CAPS.ask, 'text'), state, note })
        })
        return clean({ id: own(o.id, 'item'), at: time(o.at, 'at') ?? fail('at is required'), words: text(o.words, CAPS.words, 'words'), message: o.message as string | undefined, asks })
      })
      return { kind, ...common, items }
    }
  }
}

export type Parsed = { block: Block } | { invalid: string }

export function readBlock(kind: string, body: string): { value: Record<string, unknown> } | { invalid: string } {
  if (!(BLOCK_KINDS as readonly string[]).includes(kind)) return { invalid: `Unknown block "${kind.slice(0, 24)}"` }
  if (overBlock(body)) return { invalid: `The ${kind} block is larger than ${BLOCK_BYTES / 1024} KiB` }
  let value: unknown
  try { value = JSON.parse(body) } catch { return { invalid: `The ${kind} block is not valid JSON` } }
  return isObj(value) ? { value } : { invalid: `The ${kind} block is not a JSON object` }
}

export function checkBlock(kind: string, value: Record<string, unknown>): Parsed {
  try {
    return { block: clean(validate(kind as Kind, value) as Obj) as Block }
  } catch (error) {
    if (error instanceof Invalid) return { invalid: `The ${kind} block did not validate: ${error.message}` }
    return { invalid: `The ${kind} block did not validate` }
  }
}

export function parseBlock(kind: string, body: string): Parsed {
  const read = readBlock(kind, body)
  return 'value' in read ? checkBlock(kind, read.value) : read
}

const OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
export type Segment = { text: string; fence?: { kind: string; body: string } }

export function fenceOf(source: string): Segment['fence'] | null {
  const lines = source.split('\n'), open = OPEN.exec(lines[0] ?? '')
  if (!open || lines.length < 2) return null
  const info = /^board:([a-z][a-z0-9-]{0,23})[ \t]*$/.exec(open[2]!)
  const close = OPEN.exec(lines[lines.length - 1]!)
  if (!info || !close || close[1]![0] !== open[1]![0] || close[1]!.length < open[1]!.length || close[2]!.trim()) return null
  return { kind: info[1]!, body: lines.slice(1, -1).join('\n') }
}

export function scanBoard(markdown: string, line: (text: string) => void, fence: (source: string, closed: boolean) => void) {
  let open = '', lines: string[] = []
  for (const text of markdown.split('\n')) {
    const marker = OPEN.exec(text)
    if (open) {
      lines.push(text)
      if (marker && marker[1]![0] === open[0] && marker[1]!.length >= open.length && !marker[2]!.trim()) { fence(lines.join('\n'), true); open = ''; lines = [] }
    } else if (marker) { open = marker[1]!; lines = [text] } else line(text)
  }
  if (open) fence(lines.join('\n'), false)
}

export function splitBoard(markdown: string): Segment[] {
  const out: Segment[] = []
  let run: string[] = []
  const flush = () => { if (run.length) out.push({ text: run.join('\n') }); run = [] }
  scanBoard(markdown, (text) => run.push(text), (source, closed) => {
    const fence = closed ? fenceOf(source) : null
    if (fence) { flush(); out.push({ text: source, fence }) } else run.push(source)
  })
  flush()
  return out
}

export function blockText(block: Block) {
  const { kind, ...rest } = block
  return '```board:' + kind + '\n' + JSON.stringify(rest) + '\n```'
}

export function admit(parsed: Parsed, state: { blocks: number; ids: Set<string> }): Parsed {
  if (!('block' in parsed)) return parsed
  if (state.blocks >= BOARD_BLOCKS) return { invalid: `Only ${BOARD_BLOCKS} blocks are drawn per board` }
  const bid = parsed.block.id
  if (bid !== undefined && state.ids.has(bid)) return { invalid: `Another block already uses id "${bid}"` }
  state.blocks++
  if (bid !== undefined) state.ids.add(bid)
  return parsed
}

export const ACTION_FAILED_MS = 5000

export type ChoiceRefusal = 'stale' | 'chosen' | 'waiting' | 'unknown'

export const LIVE_KINDS: ReadonlySet<Kind> = new Set<Kind>(['step', 'steps', 'log', 'progress'])

export type ActionForm = 1 | 2
export const actionCustomId = (block: string, option: string, v?: number) => (v === undefined ? `board:${block}:${option}` : `board:${v}:${block}:${option}`)
export function parseActionId(customId: string): { block: string; option: string; v?: number } | null {
  const m = new RegExp(`^board:(?:([1-9]\\d{0,15}):)?(${ID}):(${ID})$`).exec(customId)
  return m ? { block: m[2]!, option: m[3]!, ...(m[1] !== undefined && { v: Number(m[1]) }) } : null
}

export type Part = Segment & { parsed?: Parsed }
export function readBoard(markdown: string): Part[] {
  const state = { blocks: 0, ids: new Set<string>() }
  return splitBoard(markdown).map((segment) => (segment.fence ? { ...segment, parsed: admit(parseBlock(segment.fence.kind, segment.fence.body), state) } : segment))
}
export const blockOf = (part: Part): Block | null => (part.parsed && 'block' in part.parsed ? part.parsed.block : null)

export function findBlock(markdown: string, id: string): Block | null {
  for (const part of readBoard(markdown)) if (blockOf(part)?.id === id) return blockOf(part)
  return null
}

export function blockFiles(block: Block): string[] {
  if (block.kind === 'image') return [block.file]
  if (block.kind === 'preview') return block.shots
  return (block.kind === 'diff' || block.kind === 'tests' || block.kind === 'log') && block.file !== undefined ? [block.file] : []
}

export function blockMessages(block: Block): string[] {
  return block.kind === 'requests' ? block.items.flatMap((i) => (i.message ? [i.message] : [])) : []
}
