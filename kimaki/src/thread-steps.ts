import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Events } from 'discord.js'

import { oc, type Bot } from './bot.ts'
import { mask } from './mask-secrets.ts'
import { formatToolFailed, formatToolLine, type ToolInput } from './format-parts.ts'
import { hubJson } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { maskSecrets } from './secret-mask.ts'
import type { Message } from './session-events.ts'
import { headline, statusLine } from './thinking-status.ts'
import { STEP_FILE } from './workspace-steps.ts'

const logger = createLogger('STEPS')
const MOST_STEPS = 300
const MOST_CHARS = 800_000
const THOUGHT_CHARS = 60_000
const POSTED_WITHIN_MS = 5_000
const READ_AT_ONCE = 8

type Row = { id: number; source: string; root: string; part: string; tool: string | null; label: string | null; at: number; ended: number | null; outcome: string | null }
export type ThreadStep = { id: string; at: number; line: string; text?: string }
type Range = { thread: string; from: number; to: number | null; now: number; limit: number; next: string | null }

function readRows(dataDir: string, { thread, from, to, limit, next }: Range, ahead: number): Row[] {
  const file = path.join(dataDir, STEP_FILE)
  if (!fs.existsSync(file)) return []
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const reply = db.prepare(`SELECT max(at) AS at FROM steps WHERE thread = ? AND kind = 'edge' AND outcome = 'reply' AND at BETWEEN ? AND ?`)
    const here = (hubTime: number) => {
      const at = hubTime + ahead
      return (reply.get(thread, at - POSTED_WITHIN_MS, at) as { at: number | null }).at ?? at
    }
    const [at, id] = (next ?? '').split('.').map(Number)
    return db.prepare(`SELECT id, source, root, part, tool, label, at, ended, outcome FROM steps
      WHERE thread = ? AND kind IN ('tool', 'thinking') AND (at, id) > (?, ?) AND at <= ? ORDER BY at, id LIMIT ?`)
      .all(thread, next ? at! : here(from), next ? id! : Number.MAX_SAFE_INTEGER, to === null ? Number.MAX_SAFE_INTEGER : here(to), limit + 1) as Row[]
  } finally {
    db.close()
  }
}

async function readMessages(bot: Bot, rows: Row[]) {
  const wanted = [...new Map(rows.map((row) => [row.part.split('/')[1]!, row.source]))]
  const found = new Map<string, Extract<Message, { type: 'assistant' }>>()
  const read = async () => {
    for (let one = wanted.shift(); one; one = wanted.shift()) {
      const [messageID, sessionID] = one
      const message = await oc(bot, 'session.message.get', (client) => client.session.message.get({ sessionID, messageID }))
      if (!(message instanceof Error) && message.type === 'assistant') found.set(messageID, message)
    }
  }
  await Promise.all(Array.from({ length: READ_AT_ONCE }, read))
  return found
}

const safe = (text: string) => maskSecrets(mask(text))

function told(row: Row, message: Extract<Message, { type: 'assistant' }> | undefined): ThreadStep[] {
  const [kind, , key] = row.part.split('/')
  const step = { id: row.part, at: row.at }
  if (kind === 'p') {
    const text = message?.content.filter((part) => part.type === 'reasoning')[Number(key)]?.text.trim() ?? ''
    const words = safe(text)
    const { content } = statusLine({ startedAt: row.at, now: row.ended ?? Date.now(), headline: headline(text), done: row.ended !== null })
    return [{ ...step, line: safe(content), ...(text && { text: words.length > THOUGHT_CHARS ? `${words.slice(0, THOUGHT_CHARS)}…` : words }) }]
  }
  const part = message?.content.find((candidate) => candidate.type === 'tool' && candidate.id === key)
  const state = part?.type === 'tool' ? part.state : undefined
  const name = (part?.type === 'tool' ? part.name : row.tool) ?? 'tool'
  const label = row.source === row.root ? undefined : (message?.agent ?? 'subagent')
  const input: ToolInput = state && typeof state.input === 'object' ? state.input : row.label ? { description: row.label } : {}
  return [
    { ...step, line: safe(formatToolLine({ name, input }, { label })) },
    ...(state?.status === 'error' ? [{ id: `${row.part}/failed`, at: row.ended ?? row.at, line: safe(formatToolFailed({ name, message: state.error.message, label })) }] : []),
  ]
}

async function threadSteps(bot: Bot, range: Range): Promise<{ steps: ThreadStep[]; next: string | null }> {
  const ahead = Date.now() - range.now
  const rows = readRows(bot.dataDir, range, ahead)
  const taken = rows.slice(0, range.limit)
  const messages = await readMessages(bot, taken)
  const steps: ThreadStep[] = []
  let [chars, last] = [0, null as Row | null]
  for (const row of taken) {
    const more = told(row, messages.get(row.part.split('/')[1]!))
    for (const { line, text } of more) chars += line.length + (text?.length ?? 0)
    if (last && chars > MOST_CHARS) break
    steps.push(...more)
    last = row
  }
  return { steps: steps.map((step) => ({ ...step, at: step.at - ahead })).sort((a, b) => a.at - b.at), next: last && last !== rows.at(-1) ? `${last.at}.${last.id}` : null }
}

function readRange(d: Record<string, unknown>): Range | null {
  const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  const { thread_id: thread, from, to, now, limit, next } = d
  if (typeof thread !== 'string' || !/^\d{1,20}$/.test(thread) || !time(from) || !(to === null || time(to)) || !time(now)) return null
  if (next !== undefined && next !== null && !(typeof next === 'string' && /^\d{1,16}\.\d{1,16}$/.test(next))) return null
  return { thread, from: from as number, to: to as number | null, now: now as number, limit: Math.min(MOST_STEPS, Math.max(1, Math.floor(Number(limit)) || MOST_STEPS)), next: (next as string | null | undefined) ?? null }
}

export function answerThreadSteps(bot: Bot): () => void {
  if (!bot.hubGateway) return () => undefined
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'THREAD_STEPS' || !packet.d || typeof packet.d !== 'object') return
    const d = packet.d as Record<string, unknown>
    const request = d['request']
    const range = readRange(d)
    if (!range || typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request)) return
    void (async () => {
      const response = await hubJson(bot.token, `${bot.hubGateway}/hub/steps/${request}`, await threadSteps(bot, range))
      if (!response.ok) logger.warn(`steps not taken: ${response.status}`)
    })().catch((error: Error) => logger.warn('steps not told', error))
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
