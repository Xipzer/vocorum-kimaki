import crypto from 'node:crypto'
import { isSessionNotFoundError } from '@opencode/client'

import type { Bot } from './bot.ts'
import { briefingChoice, lastTry, refused, saveTry, settleTry, whose, type Try } from './workspace-briefing.ts'
import { journal } from './delivery-store.ts'
import { OpenCodeError, OpenCodeUnavailableError } from './errors.ts'
import { asSubtext, formatError } from './format-parts.ts'
import { hubSender } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { closeChoice, freeReceipt, holdReceipt, keepReceipt } from './mirror-choice.ts'
import { arrived, send } from './prompt.ts'

const logger = createLogger('BRIEFING')
const GIVE_UP_MS = 24 * 60 * 60_000
const TELL_AFTER_MS = 5 * 60_000

type Turn = { sessionId: string; threadId: string; item: string; v: number; briefing: string; prompt: string; user?: string; username?: string
  answers: string; first?: Try
  since?: number
  told?: true
}

function turns(bot: Bot) {
  const db = journal(bot)
  db.exec('CREATE TABLE IF NOT EXISTS briefing_turns(id TEXT PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL)')
  return db
}

const rewrite = (bot: Bot, id: string, turn: Turn) => turns(bot).prepare('UPDATE briefing_turns SET payload=? WHERE id=?').run(JSON.stringify(turn), id)

function schedule(bot: Bot, id: string, turn: Turn, at: number, { again }: { again: boolean }) {
  const choice = briefingChoice(turn)
  let tried = again
  let warned = false
  const say = (words: string) => bot.effects.run(turn.threadId, [{ type: 'send', text: formatError(words), notify: true }])
  const settle = (text: string): true => {
    if (!turn.first) return true
    const which = whose({ messageId: id, answers: turn.answers, prompt: turn.prompt, first: turn.first }, text)
    settleTry(bot, turn, which)
    turn.first = which.prompt === turn.prompt ? undefined : which
    rewrite(bot, id, turn)
    return true
  }
  const attempt = async () => {
    if (tried) {
      const there = await arrived(bot, { sessionId: turn.sessionId, messageId: id, since: turn.since ?? at })
      if (there instanceof Error) return there
      if (there !== null) return settle(there)
    }
    tried = true
    const sent = await send(
      bot,
      { threadId: turn.threadId, prompt: turn.prompt, ...(turn.user && { user: [turn.user] }) },
      { localOnly: true, messageId: id, ...(turn.username && { username: turn.username }) },
    ).catch((error: Error) => error)
    if (sent instanceof Error) return sent
    if (!turn.first) return true
    const there = await arrived(bot, { sessionId: turn.sessionId, messageId: id, since: turn.since ?? at })
    return there instanceof Error ? there : settle(there ?? turn.prompt)
  }
  hubSender(bot).submit(`briefing-turn:${id}`, { send: async () => {
    const result = await attempt()
    if (result instanceof Error) {
      const gone = result instanceof OpenCodeError && isSessionNotFoundError(result.cause)
      if (!gone && Date.now() - at < GIVE_UP_MS) {
        if (!warned) logger.warn(`answers of a Briefing for thread ${turn.threadId} not given yet`, result)
        warned = true
        if (!turn.told && Date.now() - at >= TELL_AFTER_MS) {
          turn.told = true
          rewrite(bot, id, turn)
          bot.effects.run(turn.threadId, [{ type: 'send', text: asSubtext('The agent has not got your answers yet. We keep trying.'), notify: true }])
        }
        return false
      }
      freeReceipt(bot, choice)
      turns(bot).prepare('DELETE FROM briefing_turns WHERE id=?').run(id)
      const reason = gone ? 'this session no longer exists' : result instanceof OpenCodeUnavailableError ? 'OpenCode could not be reached for a day' : 'OpenCode did not take them for a day'
      say(`**Your answers did not reach the agent: ${reason}.** The page says they were sent, but they were not. Please write them here.`)
      return true
    }
    const kept = keepReceipt(bot, choice)
    turns(bot).prepare('DELETE FROM briefing_turns WHERE id=?').run(id)
    logger.log(`item ${turn.item} v${turn.v} of thread ${turn.threadId}: briefing by ${turn.username ?? 'someone'}`)
    if (turn.first && turn.first.answers !== turn.answers) say(`**The agent has the answers you sent ${turn.first.body ? 'on Discord' : 'before'}. What you sent from the page was not sent.** Please write any change here.`)
    if (kept) await closeChoice(bot, choice)
    return true
  } })
}

const saidNo = new Set<string>()

export async function givePageAnswers(bot: Bot, turn: Turn, acknowledge: () => Promise<boolean>): Promise<boolean> {
  const choice = briefingChoice(turn)
  if (!holdReceipt(bot, choice).chosen) {
    if (lastTry(bot, turn)?.answers === turn.answers) return acknowledge()
    const key = JSON.stringify([choice.id, turn.answers])
    if (!saidNo.has(key)) bot.effects.run(turn.threadId, [{ type: 'send', text: formatError(refused(bot, turn, turn.answers)), notify: true }])
    saidNo.add(key)
    return false
  }
  const at = Date.now()
  let before: Try | undefined
  let id: string
  try {
    before = lastTry(bot, turn)
    id = before?.messageId ?? crypto.randomUUID()
    if (before) turn = { ...turn, first: before, since: before.at ?? 0 }
    saveTry(bot, turn, { messageId: id, at: turn.since ?? at, answers: turn.answers, prompt: turn.prompt, ...(before && { first: before }) })
    turns(bot).prepare('INSERT OR REPLACE INTO briefing_turns VALUES(?,?,?)').run(id, JSON.stringify(turn), at)
  } catch (error) {
    freeReceipt(bot, choice)
    throw error
  }
  if (!(await acknowledge())) {
    turns(bot).prepare('DELETE FROM briefing_turns WHERE id=?').run(id)
    saveTry(bot, turn, before)
    freeReceipt(bot, choice)
    return false
  }
  schedule(bot, id, turn, at, { again: before !== undefined })
  return true
}

const waiting = (bot: Bot) => turns(bot).prepare('SELECT * FROM briefing_turns ORDER BY rowid').all().map((row) => ({ id: String(row['id']), at: Number(row['at']), turn: JSON.parse(String(row['payload'])) as Turn }))

export const heldForTurns = (bot: Bot) => waiting(bot).map(({ turn }) => briefingChoice(turn))

export function resumeTurns(bot: Bot) {
  for (const { id, at, turn } of waiting(bot)) schedule(bot, id, turn, at, { again: true })
}
