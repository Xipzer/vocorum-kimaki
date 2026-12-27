import type { Attachment, Message } from 'discord.js'

import { oc, rootSession, type Bot, type PromptFile } from './bot.ts'
import { asSubtext } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { mergedPrompt, NO_CAPTION, promptParts, record, storedParts, type PromptPart } from './merged-prompt.ts'
import { splitPromptFiles } from './prompt.ts'
import { replacing } from './mirror.ts'
import { changeQueue, resubmission, type Source, type Submission } from './queue-plan.ts'
import { wasAdded } from './queue.ts'
import { parseTextMessage, stripQueueSuffix } from './routes.ts'
import { attachmentsBlock } from './system-prompt.ts'

const logger = createLogger('QUEUE')
const NEWEST = 20

type Revise = (part: PromptPart) => Promise<PromptPart | null | Error>

export function unanswered(bot: Bot, threadId: string): boolean {
  const view = bot.store.getState().threads[threadId]
  return !!view && (view.inbox.length > 0 || view.turn !== null)
}

const uploads = (files: PromptPart['carried']) => files.map(({ uri, name }) => ({ uri, ...(name && { name }) }))

function correction(sessionId: string, { messageId, metadata, part, next }: { messageId: string; metadata: unknown; part: PromptPart; next: PromptPart | null }): Submission {
  const files = next && next.carried !== part.carried ? next : null
  let text = `The person ${next ? 'edited' : 'deleted'} message ${messageId} after you had taken it. ${next ? 'It now says:\n\n' : 'Leave out what it asked for.'}`
  const start = text.length
  text += next?.text ?? ''
  const end = text.length
  if (files && files.files.length > 0) text += `\n${attachmentsBlock(files.files).trimEnd()}`
  if (next) text += '\n\nGo by this instead of what it said before.'
  const { voiceNote: _voiceNote, captionless: _captionless, echoParts: _echoParts, interrupted: _interrupted, added: _added, dismissedButtons: _dismissedButtons, talk: _talk, replied: _replied, ...discord } = record(record(metadata)['discord'])
  const { text: _text, carried: _carried, ...stored } = next ?? part
  return {
    sessionID: sessionId, id: `msg_correction_${messageId}_${Date.now()}`, text, delivery: 'steer', files: uploads(files?.carried ?? []),
    metadata: {
      discord: { ...discord, messageId, attachments: [], echo: asSubtext(`The agent had already taken this message, so it got your ${next ? 'edit' : 'delete'} as a correction.`) },
      corrects: { ...stored, start, end },
    },
  } as Submission
}

function rewritten(item: Source, { messageId, part, next }: { messageId: string; part: PromptPart; next: PromptPart | null }): Submission | null {
  const again = resubmission(item)
  const metadata = record(item.payload.metadata)
  if (metadata['corrects']) return correction(item.sessionID, { messageId, metadata, part, next })
  if (storedParts(metadata)) {
    const left = promptParts(item).length - (next ? 0 : 1)
    return left > 0 ? { ...mergedPrompt(item.sessionID, again.id, [item], (parts) => parts.flatMap((p) => (p.messageId !== messageId ? [p] : next ? [next] : []))), delivery: item.delivery } : null
  }
  if (!next) return null
  const { captionless: _captionless, voiceNote, ...discord } = record(metadata['discord'])
  const wordless = next.text === NO_CAPTION
  return {
    ...again, text: wordless && next.carried.length > 0 ? '' : next.text, files: uploads(next.carried),
    metadata: { ...metadata, discord: { ...discord, attachments: next.files, ...(wordless && next.carried.length === 0 && { captionless: true }), ...(voiceNote ? { voiceNote: { ...record(voiceNote), transcript: next.text } } : {}) } },
  } as Submission
}

async function change(bot: Bot, { threadId, messageId, revise, started }: { threadId: string; messageId: string; revise: Revise; started: (metadata: unknown) => boolean }) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  let [waits, begun] = [false, false]
  const result = await bot.features.queues.whileMoving(threadId, () => changeQueue(bot, sessionId, async (waiting) => {
    for (const item of waiting) {
      const part = promptParts(item).find((candidate) => candidate.messageId === messageId)
      if (!part) continue
      waits = true
      const next = await revise(part)
      if (next instanceof Error) return next
      if (next === part) return null
      const change = { messageId, metadata: item.payload.metadata, part, next }
      const again = rewritten(item, change)
      const late = next || storedParts(item.payload.metadata) ? correction(sessionId, change) : null
      await replacing(bot, { threadId, inboxIDs: [item.id], status: next ? 'Edited' : again ? 'One message deleted' : 'Removed from queue' })
      begun = true
      return { replacements: [{ old: item.id, ...(again && { next: again }), ...(late && { late }) }] }
    }
    return null
  }))
  if (result instanceof Error) {
    if (!begun) return result
    logger.warn(`change of message ${messageId} in thread ${threadId} is tried again`, result)
    return
  }
  if (waits || !bot.store.getState().threads[threadId]?.turn) return
  const page = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, type: 'user', order: 'desc', limit: NEWEST }))
  if (page instanceof Error) return page
  for (const message of page.data) {
    if (message.type !== 'user') continue
    const part = promptParts({ id: message.id, time: message.time, payload: message }).find((candidate) => candidate.messageId === messageId)
    if (!part) {
      const { corrects, discord } = record(message.metadata)
      if (!corrects && !record(discord)['interrupted'] && !wasAdded(message.metadata)) return
      continue
    }
    if (!started(message.metadata)) return
    const next = await revise(part)
    if (next instanceof Error) return next
    if (next === part) return
    const told = await oc(bot, 'session.prompt', (client) => client.session.prompt(correction(sessionId, { messageId, metadata: message.metadata, part, next })))
    return told instanceof Error ? told : undefined
  }
}

export function editPrompt(bot: Bot, { message, before, voice, waited, save }: {
  message: Message
  before: string | null
  voice: Attachment | undefined
  waited: boolean
  save: (attachments: readonly Attachment[]) => Promise<PromptFile[] | Error>
}) {
  const attachments = [...message.attachments.values()].filter((attachment) => attachment !== voice)
  const route = voice ? null : parseTextMessage({ content: message.content })
  const words = route?.kind === 'queue' || route?.kind === 'steer' ? route.text : stripQueueSuffix(message.content.trim()).text
  if (!words && (voice || attachments.length === 0)) return
  return change(bot, {
    threadId: message.channelId,
    messageId: message.id,
    started: (metadata) => waited || wasAdded(metadata) || storedParts(metadata) !== null,
    async revise(part) {
      const beside = voice && before?.trim()
      const said = beside && part.text.startsWith(`${beside}\n`) ? part.text.slice(beside.length) : ''
      const sameFiles = attachments.length === part.files.length && attachments.every((attachment, index) => attachment.name === part.files[index]!.name)
      if (sameFiles && `${words}${said}` === (part.text === NO_CAPTION ? '' : part.text)) return part
      const text = `${words}${said}` || NO_CAPTION
      if (sameFiles) return { ...part, text }
      const saved = await save(attachments)
      if (saved instanceof Error) return saved
      const { attached, attachments: files, sizes } = await splitPromptFiles(saved, bot.peerDataDirs.length > 0)
      return { ...part, text, files, carried: attached.map((file, index) => ({ ...file, bytes: sizes[index]! })) }
    },
  })
}

export function deletePrompt(bot: Bot, { threadId, messageId }: { threadId: string; messageId: string }) {
  return change(bot, { threadId, messageId, started: () => false, revise: async () => null })
}
