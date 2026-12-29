import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Events, type AnyThreadChannel } from 'discord.js'
import { z } from 'zod'

import type { Bot } from './bot.ts'
import { maskSecrets } from './mask-secrets.ts'
import { ConfigError } from './errors.ts'
import { settleDir } from './fork-state.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'

const logger = createLogger('MAIL')
const refuse = (reason: string) => new ConfigError({ reason })

export const mailDraft = z.object({
  mailbox: z.string().min(1).max(100),
  to: z.array(z.string().min(1).max(320)).max(50).optional(),
  cc: z.array(z.string().min(1).max(320)).max(50).optional(),
  subject: z.string().max(2000).optional(),
  text: z.string().min(1).max(100_000),
  answers: z.string().min(1).max(2000).optional(),
  attachments: z.array(z.string().min(1)).max(50).optional(),
  route: z.string().max(200).optional(),
  why: z.string().max(2000).optional(),
}).strict()
const person = z.object({ address: z.string().min(1), name: z.string().optional(), new: z.boolean().optional() })
const shown = z.object({
  from: z.string(), reply_to: z.string().optional(), to: z.array(person).min(1), cc: z.array(person).default([]), subject: z.string(), text: z.string(), html: z.string(),
  conversation: z.string().optional(), answers: z.object({ from: z.string(), at: z.string(), subject: z.string() }).optional(), quote: z.boolean().optional(),
})

type State = 'waiting' | 'claiming' | 'sending' | 'changing' | 'unsure' | 'over'
type Version = { n: number; hash: string; content: string; people: string[]; conversation?: string }
type Kept = Version & {
  thread: string; item: string; state: State; v: number; at: number
  outcome?: 'sent' | 'bounced' | 'refused' | 'withdrawn'
  next?: Version
  claim?: string
  program?: { pid: number; started: string } | null
  ends?: number
  since?: string
  report?: { state: 'sent' | 'waiting' | 'unsure'; note?: string; claim?: string } | null
  tell?: string | null
  note?: string
  words?: string
  by?: { user?: string; username?: string }
  again?: boolean
}
const decision = z.object({ do: z.enum(['open', 'send', 'change', 'refuse', 'was-sent', 'not-sent']), hash: z.string(), words: z.string().optional() })
export const isMailDecision = (data: unknown) => decision.safeParse(data).success
export type Presser = { user?: string; username?: string }

const home = (dataDir: string) => path.join(dataDir, 'email-drafts')
const pointer = (dataDir: string) => path.join(dataDir, 'email-drafts-at.json')
const folderOf = (dataDir: string, thread: string, item: string) => path.join(home(dataDir), `${thread}.${item}`)
const versionOf = (dataDir: string, k: Pick<Kept, 'thread' | 'item'>, n: number) => path.join(folderOf(dataDir, k.thread, k.item), String(n))

function writeSure(file: string, data: string | Buffer) {
  const temp = `${file}.${process.pid}.tmp`
  const handle = fs.openSync(temp, 'w', 0o600)
  try { fs.writeFileSync(handle, data); fs.fsyncSync(handle) } finally { fs.closeSync(handle) }
  fs.renameSync(temp, file)
  settleDir(path.dirname(file))
}
const readKept = (dataDir: string, thread: string, item: string): Kept | null => {
  const file = path.join(folderOf(dataDir, thread, item), 'state.json')
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Kept) : null
}
const save = (dataDir: string, k: Kept) => writeSure(path.join(folderOf(dataDir, k.thread, k.item), 'state.json'), JSON.stringify({ ...k, at: Date.now() }))
function allKept(dataDir: string): Kept[] {
  let names: string[]
  try { names = fs.readdirSync(home(dataDir)) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  return names.filter((name) => !name.startsWith('.')).flatMap((name) => { const [thread = '', item = ''] = name.split('.'); return readKept(dataDir, thread, item) ?? [] })
}

const startedFile = (dataDir: string, hash: string) => path.join(home(dataDir), '.started', hash)
function startedBefore(dataDir: string, hash: string): 'new' | 'started' | 'sent' {
  const file = startedFile(dataDir, hash), was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : 'unsent'
  return was === 'unsent' ? 'new' : was === 'sent' ? 'sent' : 'started'
}
function markStart(dataDir: string, hash: string, how: 'started' | 'sent' | 'unsent') {
  fs.mkdirSync(path.join(home(dataDir), '.started'), { recursive: true, mode: 0o700 })
  writeSure(startedFile(dataDir, hash), how)
}

function hashOf(folder: string, id: { thread: string; item: string; n: number }): string {
  const sum = crypto.createHash('sha256')
  const add = (bytes: string | Buffer) => { sum.update(`${Buffer.byteLength(bytes)}\n`); sum.update(bytes) }
  add(JSON.stringify([id.thread, id.item, id.n]))
  const draft = fs.readFileSync(path.join(folder, 'draft.json'))
  add(draft)
  add(fs.readFileSync(path.join(folder, 'preview.json')))
  for (const name of (JSON.parse(draft.toString('utf8')) as { attachments?: string[] }).attachments ?? []) { add(name); add(fs.readFileSync(path.join(folder, name))) }
  return sum.digest('hex')
}

const low = (address: string) => address.trim().toLowerCase()
const blocks = (k: Kept) => k.state !== 'over' || !!k.next
export function openDraft(dataDir: string, { to, conversation }: { to: string[]; conversation?: string }): { open: false } | { open: true; to: string; thread: string } {
  const elsewhere = fs.existsSync(pointer(dataDir)) ? z.array(z.string()).parse(JSON.parse(fs.readFileSync(pointer(dataDir), 'utf8'))) : []
  for (const dir of elsewhere) if (!fs.existsSync(home(dir))) throw new Error(`the drafts kept in ${dir} cannot be read`)
  const asked = to.map(low)
  for (const k of [dataDir, ...elsewhere].flatMap(allKept)) {
    if (!blocks(k)) continue
    for (const version of [...(k.state === 'over' ? [] : [k]), ...(k.next ? [k.next] : [])]) {
      const hit = version.people.find((address) => asked.includes(low(address))) ?? (conversation && version.conversation === conversation ? version.people[0] : undefined)
      if (hit) return { open: true, to: hit, thread: k.thread }
    }
  }
  return { open: false }
}

const startOf = (pid: number): string | null => {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19] ?? null
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() || null
  } catch {
    return null
  }
}
const groupAlive = ({ pid, started }: { pid: number; started: string }) => {
  try { process.kill(-pid, 0) } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
  const now = startOf(pid)
  return now === null || !started || now === started
}
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function groupGone(program: { pid: number; started: string }, patienceMs: number) {
  for (const end = performance.now() + patienceMs; groupAlive(program); await pause(100)) if (performance.now() > end) return false
  return true
}
async function endGroup(program: { pid: number; started: string }) {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!groupAlive(program)) return true
    try { process.kill(-program.pid, signal) } catch {  }
    if (await groupGone(program, 5_000)) return true
  }
  return false
}

type Ran = { code: number | null; out: Record<string, unknown> | null; why: string }
function run(command: string[], args: string[], input: unknown, { timeoutMs, onStart }: { timeoutMs: number; onStart?: (program: { pid: number; started: string }) => void }): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, [...command.slice(1), ...args], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const out = { stdout: '', stderr: '' }
    if (!child.pid) return void child.on('error', (error) => resolve({ code: null, out: null, why: error.message }))
    const program = { pid: child.pid, started: startOf(child.pid) ?? '' }
    onStart?.(program)
    let late = false
    const timer = setTimeout(() => { late = true; void endGroup(program) }, timeoutMs)
    for (const name of ['stdout', 'stderr'] as const) child[name].setEncoding('utf8').on('data', (text: string) => { out[name] = (out[name] + text).slice(-4 * 1024 * 1024) })
    const read = Promise.all([child.stdout, child.stderr].map((stream) => new Promise<void>((done) => stream.once('close', done))))
    child.stdin.on('error', () => undefined)
    child.stdin.end(JSON.stringify(input))
    child.on('error', () => undefined)
    child.on('exit', (code) => {
      clearTimeout(timer)
      void (async () => {
        if (!(await groupGone(program, 10_000))) await endGroup(program)
        await Promise.race([read, pause(1_000)])
        let answer: Record<string, unknown> | null = null
        try { const parsed: unknown = JSON.parse(out.stdout.trim()); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) answer = parsed as Record<string, unknown> } catch {  }
        const said = typeof answer?.['why'] === 'string' ? answer['why'] : out.stderr.trim().split('\n').at(-1) ?? ''
        resolve({ code: late ? null : code, out: answer, why: late ? 'the mail program took too long' : said.slice(0, 400) || `the mail program ended with ${code}` })
      })()
    })
  })
}

function mailbox(bot: Pick<Bot, 'dataDir'>, name: string): string[] | ConfigError {
  try {
    const all = z.record(z.string(), z.object({ command: z.array(z.string()).min(1) })).parse(JSON.parse(fs.readFileSync(path.join(bot.dataDir, 'mailboxes.json'), 'utf8')))
    if (all[name]) return all[name].command
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return refuse('mailboxes.json cannot be read, so no draft can be checked or sent.')
  }
  return refuse(`No mailbox "${name}" is set up on this computer (mailboxes.json).`)
}

const REFUSED = 'the person decided not to send this email. Do not send it another way.'
const NOT_SENT_BY_PERSONS_WORD = 'the person says that the email was not sent, and the draft has ended. If it is still wanted, publish it again under a new id.'
const SENT_BY_PERSONS_WORD = 'the person says that the email was sent.'
const PREVIEW_MS = 90_000
const SEND_MS = 180_000
const FILE_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.md': 'text/markdown' }

export type MailReceipt = { id: string; v: number; state?: string; note?: string; words?: string; unchanged?: boolean }
type Attach = (name: string) => Promise<Error | { absolute: string }>

export function createWorkspaceMail({ retryMs = 15_000 }: { retryMs?: number } = {}) {
  const lines = new Map<string, Promise<unknown>>()
  const inLine = <T>(k: { thread: string; item: string }, work: () => Promise<T>): Promise<T> => {
    const key = `${k.thread}.${k.item}`
    const mine = (lines.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    lines.set(key, mine)
    void mine.catch(() => undefined).finally(() => { if (lines.get(key) === mine) lines.delete(key) })
    return mine
  }
  let stopped = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, work: () => void) => {
    if (stopped) return
    const timer = setTimeout(() => { timers.delete(timer); work() }, ms)
    timer.unref()
    timers.add(timer)
  }

  const call = async (bot: Bot, k: { thread: string; item: string }, method: string, rest = '', body?: unknown, timeoutMs = 30_000): Promise<{ status: number; body: Record<string, unknown> } | Error> => {
    const response = await fetch(`${bot.hubGateway}/hub/workspace/${k.thread}/items/${k.item}${rest}`, {
      method, headers: { authorization: `Bot ${bot.token}`, ...(body !== undefined && { 'content-type': 'application/json' }), ...(method === 'PUT' && { 'x-ws-kind': 'email' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    }).catch((error: Error) => error)
    if (response instanceof Error) return response
    const answer: unknown = await response.json().catch(() => null)
    const fields = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {}
    return response.status >= 500 || response.status === 429 ? new Error(`the hub answered ${response.status}`) : { status: response.status, body: fields }
  }
  const words = (answer: { status: number; body: Record<string, unknown> }) => String(answer.body['message'] ?? answer.body['error'] ?? `The hub refused it (${answer.status}).`)

  async function flush(bot: Bot, thread: string, item: string) {
    const k = readKept(bot.dataDir, thread, item)
    if (!k || stopped) return
    if (k.report) {
      const { report } = k
      const answer = await call(bot, k, 'POST', '/email', { v: k.v, hash: k.hash, ...report })
      if (answer instanceof Error) return later(retryMs, () => void inLine(k, () => flush(bot, thread, item)).catch((error) => logger.warn('a report waits', error)))
      if (answer.status >= 400) logger.warn(`the hub did not take "${report.state}" for draft ${item} of thread ${thread}: ${words(answer)}`)
      k.report = null
      save(bot.dataDir, k)
      const there = answer.status === 409 && k.state !== 'over' ? await call(bot, k, 'GET', '/email') : null
      if (there instanceof Error) later(retryMs, () => void inLine(k, () => follow(bot, thread, item)).catch(() => undefined))
      const settled = there && !(there instanceof Error) && there.body['hash'] === k.hash && (['sent', 'refused'] as const).find((state) => state === there.body['state'])
      if (settled) {
        if (settled === 'sent') markStart(bot.dataDir, k.hash, 'sent')
        Object.assign(k, { state: 'over', outcome: settled, note: undefined, tell: settled === 'sent' ? SENT_BY_PERSONS_WORD : REFUSED })
        save(bot.dataDir, k)
      }
    }
    if (k.tell) {
      const said = await send(bot, { threadId: thread, prompt: `Workspace ${item}: ${k.tell}`, ...(k.by?.user && { user: [k.by.user] }) }, { localOnly: true, ...(k.by?.username && { username: k.by.username }) })
      if (said instanceof Error) return later(retryMs * 4, () => void inLine(k, () => flush(bot, thread, item)).catch(() => undefined))
      k.tell = null
      save(bot.dataDir, k)
    }
  }

  async function become(bot: Bot, k: Kept, state: State, { report, tell, ...more }: Partial<Kept>) {
    Object.assign(k, more, { state, program: null, ...(report !== undefined && { report, note: report?.note }), ...(tell !== undefined && { tell }) })
    save(bot.dataDir, k)
    logger.log(`draft ${k.item} of thread ${k.thread}: ${k.outcome ?? state}`)
    await flush(bot, k.thread, k.item)
  }
  const notSent = (bot: Bot, k: Kept, why: string, more: Partial<Kept> = {}) =>
    become(bot, k, 'waiting', { report: { state: 'waiting', note: `Not sent: ${why}`, ...(k.claim && { claim: k.claim }) }, tell: 'the email was not sent; it waits for a new press. The reason is on the draft.', ...more })
  const wasSent = (bot: Bot, k: Kept) => {
    markStart(bot.dataDir, k.hash, 'sent')
    return become(bot, k, 'over', { outcome: 'sent', report: { state: 'sent', ...(k.claim && { claim: k.claim }) }, tell: 'the email was handed to the mailbox and is on its way.' })
  }

  async function lookForNewer(bot: Bot, k: Kept, command: string[], timeoutMs: number): Promise<Error | { note: string; at: string } | null> {
    const asked = await run(command, ['newer', versionOf(bot.dataDir, k, k.n)], k.since ? { since: k.since } : {}, { timeoutMs })
    if (asked.code !== 0 || typeof asked.out?.['newer'] !== 'boolean') return new Error(asked.why)
    if (!asked.out['newer']) return null
    const at = typeof asked.out['at'] === 'string' && Number.isFinite(Date.parse(asked.out['at'])) ? asked.out['at'] : new Date().toISOString()
    return { note: `A newer mail${typeof asked.out['from'] === 'string' ? ` from ${asked.out['from']}` : ''} came on ${at.slice(0, 16).replace('T', ' at ')} UTC. Read it before you send this.`, at }
  }

  async function attempt(bot: Bot, k: Kept, began: number) {
    if (k.report?.note && !k.report.claim) return flush(bot, k.thread, k.item)
    const before = startedBefore(bot.dataDir, k.hash)
    k.claim = crypto.randomUUID()
    if (before === 'new') Object.assign(k, { state: 'claiming', report: null, note: undefined })
    save(bot.dataDir, k)
    let granted: { until: number; ends: number } | null = null
    while (!granted) {
      const asked = performance.now()
      const left = began + 60_000 - asked
      if (left <= 0) return before === 'new' ? notSent(bot, k, 'the hub did not answer within a minute.') : undefined
      const answer = await call(bot, k, 'POST', '/email/claim', { v: k.v, hash: k.hash, claim: k.claim }, Math.min(left, 10_000))
      if (answer instanceof Error) { await pause(500); continue }
      const until = Date.parse(String(answer.body['until'])), within = answer.body['within']
      if (answer.status !== 200 || !Number.isFinite(until) || typeof within !== 'number') return before === 'new' ? become(bot, k, 'waiting', { claim: undefined }) : undefined
      granted = { until, ends: asked + within }
    }
    if (before !== 'new') return before === 'sent' ? wasSent(bot, k) : unsure(bot, k)
    const left = () => Math.min(granted.until - Date.now(), granted.ends - performance.now())
    const folder = versionOf(bot.dataDir, k, k.n)
    let same = false
    try { same = hashOf(folder, k) === k.hash } catch {  }
    if (!same) return notSent(bot, k, 'the kept copy is not the one you saw. The agent has to publish it again.')
    const command = mailbox(bot, (JSON.parse(fs.readFileSync(path.join(folder, 'draft.json'), 'utf8')) as { mailbox: string }).mailbox)
    if (command instanceof Error) return notSent(bot, k, 'its mailbox is not set up on this computer.')
    const newer = left() > 0 ? await lookForNewer(bot, k, command, left()) : null
    if (newer instanceof Error) return notSent(bot, k, `whether a newer mail came could not be checked (${newer.message}).`)
    if (newer) return become(bot, k, 'waiting', { since: newer.at, report: { state: 'waiting', note: newer.note, claim: k.claim }, tell: 'the email was not sent, because a newer mail came. It waits for a new press, or for a new version from you.' })
    if (left() <= 0) return notSent(bot, k, 'the minute after your press was over.')
    if (stopped) return
    k.state = 'sending'
    k.ends = granted.until
    save(bot.dataDir, k)
    markStart(bot.dataDir, k.hash, 'started')
    const time = left()
    if (time <= 0) { markStart(bot.dataDir, k.hash, 'unsent'); return notSent(bot, k, 'the minute after your press was over.') }
    const done = await run(command, ['send-kept', folder], { until: new Date(granted.until).toISOString(), within: Math.floor(time) }, { timeoutMs: SEND_MS, onStart: (program) => { k.program = program; save(bot.dataDir, k) } })
    if (done.code === 0) return wasSent(bot, k)
    if (done.code === 3) { markStart(bot.dataDir, k.hash, 'unsent'); return notSent(bot, k, `${done.why}.`.replace(/\.\.$/, '.')) }
    if (stopped) return
    if (!k.program) { markStart(bot.dataDir, k.hash, 'unsent'); return notSent(bot, k, `the mail program could not be started (${done.why}).`) }
    return askWhetherSent(bot, k, command)
  }

  const unsure = (bot: Bot, k: Kept) =>
    become(bot, k, 'unsure', { report: { state: 'unsure', note: 'It broke off while it was being sent, so it may have gone. Look in Sent, then say which it was.', ...(k.claim && { claim: k.claim }) }, tell: 'sending the email broke off, and it may have gone. The person says which it was. Do not send it again, also not another way.' })

  async function askWhetherSent(bot: Bot, k: Kept, command: string[]) {
    if (k.program && !(await endGroup(k.program))) return unsure(bot, k)
    const asked = await run(command, ['was-sent', versionOf(bot.dataDir, k, k.n)], {}, { timeoutMs: PREVIEW_MS })
    return asked.code === 0 && asked.out?.['sent'] === true ? wasSent(bot, k) : unsure(bot, k)
  }

  async function afterCrash(bot: Bot, k: Kept) {
    if (k.program) await groupGone(k.program, SEND_MS)
    else if (k.ends) await pause(Math.max(0, Math.min(k.ends + SEND_MS - Date.now(), 60_000 + SEND_MS)))
    if (stopped) return
    const command = mailbox(bot, (JSON.parse(fs.readFileSync(path.join(versionOf(bot.dataDir, k, k.n), 'draft.json'), 'utf8')) as { mailbox: string }).mailbox)
    return command instanceof Error ? unsure(bot, k) : askWhetherSent(bot, k, command)
  }

  async function publish(bot: Bot, k: { thread: string; item: string }, next: Version): Promise<Error | MailReceipt> {
    const folder = versionOf(bot.dataDir, k, next.n)
    const draft = JSON.parse(fs.readFileSync(path.join(folder, 'draft.json'), 'utf8')) as z.infer<typeof mailDraft>
    const seen = shown.parse(JSON.parse(fs.readFileSync(path.join(folder, 'preview.json'), 'utf8')))
    const kept = readKept(bot.dataDir, k.thread, k.item) ?? { ...next, thread: k.thread, item: k.item, state: 'over' as const, v: 0, at: Date.now() }
    kept.next = next
    save(bot.dataDir, kept)
    const answer = await call(bot, k, 'PUT', '', {
      hash: next.hash, mailbox: draft.mailbox, from: seen.from, ...(seen.reply_to && { reply_to: seen.reply_to }), to: seen.to, cc: seen.cc, subject: seen.subject, text: seen.text,
      ...(seen.quote && { quote: true }), ...(draft.why && { why: draft.why }), ...(seen.answers && { answers: seen.answers }),
      attachments: (draft.attachments ?? []).map((name) => ({ name: path.basename(name), type: FILE_TYPES[path.extname(name).toLowerCase()], data: fs.readFileSync(path.join(folder, name)).toString('base64') })),
    }, 120_000)
    if (answer instanceof Error) {
      later(retryMs, () => void inLine(k, () => follow(bot, k.thread, k.item)).catch(() => undefined))
      return refuse(`The hub did not answer: ${answer.message}. Until it does, other mail to these people is held. Publish it again in a minute.`)
    }
    if (answer.status !== 200) {
      drop(bot, kept)
      const said = words(answer)
      return refuse(answer.status === 404 || /x-ws-kind/i.test(said) ? 'This Vocorum hub does not take email drafts yet: it needs an update. Ask in the chat instead.' : said)
    }
    adopt(bot, kept, Number(answer.body['v']) || 0)
    logger.log(`draft ${k.item} v${kept.v} waits in thread ${k.thread}`)
    return { id: k.item, v: kept.v, state: 'waiting' }
  }
  function adopt(bot: Bot, k: Kept, v: number) {
    const { next } = k
    Object.assign(k, next, { conversation: next!.conversation, state: 'waiting', v, next: undefined, outcome: undefined, claim: undefined, program: null, report: null, note: undefined, words: undefined, tell: null, again: undefined, since: k.again ? k.since : undefined })
    save(bot.dataDir, k)
  }
  function drop(bot: Bot, k: Kept) {
    const n = k.next!.n
    k.next = undefined
    if (k.v === 0) fs.rmSync(folderOf(bot.dataDir, k.thread, k.item), { recursive: true, force: true })
    else { save(bot.dataDir, k); fs.rmSync(versionOf(bot.dataDir, k, n), { recursive: true, force: true }) }
  }

  async function put(bot: Bot, input: { thread: string; item: string; file: string; attach: Attach }): Promise<Error | MailReceipt> {
    const { thread, item } = input
    const raw = await fs.promises.readFile(input.file, 'utf8').catch(() => null)
    let given: unknown
    try { given = JSON.parse(raw ?? '') } catch { return refuse('An email draft is a .json file with mailbox, to, subject and text.') }
    const read = mailDraft.safeParse(given)
    if (!read.success) return refuse(`This is not an email draft: ${read.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'the file'}: ${issue.message}`).join('; ')}`)
    if (maskSecrets(raw!) !== raw) return refuse('The draft holds what looks like a secret (a key, token or password). Remove it and publish again.')
    const command = mailbox(bot, read.data.mailbox)
    if (command instanceof Error) return command
    const before = readKept(bot.dataDir, thread, item)
    if (before && ['claiming', 'sending', 'unsure'].includes(before.state)) return refuse(before.state === 'unsure' ? 'This draft may have gone already. The person has to say which it was first.' : 'This draft is on its way.')
    fs.mkdirSync(folderOf(bot.dataDir, thread, item), { recursive: true, mode: 0o700 })
    const work = fs.mkdtempSync(path.join(folderOf(bot.dataDir, thread, item), 'new-'))
    try {
      const names: string[] = []
      for (const [i, name] of (read.data.attachments ?? []).entries()) {
        const file = await input.attach(name)
        if (file instanceof Error) return file
        const base = path.basename(file.absolute)
        if (!FILE_TYPES[path.extname(base).toLowerCase()]) return refuse('An attachment is a picture, a PDF or plain text.')
        fs.mkdirSync(path.join(work, 'attachments', String(i)), { recursive: true, mode: 0o700 })
        names.push(path.posix.join('attachments', String(i), base))
        fs.copyFileSync(file.absolute, path.join(work, names.at(-1)!))
      }
      const draft = JSON.stringify({ ...read.data, ...(names.length && { attachments: names }), thread, item }, null, 1)
      const content = crypto.createHash('sha256').update(draft)
      for (const name of names) content.update(crypto.createHash('sha256').update(fs.readFileSync(path.join(work, name))).digest())
      const digest = content.digest('hex')
      if (before && before.state === 'waiting' && !before.next && before.content === digest) return { id: item, v: before.v, state: 'waiting', unchanged: true }
      const asked = await run(command, ['preview'], { ...JSON.parse(draft), attachments: names.map((name) => path.join(work, name)) }, { timeoutMs: PREVIEW_MS })
      if (asked.code !== 0) return refuse(`The mailbox did not take this draft: ${asked.why}`)
      const seen = shown.safeParse(asked.out)
      if (!seen.success) return refuse('The mailbox gave no preview that can be read. Nothing was published.')
      writeSure(path.join(work, 'draft.json'), draft)
      writeSure(path.join(work, 'preview.json'), JSON.stringify(asked.out))
      return await inLine({ thread, item }, async () => {
        const now = readKept(bot.dataDir, thread, item)
        if (now?.next) await follow(bot, thread, item)
        const k = readKept(bot.dataDir, thread, item)
        if (k?.next) return refuse('The hub does not answer. Publish it again in a minute.')
        if (k && ['claiming', 'sending', 'unsure'].includes(k.state)) return refuse('This draft is on its way.')
        for (const dir of bot.peerDataDirs) if (fs.existsSync(dir)) writeSure(pointer(dir), JSON.stringify([bot.dataDir]))
        const n = (k?.n ?? 0) + 1, folder = versionOf(bot.dataDir, { thread, item }, n)
        fs.rmSync(folder, { recursive: true, force: true })
        fs.renameSync(work, folder)
        settleDir(path.dirname(folder))
        return publish(bot, { thread, item }, { n, hash: hashOf(folder, { thread, item, n }), content: digest, people: [...seen.data.to, ...seen.data.cc].map((p) => p.address), ...(seen.data.conversation && { conversation: seen.data.conversation }) })
      })
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
      if (!readKept(bot.dataDir, thread, item)) fs.rmSync(folderOf(bot.dataDir, thread, item), { recursive: true, force: true })
    }
  }

  async function publishAgain(bot: Bot, k: Kept) {
    const n = k.n + 1, from = versionOf(bot.dataDir, k, k.n), to = versionOf(bot.dataDir, k, n)
    fs.rmSync(to, { recursive: true, force: true })
    fs.mkdirSync(to, { mode: 0o700 })
    for (const name of ['draft.json', 'preview.json', 'attachments']) if (fs.existsSync(path.join(from, name))) fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true })
    const done = await publish(bot, k, { n, hash: hashOf(to, { ...k, n }), content: k.content, people: k.people, ...(k.conversation && { conversation: k.conversation }) })
    if (done instanceof Error) logger.warn(`draft ${k.item} of thread ${k.thread} was not put before him again: ${done.message}`)
  }

  async function press(bot: Bot, at: { thread: string; item: string; v: number }, data: unknown, by: Presser, acknowledge: () => Promise<boolean>): Promise<boolean> {
    const began = performance.now()
    const asked = decision.safeParse(data)
    if (!asked.success) return false
    return inLine(at, async () => {
      const k = readKept(bot.dataDir, at.thread, at.item)
      if (k?.next) await follow(bot, at.thread, at.item)
      const now = readKept(bot.dataDir, at.thread, at.item)
      if (!now || now.hash !== asked.data.hash || now.v !== at.v) return false
      const from: Record<typeof asked.data.do, State[]> = { open: ['waiting'], send: ['waiting'], change: ['waiting'], refuse: ['waiting', 'changing'], 'was-sent': ['unsure'], 'not-sent': ['unsure'] }
      const went = asked.data.do === 'send' && startedBefore(bot.dataDir, now.hash) !== 'new'
      const again = asked.data.do === 'change' ? now.state === 'changing' && now.words === (asked.data.words ?? '')
        : now.state === 'over' && ((asked.data.do === 'refuse' && now.outcome === 'refused') || (asked.data.do === 'was-sent' && now.outcome === 'sent'))
      if (again) return acknowledge()
      if (!from[asked.data.do].includes(now.state) && !went) return false
      now.by = by
      if (asked.data.do === 'send') {
        if (!(await acknowledge())) return true
        void inLine(at, async () => { const mine = readKept(bot.dataDir, at.thread, at.item); if (mine?.hash === now.hash && (mine.state === 'waiting' || went)) await attempt(bot, { ...mine, by }, began) }).catch((error) => logger.error(`sending draft ${at.item} of thread ${at.thread} broke off`, error))
        return true
      }
      if (asked.data.do === 'open') {
        if (!(await acknowledge())) return true
        void opened(bot, at).catch((error) => logger.warn(`draft ${at.item}`, error))
        return true
      }
      const said = asked.data.do
      Object.assign(now, said === 'change' ? { state: 'changing', words: asked.data.words ?? '', tell: changeAsked(at.item) } : said === 'refuse' ? { state: 'over', outcome: 'refused', tell: REFUSED } : said === 'was-sent' ? { state: 'over', outcome: 'sent', again: undefined, tell: SENT_BY_PERSONS_WORD } : { again: true })
      save(bot.dataDir, now)
      if (said === 'was-sent') markStart(bot.dataDir, now.hash, 'sent')
      await acknowledge()
      later(0, () => void inLine(at, async () => { await flush(bot, at.thread, at.item); const mine = readKept(bot.dataDir, at.thread, at.item); if (mine?.again) await follow(bot, at.thread, at.item) }).catch((error) => logger.warn(`draft ${at.item}`, error)))
      return true
    })
  }
  const changeAsked = (item: string) => `the person asks for a change to the email before it goes. Read it with \`kimaki workspace email-state ${item}\`, then publish a new version under the same id. Do not repeat their words here.`

  async function opened(bot: Bot, at: { thread: string; item: string }) {
    const k = readKept(bot.dataDir, at.thread, at.item)
    if (k?.state !== 'waiting') return
    const command = mailbox(bot, (JSON.parse(fs.readFileSync(path.join(versionOf(bot.dataDir, k, k.n), 'draft.json'), 'utf8')) as { mailbox: string }).mailbox)
    if (command instanceof Error) return
    const newer = await lookForNewer(bot, k, command, 60_000)
    if (!newer || newer instanceof Error) return
    await inLine(at, async () => {
      const now = readKept(bot.dataDir, at.thread, at.item)
      if (now?.state !== 'waiting' || now.hash !== k.hash || now.since === newer.at) return
      await become(bot, now, 'waiting', { since: newer.at, report: { state: 'waiting', note: newer.note }, tell: 'a newer mail came since this draft was written. Read it, and publish a new version if it changes your answer.' })
    })
  }

  async function follow(bot: Bot, thread: string, item: string) {
    const k = readKept(bot.dataDir, thread, item)
    if (!k || stopped) return
    const answer = await call(bot, k, 'GET', '/email')
    if (answer instanceof Error) return later(retryMs * 4, () => void inLine(k, () => follow(bot, thread, item)).catch(() => undefined))
    const there = answer.status === 200 ? answer.body : null
    if (k.next) {
      if (there && there['hash'] === k.next.hash) adopt(bot, k, Number(there['v']) || 0)
      else { drop(bot, k); if (k.v === 0) return }
    }
    const ended = k.again && there?.['hash'] === k.hash && (['sent', 'refused'] as const).find((state) => state === there['state'])
    if (ended === 'sent') markStart(bot.dataDir, k.hash, 'sent')
    if (ended) return become(bot, k, 'over', { again: undefined, outcome: ended, tell: ended === 'sent' ? SENT_BY_PERSONS_WORD : NOT_SENT_BY_PERSONS_WORD })
    if (k.again) return publishAgain(bot, k)
    if (k.report || k.tell) await flush(bot, thread, item)
    if (!there) return answer.status === 404 && (k.state === 'waiting' || k.state === 'changing') ? become(bot, k, 'over', { outcome: 'withdrawn' }) : undefined
    if (there['hash'] !== k.hash) return
    const state = there['state']
    if (state === 'sending' && k.claim && k.outcome === 'sent') return become(bot, k, 'over', { report: { state: 'sent', claim: k.claim } })
    if (state === 'sending' && k.claim && k.state === 'unsure') return become(bot, k, 'unsure', { report: { state: 'unsure', claim: k.claim } })
    if (k.state !== 'waiting' && k.state !== 'changing' && k.state !== 'unsure') return
    if (state === 'refused') return become(bot, k, 'over', { outcome: 'refused', tell: REFUSED })
    if (state === 'sent') { markStart(bot.dataDir, k.hash, 'sent'); return become(bot, k, 'over', { outcome: 'sent', tell: SENT_BY_PERSONS_WORD }) }
    if (state === 'changing' && k.state === 'waiting') return become(bot, k, 'changing', { words: String(there['words'] ?? ''), tell: changeAsked(item) })
    if (state === 'waiting' && k.state === 'changing') return become(bot, k, 'waiting', {})
    if (state === 'replaced' && k.state === 'unsure') return publishAgain(bot, { ...k, again: true })
    const channel = k.state === 'unsure' ? null : await bot.discord.channels.fetch(thread).catch(() => null)
    if (channel?.isThread() && channel.archived) await withdraw(bot, thread, item)
  }

  async function withdraw(bot: Bot, thread: string, item: string): Promise<Error | null> {
    const k = readKept(bot.dataDir, thread, item)
    if (!k || k.state === 'claiming' || k.state === 'sending') return refuse(k ? 'This draft is on its way.' : 'No such draft.')
    const answer = await call(bot, k, 'DELETE')
    if (answer instanceof Error) return refuse(`The hub did not answer: ${answer.message}`)
    if (answer.status >= 400 && answer.status !== 404) return refuse(words(answer))
    if (k.state !== 'over' || k.next) await become(bot, k, 'over', { outcome: k.outcome ?? 'withdrawn', next: undefined, tell: null })
    return null
  }

  async function bounced(bot: Bot, thread: string, item: string, note: string): Promise<Error | MailReceipt> {
    return inLine({ thread, item }, async () => {
      const k = readKept(bot.dataDir, thread, item)
      if (k?.outcome === 'bounced') return { id: item, v: k.v, state: 'bounced' }
      if (k?.outcome !== 'sent') return refuse('Only an email that was sent from here can have come back.')
      const answer = await call(bot, k, 'POST', '/email', { v: k.v, hash: k.hash, state: 'bounced', note })
      if (answer instanceof Error) return refuse(`The hub did not answer: ${answer.message}`)
      if (answer.status !== 200) return refuse(words(answer))
      await become(bot, k, 'over', { outcome: 'bounced' })
      return { id: item, v: k.v, state: 'bounced' }
    })
  }

  function start(bot: Bot): () => void {
    if (!bot.hubGateway) return () => undefined
    let first = true
    const look = () => {
      let all: Kept[]
      try { all = allKept(bot.dataDir) } catch (error) { return logger.error('the email drafts cannot be read; other mail stays held', error) }
      const crashed = first
      first = false
      for (const { thread, item, at, state } of all) {
        if (state === 'over' && Date.now() - at > 90 * 86_400_000) { fs.rmSync(folderOf(bot.dataDir, thread, item), { recursive: true, force: true }); continue }
        void inLine({ thread, item }, async () => {
          const k = readKept(bot.dataDir, thread, item)
          if (crashed && k?.state === 'claiming') await notSent(bot, k, 'Kimaki stopped before it went out.')
          else if (crashed && k?.state === 'sending') await afterCrash(bot, k)
          await follow(bot, thread, item)
        }).catch((error) => logger.error(`draft ${item} of thread ${thread} cannot be followed`, error))
      }
    }
    const ended = (thread: AnyThreadChannel, deleted: boolean) => {
      for (const k of allKept(bot.dataDir)) {
        if (k.thread !== thread.id || (k.state !== 'waiting' && k.state !== 'changing')) continue
        void inLine(k, async () => {
          const now = readKept(bot.dataDir, k.thread, k.item)
          if (now?.state !== 'waiting' && now?.state !== 'changing') return
          const done = deleted ? await become(bot, now, 'over', { outcome: 'withdrawn', tell: null }) : await withdraw(bot, k.thread, k.item)
          if (done instanceof Error) logger.warn(`draft ${k.item} of the archived thread ${k.thread} is still open: ${done.message}`)
        }).catch((error) => logger.warn(`draft ${k.item}`, error))
      }
    }
    const onUpdate = (_old: AnyThreadChannel, now: AnyThreadChannel) => { if (now.archived) ended(now, false) }
    const onDelete = (thread: AnyThreadChannel) => ended(thread, true)
    bot.discord.on(Events.ShardReady, look)
    bot.discord.on(Events.ShardResume, look)
    bot.discord.on(Events.ThreadUpdate, onUpdate)
    bot.discord.on(Events.ThreadDelete, onDelete)
    look()
    return () => {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      bot.discord.off(Events.ShardReady, look)
      bot.discord.off(Events.ShardResume, look)
      bot.discord.off(Events.ThreadUpdate, onUpdate)
      bot.discord.off(Events.ThreadDelete, onDelete)
    }
  }

  function stateOf(bot: Pick<Bot, 'dataDir'>, thread: string, item: string): Error | MailReceipt {
    const k = readKept(bot.dataDir, thread, item)
    return k ? { id: item, v: k.v, state: k.outcome ?? k.state, ...(k.note && { note: k.note }), ...(k.state === 'changing' && k.words && { words: k.words }) } : refuse('No such email draft in this thread.')
  }
  const has = (bot: Pick<Bot, 'dataDir'>, thread: string, item: string) => readKept(bot.dataDir, thread, item) !== null
  return { put, press, withdraw: (bot: Bot, thread: string, item: string) => inLine({ thread, item }, () => withdraw(bot, thread, item)), bounced, start, has, stateOf }
}
