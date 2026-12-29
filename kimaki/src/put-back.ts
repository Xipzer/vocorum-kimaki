import crypto from 'node:crypto'
import { MessageFlags, Routes, type ButtonInteraction, type Message } from 'discord.js'

import { fetchConversation, rootSession, type Bot } from './bot.ts'
import { action, actionsWith, saveAction } from './delivery-store.ts'
import { ConfigError, DiscordError } from './errors.ts'
import { button, buttonRow, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { firstId, NO_CAPTION, personOf, promptParts, record } from './merged-prompt.ts'
import { formatCleared } from './queue.ts'
import { createQueueLines, QUEUE_KEY, REMOVED } from './queue-lines.ts'
import { changeQueue, resubmission, type Source, type Submission } from './queue-plan.ts'

const logger = createLogger('QUEUE')
const ROW = 'cleared:'
export const PUT_BACK_PREFIX = 'queue-back:'
const KEPT_MS = 24 * 60 * 60_000

type Kept = { old: string; next: Submission; lines?: string[]; person: boolean }
type Row = { at: number; threadId: string; sessionId: string; items: Kept[]; line?: { channelId: string; messageId: string; content: string } }
export type Cleared = { cleared: string[]; unseen?: number; back?: string }

const rowOf = (bot: Pick<Bot, 'dataDir'>, id: string) => {
  const row = action<Row>(bot, ROW + id)
  return row && Date.now() - row.at < KEPT_MS ? row : null
}

export function keepCleared(bot: Bot, { threadId, sessionId, items }: { threadId: string; sessionId: string; items: readonly Source[] }): string | undefined {
  const kept = items.filter((item) => typeof record(item.payload.metadata?.['sender'])['question'] !== 'string')
  if (kept.length === 0) return
  const id = crypto.randomBytes(6).toString('hex'), lines = createQueueLines(bot).of(threadId)
  saveAction(bot, ROW + id, { at: Date.now(), threadId, sessionId, items: kept.map((item) => ({ old: item.id, next: resubmission(item), lines: lines.get(QUEUE_KEY + item.id) ?? [], person: personOf(item) !== null })) } satisfies Row)
  return id
}

const PICTURE = /\.(png|jpe?g|gif|webp|heic|heif|avif|bmp|svg)$/i
export function heldIn(item: Source): string {
  const files = promptParts(item).flatMap((part) => part.files), pictures = files.filter(({ name }) => PICTURE.test(name)).length, others = files.filter(({ name }) => !PICTURE.test(name))
  return [
    ...(record(record(item.payload.metadata)['discord'])['voiceNote'] ? ['a voice message'] : []),
    ...(pictures > 0 ? [pictures === 1 ? 'a picture' : `${pictures} pictures`] : []),
    ...(others.length > 2 ? [`${others.length} files`] : others.map(({ name }) => name)),
  ].join(', ') || 'a message without words'
}
export const saidIn = (item: Source, text: string) => (text.trim() && text !== NO_CAPTION ? text : heldIn(item))

export function clearedLine(bot: Bot, { stopped, result }: { stopped: boolean; result: Cleared }) {
  const count = result.cleared.length + (result.unseen ?? 0), messages = `${count} queued message${count === 1 ? '' : 's'}`
  const status = stopped ? `Request **aborted**${count > 0 ? `, cleared ${messages}` : ''}` : count > 0 ? `Cleared ${messages}` : 'No queued messages'
  const row = result.back ? rowOf(bot, result.back) : null
  return {
    content: formatCleared({ status, texts: result.cleared, unseen: result.unseen }),
    allowedMentions: { parse: [] },
    ...(row && { components: [buttonRow([button({ customId: PUT_BACK_PREFIX + result.back, label: row.items.length === 1 ? 'Send it now' : 'Send them now' })])] }),
  }
}

export function lineIs(bot: Bot, result: Cleared, message: Pick<Message, 'id' | 'channelId' | 'content'>) {
  const row = result.back ? rowOf(bot, result.back) : null
  if (row) saveAction(bot, ROW + result.back, { ...row, line: { channelId: message.channelId, messageId: message.id, content: message.content } } satisfies Row)
}

export async function tellCleared(bot: Bot, { threadId, stopped, result }: { threadId: string; stopped: boolean; result: Cleared }): Promise<Error | void> {
  if (!result.back || !rowOf(bot, result.back)?.items.some((item) => item.person)) return
  const conversation = await fetchConversation(bot, threadId)
  if (conversation instanceof Error) return conversation
  const sent = await conversation.send({ ...clearedLine(bot, { stopped, result }), flags: SILENT_MESSAGE_FLAGS }).catch((cause) => new DiscordError({ operation: 'say what was cleared', cause }))
  if (sent instanceof Error) return sent
  lineIs(bot, result, sent)
}

async function withoutButton(bot: Bot, { line }: Pick<Row, 'line'>, note?: string) {
  if (!line) return
  const body = { components: [], ...(note && { content: line.content.replace(/$/m, note) }) }
  await bot.discord.rest.patch(Routes.channelMessage(line.channelId, line.messageId), { body }).catch((error: Error) => logger.warn(`button of ${line.messageId}`, error))
}

const messageOf = (next: Submission) => record(record(next.metadata)['discord'])['messageId']
async function withoutRemoved(bot: Bot, row: Row) {
  for (const { next, lines = [] } of row.items) {
    for (const known of lines) await bot.discord.rest.delete(Routes.channelMessage(row.threadId, known)).catch(() => undefined)
    const his = messageOf(next)
    if (typeof his !== 'string') continue
    const after = await bot.discord.rest.get(Routes.channelMessages(row.threadId), { query: new URLSearchParams({ after: his, limit: '50' }) }).catch(() => [])
    for (const message of (Array.isArray(after) ? after : []).map(record)) {
      if (record(message['message_reference'])['message_id'] !== his || message['content'] !== `-# ${REMOVED}` || record(message['author'])['id'] !== bot.discord.user?.id) continue
      await bot.discord.rest.delete(Routes.channelMessage(row.threadId, String(message['id']))).catch(() => undefined)
    }
  }
}

export async function putBack(bot: Bot, id: string): Promise<Error | number> {
  const row = rowOf(bot, id)
  if (!row) return 0
  const sessionId = rootSession(bot, row.threadId)
  if (sessionId instanceof Error) return sessionId
  if (sessionId !== row.sessionId) return new ConfigError({ reason: 'This thread has another session since, so the messages can not go back. Send them again' })
  let begun = false
  const sent = await bot.features.queues.whileMoving(row.threadId, () => changeQueue<never>(bot, sessionId, async () => {
    if (!rowOf(bot, id)) return null
    begun = true
    const now = Date.now()
    for (const { next } of row.items) {
      const messageId = messageOf(next)
      if (typeof messageId === 'string') bot.features.queues.cameBack(row.threadId, messageId)
    }
    return { row: ROW + id, replacements: row.items.map(({ old, next }) => ({ old, next: { ...next, id: `${firstId(next.id)}_f${now}` } })) }
  }))
  if (sent instanceof Error && (!begun || rowOf(bot, id))) return sent
  if (!begun) return 0
  if (sent instanceof Error) logger.warn(`what was cleared in thread ${row.threadId} goes back at the next try`, sent)
  else logger.log(`${sent.length} cleared messages back in thread ${row.threadId}`)
  await withoutButton(bot, row, sent instanceof Error || sent.length > 0 ? ', then sent again' : ', which the agent had read already')
  await withoutRemoved(bot, row)
  return row.items.length
}

async function press(bot: Bot, interaction: ButtonInteraction) {
  if (!bot.store.getState().roots[interaction.channelId]) return
  await interaction.deferUpdate().catch(() => undefined)
  const id = interaction.customId.slice(PUT_BACK_PREFIX.length), known = rowOf(bot, id)
  if (!known) return void (await interaction.editReply({ components: [] }).catch(() => undefined))
  const sent = await putBack(bot, id)
  if (!(sent instanceof Error)) return
  logger.warn(`put back in ${interaction.channelId}`, sent)
  await interaction.followUp({ content: `Not sent: ${sent.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
}

export const putBackRoutes: InteractionRoutes = { buttons: { [PUT_BACK_PREFIX]: press } }

export async function forgetCleared(bot: Bot, now = Date.now()) {
  for (const { id, value } of actionsWith<Row>(bot, ROW)) {
    if (now - value.at < KEPT_MS) continue
    saveAction(bot, id)
    await withoutButton(bot, value)
  }
}
export function startForgetCleared(bot: Bot): () => void {
  const timer = setInterval(() => void forgetCleared(bot), 10 * 60_000).unref()
  return () => clearInterval(timer)
}
