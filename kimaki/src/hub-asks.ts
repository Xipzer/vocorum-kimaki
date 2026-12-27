import type { InValue } from '@libsql/client'
import { Events } from 'discord.js'

import { CLOSED } from './asks.ts'
import type { Bot } from './bot.ts'
import { hubJson } from './hub-sender.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { readPeerDb } from './peer-db.ts'

export const ASKS_FEATURE = 'asks'
const logger = createLogger('ASKS')
const MOST = 500

type Press = { id: string; state: 'done' | 'open' }
type Whose = { users: string[]; unnamed: boolean }
type Row = { session_id: string; n: number; part_of: number | null; source: string; words: string; state: string; note: string | null; created_at: string; updated_at: string }

const ledgers = (bot: Bot) => [bot.dataDir, ...bot.peerDataDirs]
const idOf = (ledger: number, sessionId: string, n: number) => `${ledger}:${sessionId}:${n}`

const HIS = `EXISTS (SELECT 1 FROM askers w WHERE w.session_id = a.session_id AND w.message_id = a.source AND w.user_id IN (SELECT value FROM json_each(?)))
  OR (? AND NOT EXISTS (SELECT 1 FROM askers w WHERE w.session_id = a.session_id AND w.message_id = a.source AND w.user_id IS NOT NULL))`
const hisArgs = ({ users, unnamed }: Whose) => [JSON.stringify(users), unnamed ? 1 : 0]

async function rowsOf(dataDir: string, sql: string, args: InValue[]) {
  const rows = await readPeerDb(dataDir, sql, args)
  if (rows === null) throw new Error('no ledger there')
  if (rows instanceof Error) throw rows
  return rows
}

async function read(bot: Bot, whose: Whose, { now, since, thread: only }: { now: number; since: number; thread?: string }) {
  const ahead = Date.now() - now
  const time = (at: string) => new Date(at).getTime() - ahead
  const { sessionThreads } = bot.store.getState()
  const closed = CLOSED.map((state) => `'${state}'`).join(', ')
  let partial = false as boolean
  const found = (await Promise.all(ledgers(bot).map(async (dir, ledger) => {
    try {
      const rows = await rowsOf(dir, `SELECT a.* FROM asks a
        WHERE (${HIS}) AND a.words IS NOT NULL AND a.state NOT IN ('split', 'withdrawn') AND NOT (a.state = 'done' AND a.note IS 'answered') AND (a.state NOT IN (${closed}) OR a.updated_at >= ?)`, [...hisArgs(whose), new Date(since + ahead).toISOString()])
      return (rows as unknown as Row[]).flatMap((row) => {
        const thread = sessionThreads[row.session_id]
        if (!thread || (only && thread !== only)) return []
        return [{
          id: idOf(ledger, row.session_id, row.n), thread_id: thread, message_id: /^\d{17,20}$/.test(row.source) ? row.source : null,
          part_of: row.part_of === null ? null : idOf(ledger, row.session_id, row.part_of), words: row.words, state: row.state, note: row.note,
          created_at: time(row.created_at), updated_at: time(row.updated_at),
        }]
      })
    } catch (error) {
      logger.warn(`the ledger in ${dir}`, error)
      partial = true
      return []
    }
  }))).flat().sort((a, b) => b.created_at - a.created_at)
  const isClosed = (ask: { state: string }) => CLOSED.includes(ask.state)
  const kept = new Set([...found.filter((ask) => !isClosed(ask)), ...found.filter(isClosed)].slice(0, MOST))
  return { asks: found.filter((ask) => kept.has(ask)), ...(found.length > MOST && { more: true }), ...(partial && { partial }) }
}

async function isHis(dataDir: string, whose: Whose, sessionId: string, n: number): Promise<boolean> {
  return (await rowsOf(dataDir, `SELECT 1 FROM asks a WHERE a.session_id = ? AND a.n = ? AND a.words IS NOT NULL AND (${HIS})`, [sessionId, n, ...hisArgs(whose)])).length > 0
}

async function press(bot: Bot, whose: Whose, { id, state }: Press): Promise<'done' | 'gone'> {
  const [, ledger = '', sessionId = '', n = ''] = /^(\d):(\w{1,64}):(\d{1,6})$/.exec(id) ?? []
  const dataDir = ledgers(bot)[Number(ledger)]
  if (!sessionId || !dataDir || !(await isHis(dataDir, whose, sessionId, Number(n)))) return 'gone'
  const input = { sessionId, n: Number(n), state, ...(state === 'done' && { note: 'closed by the person himself' }) }
  if (dataDir === bot.dataDir) {
    const set = await bot.features.asks.set(input)
    return set instanceof Error ? 'gone' : 'done'
  }
  return (await callPeerBot({ dataDir, route: 'ask.set', input, timeoutMs: 5_000 }))?.ok ? 'done' : 'gone'
}

function readPress(value: unknown): Press | null {
  const { id, state } = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return typeof id === 'string' && (state === 'done' || state === 'open') ? { id, state } : null
}

export function answerAsks(bot: Bot): () => void {
  if (!bot.hubGateway) return () => undefined
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'ASKS' || !packet.d || typeof packet.d !== 'object') return
    const { request, now, since, users, unnamed, thread, set } = packet.d as Record<string, unknown>
    if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request) || typeof now !== 'number' || typeof since !== 'number' || !Number.isFinite(now + since)) return
    if (!Array.isArray(users) || users.length < 1 || users.length > 20 || !users.every((id) => typeof id === 'string' && /^\d{1,20}$/.test(id))) return
    if (thread != null && (typeof thread !== 'string' || !/^\d{1,20}$/.test(thread))) return
    const whose = { users: users as string[], unnamed: unnamed === true }
    const pressed = set == null ? null : readPress(set)
    if (set != null && !pressed) return
    void (async () => {
      const outcome = pressed && await press(bot, whose, pressed)
      const response = await hubJson(bot.token, `${bot.hubGateway}/hub/asks/${request}`, { ...(await read(bot, whose, { now, since, ...(typeof thread === 'string' && { thread }) })), ...(outcome && { set: outcome }) })
      if (!response.ok) logger.warn(`asks not taken: ${response.status}`)
    })().catch((error: Error) => logger.warn('asks not told', error))
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
