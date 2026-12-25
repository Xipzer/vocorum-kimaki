import path from 'node:path'

import { oc, type Bot } from './bot.ts'
import { ConfigError, DbError } from './errors.ts'
import { createLogger } from './logger.ts'
import { untilAccepted } from './refused-retry.ts'

const logger = createLogger('THREADS')

async function hubCall(bot: Pick<Bot, 'hubGateway' | 'token'>, method: 'PUT' | 'POST', pathname: string, body: unknown): Promise<Error | unknown> {
  if (!bot.hubGateway) return new ConfigError({ reason: 'This bot is not connected to a Vocorum hub' })
  const signal = AbortSignal.timeout(30_000)
  const response = await untilAccepted(() => fetch(`${bot.hubGateway}${pathname}`, {
    method,
    headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }), signal).catch((error: Error) => error)
  if (response instanceof Error) return response
  const text = await response.text().catch(() => '')
  if (!response.ok) return new ConfigError({ reason: `hub ${method} ${pathname} answered ${response.status}: ${text.slice(0, 200)}` })
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

export type ThreadMeta = { role_line?: string | null; routine?: boolean }

export async function putThreadMeta(bot: Pick<Bot, 'hubGateway' | 'token'>, threadId: string, meta: ThreadMeta): Promise<Error | unknown> {
  return hubCall(bot, 'PUT', `/hub/threads/${threadId}/meta`, meta)
}

export async function markRoutineThread(bot: Pick<Bot, 'hubGateway' | 'token'>, threadId: string): Promise<void> {
  if (!bot.hubGateway) return
  const result = await putThreadMeta(bot, threadId, { routine: true })
  if (result instanceof Error) logger.warn(`mark routine thread ${threadId}`, result)
}

const DISCORD_EPOCH = 1_420_070_400_000
const createdAt = (id: string) => new Date(Number((BigInt(id) >> 22n) + BigInt(DISCORD_EPOCH))).toISOString()

export function firstTitleOf({ text, directory, dataDir }: { text: string; directory: string | null; dataDir: string }): string | null {
  const worktrees = path.join(dataDir, 'worktrees') + path.sep
  if (directory && directory.startsWith(worktrees)) return path.basename(directory) || null
  const name = text.replace(/\s+/g, ' ').slice(0, 80).trim()
  return name || null
}

export type FirstTitle = { thread: string; name: string; at: string }

export async function firstTitles(bot: Bot): Promise<Error | { titles: FirstTitle[]; skipped: Array<{ thread: string; why: string }> }> {
  const rows = await bot.db.query.thread_sessions.findMany({ columns: { thread_id: true, session_id: true } }).catch((cause) => new DbError({ operation: 'read threads', cause }))
  if (rows instanceof Error) return rows
  const titles: FirstTitle[] = []
  const skipped: Array<{ thread: string; why: string }> = []
  for (const row of rows) {
    if (!/^\d{1,20}$/.test(row.thread_id)) { skipped.push({ thread: row.thread_id, why: 'not a thread id' }); continue }
    const [session, first] = await Promise.all([
      oc(bot, 'session.get', (client) => client.session.get({ sessionID: row.session_id })),
      oc(bot, 'message.list', (client) => client.message.list({ sessionID: row.session_id, type: 'user', order: 'asc', limit: 1 })),
    ])
    if (session instanceof Error || first instanceof Error) { skipped.push({ thread: row.thread_id, why: 'session not found' }); continue }
    const message = first.data.find((m) => m.type === 'user')
    const name = firstTitleOf({ text: message?.type === 'user' ? message.text : '', directory: session.location?.directory ?? null, dataDir: bot.dataDir })
    if (!name) { skipped.push({ thread: row.thread_id, why: 'no first input' }); continue }
    titles.push({ thread: row.thread_id, name, at: createdAt(row.thread_id) })
  }
  return { titles, skipped }
}

export async function sendFirstTitles(bot: Bot, titles: readonly FirstTitle[]): Promise<Error | { added: number }> {
  let added = 0
  for (let i = 0; i < titles.length; i += 50) {
    const result = await hubCall(bot, 'POST', '/hub/threads/titles', { titles: titles.slice(i, i + 50) })
    if (result instanceof Error) return result
    added += Number((result as { added?: unknown } | null)?.added ?? 0)
  }
  logger.log(`first titles: ${added} of ${titles.length} added by the hub`)
  return { added }
}
