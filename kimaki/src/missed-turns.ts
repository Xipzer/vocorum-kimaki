import fs from 'node:fs'

import { oc, type Bot } from './bot.ts'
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

export function openRun(file: string, root: string): { startedAt: number; folded: Set<string> } | null {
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

export async function catchUpEndedRuns(bot: Pick<Bot, 'store' | 'opencode' | 'eventLoop' | 'dataDir' | 'discord' | 'hubGateway' | 'home'>): Promise<void> {
  const { roots } = bot.store.getState()
  const open = Object.entries(roots).flatMap(([threadId, root]) => {
    const run = openRun(sessionEventsFile({ dataDir: bot.dataDir, threadId }), root)
    return run ? [{ threadId, root, run }] : []
  })
  if (!open.length) return
  let active: Record<string, unknown> | Error = new Error('not asked')
  for (let attempt = 0; attempt < 30; attempt++) {
    active = await oc(bot, 'session.active', (client) => client.session.active())
    if (!(active instanceof Error)) break
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
  if (active instanceof Error) return void logger.warn(`runs that ended while the bot was down not checked: ${active.message}`)
  for (const { threadId, root, run } of open) {
    if (root in active) continue
    const list = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: root, order: 'desc', limit: 50 }))
    if (list instanceof Error) {
      logger.warn(`thread ${threadId}: messages of a run that ended while the bot was down not read: ${list.message}`)
      continue
    }
    const messages = [...list.data].reverse()
    const ours = copyOf(bot, threadId) === 'own' ? await runsShown(bot, { sessionId: root, threadId, messages }) : null
    const missed = messages.flatMap((message, index): SessionMessageInfo[] => {
      if (message.type !== 'assistant' || message.time.created < run.startedAt || (ours && !ours[index])) return []
      const content = message.content.filter((part) => part.type === 'text' && part.text.trim() && !run.folded.has(`${message.id} ${key(part.text)}`))
      return content.length ? [{ ...message, content } as SessionMessageInfo] : []
    })
    if (!missed.length) continue
    logger.log(`thread ${threadId}: a run ended while the bot was down; posting ${missed.length} message(s) of its text`)
    bot.eventLoop.dispatch(threadId, { type: 'kimaki.replay', messages: missed, note: asSubtext('This run ended while Kimaki was offline: its last text is above.') })
  }
}
