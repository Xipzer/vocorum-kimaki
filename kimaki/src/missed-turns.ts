import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { oc, type Bot } from './bot.ts'
import { outboxSent } from './hub-outbox.ts'
import { copyOf, runsShown } from './discord-copy.ts'
import { createLogger } from './logger.ts'
import { sessionEventsFile } from './session-events.ts'
import type { SessionMessageInfo } from '@opencode/client'
import { asSubtext } from './format-parts.ts'

const logger = createLogger('MISSED')
const TAIL_BYTES = 4 * 1024 * 1024
const MAX_AGE_MS = 24 * 60 * 60_000
const ENDS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'])
const key = (text: string) => text.slice(0, 2000)

type Recorded = { at: number; event: { type: string; created?: number; data?: { sessionID?: string; assistantMessageID?: string; text?: string } } }

function lastLines(file: string): string[] | null {
  let lines: string[]
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const start = Math.max(0, size - TAIL_BYTES)
      const buffer = Buffer.alloc(size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      lines = buffer.toString('utf8').split('\n')
      if (start > 0) lines.shift()
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
  return lines
}

export function openRun(file: string, root: string): { startedAt: number; folded: Set<string> } | null {
  const lines = lastLines(file)
  if (!lines) return null
  let run: { startedAt: number; folded: Set<string> } | null = null
  for (const line of lines) {
    if (!line) continue
    let row: Recorded
    try {
      row = JSON.parse(line) as Recorded
    } catch {
      continue
    }
    const { event } = row
    if (event.type === 'kimaki.replay') run = null
    if (event.data?.sessionID !== root) continue
    if (event.type === 'session.execution.started') run = { startedAt: event.created ?? row.at, folded: new Set() }
    else if (ENDS.has(event.type)) run = null
    else if (run && event.type === 'session.text.ended' && event.data.assistantMessageID && typeof event.data.text === 'string') run.folded.add(`${event.data.assistantMessageID} ${key(event.data.text)}`)
  }
  return run && Date.now() - run.startedAt < MAX_AGE_MS ? run : null
}

export function lastRecorded(file: string): number {
  for (const line of (lastLines(file) ?? []).reverse()) {
    try {
      return (JSON.parse(line) as Recorded).at
    } catch {  }
  }
  return 0
}

const letters = (text: string) => text.replace(/<[^<>]*>/g, '').replace(/[^\p{L}\p{N}]+/gu, '')
const PIECE = 30
export function notIn(chat: string, texts: readonly string[]): Set<number> {
  let left = letters(chat)
  const missed = new Set<number>()
  for (const { own, index } of texts.map((text, index) => ({ own: letters(text), index })).sort((a, b) => b.own.length - a.own.length)) {
    const last = Math.max(0, own.length - PIECE)
    const piece = [own, ...[0, 0.25, 0.5, 0.75, 1].map((part) => own.slice(Math.floor(last * part)).slice(0, PIECE))].find((one) => left.includes(one))
    if (piece === undefined) missed.add(index)
    else left = left.replace(piece, () => ' ')
  }
  return missed
}

const NEWEST = 100
type CatchUp = Pick<Bot, 'store' | 'opencode' | 'eventLoop' | 'dataDir' | 'discord' | 'hubGateway' | 'home'>
async function chatOf(bot: CatchUp, threadId: string, since: number): Promise<{ text: string; from: number } | null> {
  if (bot.hubGateway && !(await outboxSent(bot, threadId))) return null
  const channel = await bot.discord.channels.fetch(threadId).catch(() => null)
  const messages = channel?.isTextBased() ? await channel.messages.fetch({ limit: NEWEST, cache: false }).catch(() => null) : null
  if (!messages) return null
  const text = [...messages.values()].reverse().filter((message) => message.author.id === bot.discord.user?.id && message.createdTimestamp >= since)
    .map((message) => `${message.content}${message.components.length ? JSON.stringify(message.components.map((one) => one.toJSON())) : ''}`).join(' ')
  return { text, from: messages.size < NEWEST ? 0 : Math.min(...[...messages.values()].map((message) => message.createdTimestamp)) }
}

async function unsureRuns(bot: CatchUp, open: ReadonlySet<string>): Promise<{ threadId: string; root: string; since: number }[]> {
  const listed = await oc(bot, 'session.list', (client) => client.session.list({ limit: 200, order: 'desc', parentID: null }))
  if (listed instanceof Error) return (logger.warn('sessions that went on while the bot was down not looked for', listed), [])
  const moved = new Map(listed.data.map((session) => [session.id, session.time.updated]))
  const rows = Object.entries(bot.store.getState().roots).flatMap(([threadId, root]) => {
    const updated = moved.get(root)
    if (open.has(threadId) || updated === undefined || Date.now() - updated > MAX_AGE_MS) return []
    return [{ threadId, root, updated, last: lastRecorded(sessionEventsFile({ dataDir: bot.dataDir, threadId })) }]
  })
  const ended = Math.max(0, ...rows.map((row) => row.last))
  return rows.filter(({ updated, last }) => updated > last + 2_000 || last > ended - 10_000).map(({ threadId, root, last }) => ({ threadId, root, since: Math.max(last - 60_000, Date.now() - MAX_AGE_MS) }))
}

export async function catchUpEndedRuns(bot: CatchUp): Promise<void> {
  const { roots } = bot.store.getState()
  const open = Object.entries(roots).flatMap(([threadId, root]) => {
    const run = openRun(sessionEventsFile({ dataDir: bot.dataDir, threadId }), root)
    return run ? [{ threadId, root, since: run.startedAt, folded: run.folded }] : []
  })
  let active: Record<string, unknown> | Error = new Error('not asked')
  for (let attempt = 0; attempt < 30; attempt++) {
    active = await oc(bot, 'session.active', (client) => client.session.active())
    if (!(active instanceof Error)) break
    await sleep(2_000)
  }
  if (active instanceof Error) return void logger.warn(`runs that ended while the bot was down not checked: ${active.message}`)
  const unsure = await unsureRuns(bot, new Set(open.map((one) => one.threadId)))
  for (const { threadId, root, since, folded } of [...open, ...unsure.map((one) => ({ ...one, folded: null }))]) {
    if (root in active) continue
    const list = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: root, order: 'desc', limit: 50 }))
    if (list instanceof Error) {
      logger.warn(`thread ${threadId}: messages of a run that ended while the bot was down not read: ${list.message}`)
      continue
    }
    const messages = [...list.data].reverse()
    const late = messages.flatMap((message): Extract<SessionMessageInfo, { type: 'assistant' }>[] =>
      message.type !== 'assistant' || (message.time.completed ?? message.time.created) < since || !message.content.some((part) => part.type === 'text' && part.text.trim()) ? [] : [message])
    if (!late.length) continue
    const chat = await chatOf(bot, threadId, since)
    if (chat === null && !folded) continue
    const texts = late.flatMap((message) => message.content.flatMap((part) => (part.type === 'text' && part.text.trim() ? [{ message, part }] : [])))
    const unread = (message: (typeof late)[number]) => !chat || message.time.created < chat.from
    const recorded = (id: string, text: string) => (folded ? folded.has(`${id} ${key(text)}`) : true)
    const missingOf = (said: typeof texts) => {
      const absent = chat && notIn(chat.text, said.map(({ part }) => part.text))
      return new Set(said.filter(({ message, part }, index) => (!absent || absent.has(index)) && (!unread(message) || !recorded(message.id, part.text))).map(({ part }) => part))
    }
    let missing = missingOf(texts)
    if (!missing.size) continue
    const ours = copyOf(bot, threadId) === 'own' ? await runsShown(bot, { sessionId: root, threadId, messages }) : null
    if (ours) missing = missingOf(texts.filter(({ message }) => ours[messages.indexOf(message)]))
    const missed = late.flatMap((message): SessionMessageInfo[] => {
      const content = message.content.filter((part) => part.type === 'text' && missing.has(part))
      return content.length ? [{ ...message, content } as SessionMessageInfo] : []
    })
    if (!missed.length) continue
    logger.log(`thread ${threadId}: a run ended while the bot was down; posting ${missed.length} message(s) of its text`)
    bot.eventLoop.dispatch(threadId, { type: 'kimaki.replay', messages: missed, note: asSubtext('This run ended while Kimaki was offline: its last text is above.') })
  }
}
