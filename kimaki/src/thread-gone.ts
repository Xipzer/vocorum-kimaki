import { Events, type AnyThreadChannel, type DiscordAPIError } from 'discord.js'
import * as orm from 'drizzle-orm'

import type { Bot } from './bot.ts'
import { DbError } from './errors.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import * as schema from './schema.ts'

const logger = createLogger('THREAD-GONE')
const DAY = 24 * 60 * 60_000
const EACH_MS = 2_000
const UNKNOWN_CHANNEL = 10_003

async function threadsOf(bot: Bot, sessionIds: string[]) {
  const [roots, btws] = await Promise.all([schema.thread_sessions, schema.btw_sessions].map((table) =>
    bot.db.select({ id: table.thread_id }).from(table).where(orm.inArray(table.session_id, sessionIds))))
  return [...new Set([...roots!, ...btws!].map((row) => row.id))]
}

const isGone = (bot: Bot, threadId: string) => bot.discord.channels.fetch(threadId, { force: true }).then(() => false, (error: DiscordAPIError) => error.code === UNKNOWN_CHANNEL)

export async function forget(bot: Bot, sessionIds: string[]): Promise<{ alive: boolean } | DbError> {
  try {
    if (sessionIds.length === 0) return { alive: false }
    for (const id of await threadsOf(bot, sessionIds)) if (!(await isGone(bot, id))) return { alive: true }
    await bot.db.delete(schema.asks).where(orm.inArray(schema.asks.session_id, sessionIds))
    await bot.db.delete(schema.commits).where(orm.inArray(schema.commits.session_id, sessionIds))
    return { alive: false }
  } catch (cause) { return new DbError({ operation: 'forget a deleted thread', cause }) }
}

async function gone(bot: Bot, threadId: string) {
  const rows = (await Promise.all([schema.thread_sessions, schema.btw_sessions].map((table) => bot.db.select({ id: table.session_id }).from(table).where(orm.eq(table.thread_id, threadId))))).flat()
  const sessionIds = [...new Set(rows.map((row) => row.id))]
  for (const dataDir of bot.peerDataDirs) {
    const answer = await callPeerBot({ dataDir, route: 'session.forget', input: { sessionIds }, timeoutMs: 20_000 })
    if (!answer?.ok || Reflect.get(Object(answer.data), 'alive') !== false) return
  }
  const done = await forget(bot, sessionIds)
  if (done instanceof Error) logger.warn(done)
}

export function startThreadGone(bot: Bot): () => void {
  let stopped = false
  const onDelete = (thread: Pick<AnyThreadChannel, 'id'>) => void gone(bot, thread.id).catch((error) => logger.warn(`thread ${thread.id}`, error))
  const look = async () => {
    const kept = [...await bot.db.selectDistinct({ id: schema.asks.session_id }).from(schema.asks), ...await bot.db.selectDistinct({ id: schema.commits.session_id }).from(schema.commits)]
    for (const id of await threadsOf(bot, [...new Set(kept.map((row) => row.id))])) {
      if (stopped) return
      if (bot.discord.channels.cache.has(id)) continue
      if (await isGone(bot, id)) await gone(bot, id)
      await new Promise((resolve) => setTimeout(resolve, EACH_MS).unref())
    }
  }
  const looks = () => void look().catch((error) => logger.warn('cannot look for deleted threads', error))
  const first = setTimeout(looks, 10 * 60_000).unref(), daily = setInterval(looks, DAY).unref()
  bot.discord.on(Events.ThreadDelete, onDelete)
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(daily)
    bot.discord.off(Events.ThreadDelete, onDelete)
  }
}
