import type { Bot } from './bot.ts'
import { journal } from './delivery-store.ts'
import { hubSender, transient } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { askPeers } from './mirror.ts'
import { maskBody } from './secret-mask.ts'

const logger = createLogger('BRIEFING')

type Entry = { sessionId: string; item: string; at: number; body: { v: number; briefing: string } & Record<string, unknown> }

function outbox(bot: Bot) {
  const db = journal(bot)
  db.exec('CREATE TABLE IF NOT EXISTS briefing_outbox(id TEXT PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL)')
  return db
}

function schedule(bot: Bot, id: string, payload: string, at: number) {
  hubSender(bot).submit(`briefing:${id}`, { send: async () => {
    const result = await askPeers<{ status: number }>(bot, 'briefing.answers', JSON.parse(payload), 10_000)
    if ((!result || result.status === 404 || transient(result.status)) && Date.now() - at < 86_400_000) return false
    if (result?.status !== 200 && result?.status !== 409) logger.warn(`the hub did not record the answers of a Briefing (${result?.status ?? 'no answer'})`)
    outbox(bot).prepare('DELETE FROM briefing_outbox WHERE id=?').run(id)
    return true
  } })
}

export function recordAnswers(bot: Bot, entry: Entry) {
  if (!bot.peerDataDirs.length || bot.hubGateway) return
  try {
    const id = JSON.stringify([entry.sessionId, entry.item, entry.body.v, entry.body.briefing])
    const payload = maskBody(JSON.stringify(entry))
    const at = Date.now()
    outbox(bot).prepare('INSERT OR REPLACE INTO briefing_outbox VALUES(?,?,?)').run(id, payload, at)
    schedule(bot, id, payload, at)
  } catch (error) {
    logger.warn('the answers of a Briefing could not be kept for the hub', error)
  }
}

export function resumeAnswers(bot: Bot) {
  if (!bot.peerDataDirs.length || bot.hubGateway) return
  for (const row of outbox(bot).prepare('SELECT * FROM briefing_outbox').all()) schedule(bot, String(row['id']), String(row['payload']), Number(row['at']))
}
