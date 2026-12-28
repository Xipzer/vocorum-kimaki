import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { Events } from 'discord.js'

import { mask } from './mask-secrets.ts'
import { oc, type Bot } from './bot.ts'
import { hubJson } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { agentsCommand } from './plugin/shell-prefix.ts'
import { maskSecrets } from './secret-mask.ts'
import { nameOfCommand } from './shell-name.ts'
import { jobOf, lastEnd } from './shell-time.ts'
import type { ThreadView } from './thread-reducer.ts'
import { STEP_FILE } from './workspace-steps.ts'

export const BACKGROUND_FEATURE = 'thread-background'
const logger = createLogger('BACKGROUND')
const TAIL_BYTES = 64 * 1024
const OPENED_CHARS = 12_000
const LINE_CHARS = 200
const TITLE_CHARS = 140
const COMMAND_CHARS = 2_000
const STEPS_SHOWN = 20

type Item = { id: string; kind: 'shell' | 'task'; title: string; startedAt: number; line?: string; lineAt?: number; endsAt?: number; job?: string }
type Opened = { id: string; command?: string; text: string }
type Ask = { thread: string; now: number; open: string | null; stop: string | null }

type Going = Pick<ThreadView, 'shells' | 'shellTimes' | 'children'>
const tasksOf = (view: Going) => Object.entries(view.children).filter(([, child]) => child.running && child.background)
export const backgroundCount = (view: Going) => Object.keys(view.shells ?? {}).length + tasksOf(view).length
export const backgroundEnd = (view: Going) => lastEnd(view.shells ?? {}, view.shellTimes)

const safe = (text: string) => maskSecrets(mask(text))
const oneLine = (text: string, most: number) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > most ? `${line.slice(0, most - 1)}…` : line
}

export function readable(raw: string, whole: boolean): string {
  let text = whole ? raw : raw.slice(raw.indexOf('\n') + 1)
  const end = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.exec(text)
  if (!whole && end && !text.slice(0, end.index).includes('-----BEGIN ')) text = text.slice(end.index + end[0].length)
  return safe(stripVTControlCharacters(text).split('\n').map((line) => line.replace(/\r+$/, '').split('\r').at(-1)!).join('\n')).trimEnd()
}

async function readTail(file: string): Promise<{ text: string; at: number } | null> {
  const handle = await fs.promises.open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const { size, mtimeMs } = await handle.stat()
    if (!size) return null
    const from = Math.max(0, size - TAIL_BYTES)
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - from), 0, size - from, from)
    return { text: readable(buffer.subarray(0, bytesRead).toString('utf8'), from === 0), at: Math.round(mtimeMs) }
  } finally {
    await handle.close()
  }
}

type StepRow = { tool: string | null; label: string | null; at: number }
function readSteps(bot: Bot) {
  const file = path.join(bot.dataDir, STEP_FILE)
  if (!fs.existsSync(file)) return { nameOf: () => null, lastOf: (): StepRow[] => [], close: () => undefined }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  return {
    nameOf: (thread: string, call: unknown) => typeof call !== 'string' ? null
      : (db.prepare(`SELECT label FROM steps WHERE thread = ? AND kind = 'tool' AND label IS NOT NULL AND substr(part, -length(?)) = ? ORDER BY id DESC LIMIT 1`)
        .get(thread, `/${call}`, `/${call}`) as { label: string } | undefined)?.label ?? null,
    lastOf: (thread: string, source: string) => db.prepare(`SELECT tool, label, at FROM steps WHERE thread = ? AND source = ? AND kind = 'tool' AND at IS NOT NULL ORDER BY at DESC, id DESC LIMIT ?`)
      .all(thread, source, STEPS_SHOWN) as StepRow[],
    close: () => db.close(),
  }
}

async function runningShells(bot: Bot, ids: ReadonlySet<string>) {
  if (!ids.size) return []
  const locations = await oc(bot, 'debug.location.list', (client) => client.debug.location.list())
  if (locations instanceof Error) throw locations
  const pages = await Promise.all(locations.map(async (location) => {
    const page = await oc(bot, 'shell.list', (client) => client.shell.list({ location }))
    if (page instanceof Error) throw page
    return page.data.filter((shell) => ids.has(shell.id) && shell.status === 'running').map((shell) => ({ shell, location }))
  }))
  return pages.flat()
}

async function told(bot: Bot, { thread, now, open, stop }: Ask): Promise<{ items: Item[]; opened?: Opened; stopped?: boolean }> {
  const view = bot.store.getState().threads[thread]
  if (!view) return { items: [], ...(stop && { stopped: false }) }
  const ahead = Date.now() - now
  const shells = await runningShells(bot, new Set(Object.keys(view.shells)))
  const tasks = tasksOf(view)
  if (stop) {
    const shell = shells.find((found) => found.shell.id === stop)
    const result = shell ? await oc(bot, 'shell.remove', (client) => client.shell.remove({ id: stop, location: shell.location }))
      : tasks.some(([id]) => id === stop) ? await oc(bot, 'session.interrupt', (client) => client.session.interrupt({ sessionID: stop }))
      : null
    if (result instanceof Error) throw result
    return { items: [], stopped: result !== null }
  }
  const steps = readSteps(bot)
  try {
    let opened: Opened | undefined
    const items = await Promise.all([
      ...shells.map(async ({ shell }): Promise<Item> => {
        const tail = await readTail(shell.file)
        const command = safe(agentsCommand(shell.command))
        if (open === shell.id) opened = { id: shell.id, command: command.slice(0, COMMAND_CHARS), text: tail?.text.slice(-OPENED_CHARS) ?? '' }
        const line = oneLine(tail?.text.split('\n').findLast((one) => /[\p{L}\p{N}]/u.test(one)) ?? '', LINE_CHARS)
        const job = jobOf(shell.command), endsAt = view.shellTimes?.[shell.id]?.at
        const name = view.shells[shell.id] || steps.nameOf(thread, shell.metadata['callID'])
        return { id: shell.id, kind: 'shell', title: oneLine(safe(name || nameOfCommand(command)), TITLE_CHARS), startedAt: shell.time.started - ahead, ...(line && { line }), ...(tail && { lineAt: tail.at - ahead }), ...(endsAt && { endsAt: endsAt - ahead }), ...(job && { job }) }
      }),
      ...tasks.map(async ([id, child]): Promise<Item> => {
        const session = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: id }))
        const rows = steps.lastOf(thread, id)
        const said = ({ tool, label }: StepRow) => oneLine(safe(label ?? tool ?? ''), LINE_CHARS)
        if (open === id) opened = { id, text: rows.map(said).reverse().join('\n') }
        return { id, kind: 'task', title: oneLine(safe(child.description || child.agent), TITLE_CHARS), startedAt: (session instanceof Error ? Date.now() : session.time.created) - ahead, ...(rows[0] && { line: said(rows[0]), lineAt: rows[0].at - ahead }) }
      }),
    ])
    return { items: items.sort((a, b) => a.startedAt - b.startedAt), ...(opened && { opened }) }
  } finally {
    steps.close()
  }
}

function readAsk(d: Record<string, unknown>): Ask | null {
  const { thread_id: thread, now, open, stop } = d
  const id = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
  if (typeof thread !== 'string' || !/^\d{1,20}$/.test(thread) || typeof now !== 'number' || !Number.isFinite(now)) return null
  if ((open != null && !id(open)) || (stop != null && !id(stop))) return null
  return { thread, now, open: open ?? null, stop: stop ?? null }
}

export function answerThreadBackground(bot: Bot): () => void {
  if (!bot.hubGateway) return () => undefined
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'THREAD_BACKGROUND' || !packet.d || typeof packet.d !== 'object') return
    const d = packet.d as Record<string, unknown>
    const request = d['request']
    const ask = readAsk(d)
    if (!ask || typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request)) return
    void (async () => {
      const response = await hubJson(bot.token, `${bot.hubGateway}/hub/background/${request}`, await told(bot, ask))
      if (!response.ok) logger.warn(`background work not taken: ${response.status}`)
    })().catch((error: Error) => logger.warn('background work not told', error))
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
