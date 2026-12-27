import { oc, type Bot } from './bot.ts'
import { showsRun } from './discord-copy.ts'
import { createLogger } from './logger.ts'
import { cameFrom, oursNow } from './run-origin.ts'

const logger = createLogger('UNANSWERED')
const AFTER_START_MS = 2 * 60_000
const WINDOW_MS = 24 * 60 * 60_000
const PARALLEL = 8

export type Unanswered = { threadId: string; sessionId: string; at: number; why: 'no answer' | 'failed';  away?: true }

export async function unansweredThreads(bot: Pick<Bot, 'store' | 'opencode'> & Partial<Pick<Bot, 'home'>>, { since }: { since: number }): Promise<Unanswered[]> {
  const { roots, threads } = bot.store.getState()
  const rows = Object.entries(roots)
  const found: Unanswered[] = []
  for (let start = 0; start < rows.length; start += PARALLEL) {
    await Promise.all(rows.slice(start, start + PARALLEL).map(async ([threadId, sessionId]) => {
      const view = threads[threadId]
      if (view?.turn) return
      const info = await oc(bot as Bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
      if (info instanceof Error || info.time.updated < since) return
      const last = await oc(bot as Bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, order: 'desc', limit: 1 }))
      const message = last instanceof Error ? undefined : last.data[0]
      if (!message || message.time.created < since) return
      const ours = message.type === 'user' ? cameFrom(message.metadata, { threadId, home: bot.home ?? null }) : !view || oursNow(view)
      const row = { threadId, sessionId, at: message.time.created, ...(!ours && { away: true as const }) }
      if (message.type === 'user') found.push({ ...row, why: 'no answer' })
      else if (view?.failure) found.push({ ...row, why: 'failed' })
    }))
  }
  return found.sort((a, b) => a.at - b.at)
}

export function reportText(rows: readonly Unanswered[], startedAt: number): string {
  const time = (ms: number) => new Date(ms).toISOString().slice(11, 16)
  return [
    `After the restart at ${time(startedAt)} UTC, ${rows.length} thread${rows.length === 1 ? '' : 's'} wait for an answer:`,
    ...rows.slice(0, 40).map((row) => `- <#${row.threadId}>: ${row.why === 'failed' ? 'the run failed' : 'last message unanswered'}, ${time(row.at)} UTC`),
    ...(rows.length > 40 ? [`- and ${rows.length - 40} more (kimaki unanswered)`] : []),
  ].join('\n')
}

export function startRestartReport(bot: Bot, { afterMs = AFTER_START_MS, threadId = process.env['KIMAKI_RESTART_REPORT_THREAD'] }: { afterMs?: number; threadId?: string } = {}): () => void {
  const startedAt = Date.now()
  const timer = setTimeout(() => {
    void (async () => {
      const rows = (await unansweredThreads(bot, { since: startedAt - WINDOW_MS })).filter((row) => showsRun(bot, row.threadId, !row.away))
      logger.log(`after the restart: ${rows.length} thread(s) wait for an answer${rows.length ? `: ${rows.map((row) => row.threadId).join(', ')}` : ''}`)
      if (!rows.length || !threadId) return
      const channel = await bot.discord.channels.fetch(threadId).catch(() => null)
      if (!channel?.isSendable()) return void logger.warn('restart report thread not found or not writable')
      await channel.send({ content: reportText(rows, startedAt), allowedMentions: { parse: [] } }).catch((error: Error) => logger.warn(`restart report not sent: ${error.message}`))
    })()
  }, afterMs)
  timer.unref()
  return () => clearTimeout(timer)
}
