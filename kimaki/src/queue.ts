import type { JsonValue, SessionInboxInfo, SessionMessageInfo, V2Event } from '@opencode/client'
import { current, isDraft, type Draft } from 'immer'

import type { Bot } from './bot.ts'
import { peerRoutineEcho } from './held-routine.ts'
import { closedCode } from './apostrophes.ts'
import { asSubtext, textOnly } from './format-parts.ts'
import { filesNamed, record, storedParts } from './merged-prompt.ts'
import { saidHere, typedHere } from './run-origin.ts'
import { stripTurnContext } from './system-prompt.ts'
import { MERGED, QUEUE_KEY, REMOVED, wasRead } from './queue-lines.ts'
import { markdownPayloads, type DiscordPayload } from './markdown/components.ts'
import { BLANK_QUOTE_LINE, DISCORD_TEXT_LIMIT } from './markdown/render-markdown.ts'
import type { Emit, ThreadView } from './thread-reducer.ts'
import { attachmentName, readVoiceNote, sourceId, type VoiceNote } from './voice-note.ts'

// A root inbox user item not delivered yet, in inbox order.
export type PendingInput = {
  inboxID: string
  // 'queue' items wait for the end of the run and have a position.
  delivery: 'steer' | 'queue'
  text: string
  username: string | null
  // Discord message the prompt came from (the ack replies to it).
  messageId: string | null
  // Every answer text of its run replies to this message. Only in a coordinator channel:
  // a thread holds one conversation, so turns need no extra delimiter there.
  // Not for acked items: their "Queued message sent" reply marks the start.
  replyTo: string | null
  // An ack was posted; only acked items get an echo when they start.
  acked: boolean
  // Line from the prompt metadata (scheduled runs) or for prompts sent outside Discord; shown on delivery even without an ack.
  echo: string | null
  mirror?: MirroredPrompt
  voiceNote?: VoiceNote
  replaced?: string
  added?: boolean
  parts?: { id: string; messageId?: string; text: string; at: number }[]
  echoParts?: string
  away?: true
  sent?: string
  question?: string
  fromSession?: string
  source?: { thread: string; machine?: string }
}

export type MirroredFile = { name: string; path: string; id?: string; contentType?: string }
export type MirroredPrompt = { messageId: string; userId: string; username: string; label: string; text: string; files: MirroredFile[]; voiceNote?: VoiceNote }

export function isCaptionlessUpload(prompt: MirroredPrompt): boolean {
  return !prompt.voiceNote && !prompt.text.trim() && prompt.files.length > 0
}

function copyOnReceipt(prompt?: MirroredPrompt): boolean {
  return !!prompt && (!!prompt.voiceNote || isCaptionlessUpload(prompt))
}

export function queuedItems(view: Pick<ThreadView, 'inbox'>): readonly PendingInput[] {
  return view.inbox.filter((item) => item.delivery === 'queue')
}

export function waitingItems(view: Pick<ThreadView, 'inbox'>): readonly PendingInput[] {
  return [...view.inbox.filter((item) => item.delivery === 'steer' && item.added), ...queuedItems(view)]
}

export const FYI = 'kimaki-fyi'
export const wasAdded = (metadata: unknown): boolean => record(record(metadata)['discord'])['added'] === true

function ackKey(inboxID: string): string {
  return `${QUEUE_KEY}${inboxID}`
}

// CLI and scheduled prompts carry a UUID, not a Discord message to reply to.
export function discordMessageId(messageId: string): string | null {
  return /^\d+$/.test(messageId) ? messageId : null
}

const HOUR_MS = 60 * 60_000
export const sentSince = (messageId: string): number | null => (/^\d{17,20}$/.test(messageId) ? Number(BigInt(messageId) >> 22n) + 1_420_070_400_000 - HOUR_MS : null)

export function originOf(metadata: unknown): Pick<PendingInput, 'sent' | 'question' | 'fromSession' | 'source'> {
  const sender = record(record(metadata)['sender'])
  const { kind, question, clicked, sessionId } = sender, { thread, machine } = record(sender['source'])
  return { ...(Object.keys(sender).length > 0 && { sent: clicked === true ? 'click' : typeof kind === 'string' ? kind : 'terminal' }), ...(typeof question === 'string' && { question }),
    ...(kind === 'agent' && typeof sessionId === 'string' && { fromSession: sessionId }), ...(typeof thread === 'string' && { source: { thread, ...(typeof machine === 'string' && { machine }) } }) }
}

export function promptFields(input: Parameters<typeof shownFields>[0]) {
  return { ...shownFields(input), ...originOf(input.payload.metadata) }
}

function shownFields({ payload, channelId, home = null }: { payload: { text: string; metadata?: { readonly [key: string]: JsonValue } }; channelId: string; home?: string | null }) {
  const discord = payload.metadata?.['discord']
  const stored = storedParts(payload.metadata)?.map((part) => ({ id: part.id, ...(part.messageId && { messageId: part.messageId }), text: payload.text.slice(part.start, part.end), at: part.at }))
  // Sent outside Discord (TUI, other clients): echo it like V1 external sync did.
  if (!discord || typeof discord !== 'object' || Array.isArray(discord)) {
    const text = stripTurnContext(payload.text)
    return { external: true, text, username: null, messageId: null, replyTo: null, echo: text.trim() ? formatEcho({ username: 'user', text }) : null, mirror: undefined, ...(stored && { parts: stored }) }
  }
  const voiceNote = readVoiceNote(discord['voiceNote'])
  const said = typeof discord['said'] === 'string' ? discord['said'] : stripTurnContext(payload.text)
  const text = voiceNote?.transcript ?? (discord['captionless'] === true ? '' : said)
  const from = discord['home']
  if (home && typeof from === 'string' && from !== home) {
    const name = typeof discord['username'] === 'string' ? discord['username'] : 'user'
    const who = `${name} (${from})`
    const [rawId, userId] = [discord['messageId'], discord['userId']]
    const attached = Array.isArray(discord['attachments']) ? discord['attachments'] : []
    const files = attached.flatMap((file): MirroredFile[] => {
      if (!file || typeof file !== 'object' || Array.isArray(file) || typeof file['name'] !== 'string' || typeof file['path'] !== 'string' || !file['path']) return []
      const id = file['id'], mime = file['contentType']
      return [{ name: file['name'], path: file['path'], ...(typeof id === 'string' && sourceId.test(id) && { id }), ...(typeof mime === 'string' && { contentType: mime }) }]
    })
    const mirror = typeof rawId === 'string' && sourceId.test(rawId) && typeof userId === 'string' ? { messageId: rawId, userId, username: name, label: who, text, files, ...(voiceNote && { voiceNote }) } : undefined
    const sender = payload.metadata?.['sender']
    if (sender && typeof sender === 'object' && !Array.isArray(sender) && sender['clicked'] === true) {
      return { external: true, text, username: who, messageId: null, replyTo: null, echo: null, mirror: undefined }
    }
    const own = typeof discord['echo'] === 'string' ? discord['echo'] : null
    const parts = typeof discord['echoParts'] === 'string' ? discord['echoParts'] : null
    return { external: true, text, username: who, messageId: null, replyTo: null, echo: own ?? copiedEcho({ label: who, text, files }), mirror: own ? undefined : mirror, ...(own && parts && { echoParts: parts }), ...(stored && { parts: stored }) }
  }
  const username = discord['username']
  const raw = discord['messageId']
  const echo = discord['echo']
  const parts = discord['echoParts']
  const messageId = typeof raw === 'string' ? discordMessageId(raw) : null
  return {
    external: false,
    ...(stored && { parts: stored }),
    ...(voiceNote && { voiceNote }),
    ...(discord['added'] === true && { added: true }),
    text,
    username: typeof username === 'string' ? username : null,
    messageId,
    // A coordinator prompt's conversation is the project channel itself.
    replyTo: discord['threadId'] === channelId ? messageId : null,
    // Shown when a prompt without a Discord message is taken (wake, scheduled run).
    echo: typeof echo === 'string' ? echo : null,
    mirror: undefined,
    ...(typeof echo === 'string' && typeof parts === 'string' && { echoParts: parts }),
  }
}

export function replayPeerMedia(message: Pick<Extract<SessionMessageInfo, { type: 'user' }>, 'text' | 'metadata'>, peer: { threadId: string; home: string }) {
  const origin = message.metadata?.['discord']
  if (!origin || typeof origin !== 'object' || Array.isArray(origin) || origin['threadId'] !== peer.threadId) return null
  const fields = promptFields({ payload: message, channelId: peer.threadId, home: peer.home })
  return fields.mirror && copyOnReceipt(fields.mirror) ? { type: 'send' as const, text: fields.echo ?? '', echo: true, mirror: fields.mirror } : null
}

export const PRE_RUN_HEAD = '\n\n## Pre-run command output\n\n'

function echoLine({ username, text }: { username: string | null; text: string }): string {
  if (username?.startsWith('routine #')) text = text.split(PRE_RUN_HEAD)[0]!
  // Block markdown only renders at the start of a line, so it goes below the prefix.
  const separator = BLOCK_MARKDOWN_START.test(text) ? '\n' : ' '
  return `» **${username ?? 'queued'}:**${separator}${text}`
}

// Headings, quotes, lists, code fences, rules, tables and subtext.
const BLOCK_MARKDOWN_START = /^ {0,3}(#{1,6}(\s|$)|-#\s|>|[-*+]\s|\d{1,9}[.)]\s|```|~~~|-{3,}\s*$|\|)/
const CODE_FENCE = /^ {0,3}(```|~~~)/

// Every prompt the bot posts (CLI, routines, TUI, voice, slash commands) is
// subtext, so it reads apart from model output. A long one becomes several messages (effects.ts).
export function formatEcho(input: { username: string | null; text: string }): string {
  return subtext(echoLine(input))
}

export function copiedEcho({ label, text, files }: Pick<MirroredPrompt, 'label' | 'text' | 'files'>): string | null {
  const named = files.length > 0 ? filesNamed(files.map(({ name }) => ({ name: attachmentName(name) }))) : ''
  const shown = [text.trim() && (named ? closedCode(text) : text), named].filter(Boolean).join('\n')
  return shown ? formatEcho({ username: label, text: shown }) : null
}

export function echoPayloads(echo: string, limit = DISCORD_TEXT_LIMIT): DiscordPayload[] {
  return markdownPayloads(echo, limit).map((payload) => ('content' in payload ? { content: subtext(payload.content.trim()) } : payload))
}

// A slash command reply stands in for the user message: one Discord message, long text is cut.
export function formatEchoReply(input: { username: string | null; text: string }): string {
  return cut(formatEcho(input), DISCORD_TEXT_LIMIT)
}

// Every non-empty line gets `-# `. Subtext only renders inline markdown: code
// blocks stay as they are, headings become bold, other block markers show as text.
function subtext(text: string): string {
  let fenced = false
  return text
    .split('\n')
    .flatMap((line) => {
      if (CODE_FENCE.test(line)) fenced = !fenced
      else if (!fenced && (line.trim() === '' || BLANK_QUOTE_LINE.test(line))) return []
      else if (!fenced && !line.startsWith('-# ')) return [asSubtext(line.replace(HEADING, '**$1**'))]
      return [line]
    })
    .join('\n')
}

const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*$/

function cut(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

// One line per removed prompt in formatCleared.
const CLEARED_PREVIEW_CHARS = 120

export function formatCleared({ status, texts, unseen = 0 }: { status: string; texts: readonly string[]; unseen?: number }): string {
  const previews = texts.map((text) => asSubtext(`» ${cut(text.replace(/\s+/g, ' ').trim(), CLEARED_PREVIEW_CHARS) || 'a message without words'}`))
  if (unseen > 0) previews.unshift(asSubtext(`${unseen} from Vocorum, not shown here`))
  return cut([asSubtext(status), ...previews].join('\n'), DISCORD_TEXT_LIMIT)
}

// The ack of a prompt with a Discord message replies to it. Without one (CLI,
// routines, TUI) the ack itself shows the prompt, and its status line below.
function ackContent(item: PendingInput, status: string | null, limit = DISCORD_TEXT_LIMIT): string {
  if (item.messageId) return asSubtext(status ?? '')
  const line = status ? `\n${asSubtext(status)}` : ''
  return `${cut(subtext(item.echo ?? echoLine(item)), limit - line.length)}${line}`
}

export function hubEcho(item: Pick<PendingInput, 'echo' | 'echoParts'>): string | undefined {
  return item.echoParts && item.echo ? subtext(`» ${item.echo}\n${item.echoParts}`) : undefined
}
function hubAck(item: PendingInput, status: string | null): { hubContent?: string } {
  const echo = item.messageId ? undefined : hubEcho(item)
  const whole = echo ? `${echo}${status ? `\n${asSubtext(status)}` : ''}` : ackContent(item, status, Infinity)
  return whole === ackContent(item, status) ? {} : { hubContent: whole }
}

type Slice = { draft: Draft<ThreadView>; emit: Emit }

function closeAck({ draft, emit }: Slice, item: PendingInput, status: string) {
  const remove = status === MERGED && item.echoParts !== undefined
  const only = wasRead(status) && !item.messageId ? { fallback: `${item.echo ?? formatEcho(item)}\n${asSubtext(status)}`, hubFallback: hubAck(item, status).hubContent } : undefined
  if (item.acked) emit({ type: 'edit', key: ackKey(item.inboxID), messages: [textOnly(ackContent(item, status))], ...hubAck(item, status), ...(remove && { remove }), ...(only && { fallback: only.fallback, ...(only.hubFallback && { hubFallback: only.hubFallback }), ...(item.fromSession && { from: item.fromSession }) }) }, saidHere(draft, item))
}

// An acked item starts running. The user message (or the ack without one)
// already shows the prompt: a reply to it marks where it runs, instead of a
// second copy. Also in a coordinator, where the answer may post no text (IDLE).
function markStarted({ draft, emit }: Slice, item: PendingInput) {
  const ack = textOnly(ackContent(item, item.messageId ? 'Queued' : null))
  const fallback = item.messageId ? undefined : item.echo ?? formatEcho(item)
  const hubFallback = item.messageId ? undefined : hubEcho(item)
  emit({ type: 'edit', key: ackKey(item.inboxID), messages: [ack], reply: asSubtext('Queued message sent'), replyTo: item.messageId, ...(fallback && { fallback }), ...(item.fromSession && { from: item.fromSession }), ...hubAck(item, item.messageId ? 'Queued' : null), ...(hubFallback && { hubFallback }) }, saidHere(draft, item))
}

// Removes the item from the inbox; returns it when it was still queued.
function takeQueued({ draft }: Slice, inboxID: string): PendingInput | null {
  const item = draft.inbox.find((candidate) => candidate.inboxID === inboxID)
  draft.inbox = draft.inbox.filter((candidate) => candidate.inboxID !== inboxID)
  return item?.delivery === 'queue' ? { ...item } : null
}

// Root inbox.enqueued. `busy` is the thread busy state before this event.
export function enqueueInput(
  slice: Slice & { data: Extract<V2Event, { type: 'session.inbox.enqueued' }>['data']; busy: boolean },
) {
  const { draft, emit, data, busy } = slice
  const { item, inboxID } = data
  if (item.type !== 'user' || draft.inbox.some((candidate) => candidate.inboxID === inboxID)) return
  const { external, ...fields } = promptFields({ payload: item.payload, channelId: draft.channelId, home: draft.home })
  // The expanded prompt of a command Kimaki ran: the queue echo shows the typed command, never the template.
  const command = external ? draft.commandPending : null
  if (external) draft.commandPending = null
  const meta = command ? { ...fields, ...command } : fields
  // Idle with nothing pending: OpenCode runs it at once, like a normal message.
  const peerMedia = copyOnReceipt(meta.mirror)
  const acked = !peerMedia && item.delivery === 'queue' && (busy || draft.inbox.length > 0)
  const away = !command && !typedHere(item.payload.metadata, draft)
  const pending: PendingInput = { inboxID, delivery: item.delivery, ...meta, acked, ...(away && { away }) }
  const ours = saidHere(draft, pending)
  draft.inbox.push(pending)
  if (item.delivery !== 'queue' || peerMedia) {
    if (record(record(item.payload.metadata)['discord'])['stands'] === true) return
    if (meta.echoParts) {
      emit({ type: 'show', key: `handed:${inboxID}`, messages: [textOnly(ackContent(pending, null))], replyTo: null, notify: false, echo: true, ...hubAck(pending, null) }, ours)
      draft.lastKind = null
      return
    }
    if (!meta.echo && !peerMedia) return
    emit({ type: 'send', text: meta.echo ?? '', echo: true, ...(meta.mirror && { mirror: meta.mirror }), ...(meta.fromSession && { from: meta.fromSession }) }, ours)
    draft.lastKind = null
    return
  }
  if (!acked) return
  const position = queuedItems(draft).length
  const remove = meta.messageId ? 'Delete the original message to remove it, or use' : 'Remove it with'
  const ack = textOnly(ackContent(pending, `Queued at position ${position}. ${remove} /clear-queue position:${position}`))
  emit({ type: 'show', key: ackKey(inboxID), messages: [ack], replyTo: meta.messageId, notify: false, echo: true, ...(pending.fromSession && !pending.messageId && { from: pending.fromSession }), ...hubAck(pending, `Queued at position ${position}. ${remove} /clear-queue position:${position}`) }, ours)
}

export function deliverQueued(slice: Slice & { inboxID: string }) {
  const item = takeQueued(slice, slice.inboxID)
  if (!item || copyOnReceipt(item.mirror) || (!item.acked && !item.echo)) return
  slice.draft.lastKind = null
  if (item.acked) return markStarted(slice, item)
  const mirror = item.mirror && isDraft(item.mirror) ? current(item.mirror) : item.mirror
  slice.emit({ type: 'send', text: item.echo ?? formatEcho(item), echo: true, ...(mirror && { mirror }), ...(item.fromSession && { from: item.fromSession }) }, saidHere(slice.draft, item))
}

export function cancelQueued(slice: Slice & { inboxID: string }) {
  const item = takeQueued(slice, slice.inboxID)
  if (item) closeAck(slice, item, item.replaced ?? REMOVED)
}

export function replacingQueued({ draft }: Slice, { inboxIDs, status }: { inboxIDs: readonly string[]; status: string }) {
  for (const item of draft.inbox) if (inboxIDs.includes(item.inboxID)) item.replaced = status
}

// Promoted to steer: it leaves the queue and runs at the next step, without an echo.
export function promoteQueued(slice: Slice & { inboxID: string }) {
  const item = slice.draft.inbox.find((candidate) => candidate.inboxID === slice.inboxID)
  if (item?.delivery !== 'queue') return
  if (item.acked) markStarted(slice, { ...item })
  item.delivery = 'steer'
}

// After a (re)connect: the inbox as OpenCode has it now. Items this view does
// not know were queued while the bot was away; their acks, if any, are from
// an older process, so they count as acked for the echo.
export function hydrateQueue(slice: Slice & { inbox: readonly SessionInboxInfo[]; importedPeer?: string }) {
  const { draft, inbox } = slice
  const users = inbox.filter((item) => item.type === 'user')
  const pending = new Set(users.map((item) => item.id))
  for (const item of queuedItems(draft)) {
    if (!pending.has(item.inboxID)) closeAck(slice, { ...item }, 'No longer queued')
  }
  const known = new Map(draft.inbox.map((item) => [item.inboxID, { ...item }]))
  draft.inbox = users.map((item): PendingInput => {
    const existing = known.get(item.id)
    if (existing?.delivery === item.delivery) return existing
    if (existing?.delivery === 'queue' && item.delivery === 'steer') {
      if (existing.acked) markStarted(slice, existing)
      return { ...existing, delivery: 'steer' }
    }
    const { external: _external, ...fields } = promptFields({ payload: item.payload, channelId: draft.channelId, home: draft.home })
    const away = !typedHere(item.payload.metadata, draft) && { away: true as const }
    const receipt = slice.importedPeer && peerRoutineEcho(item, slice.importedPeer, draft.home)
    if (receipt) slice.emit({ type: 'send', text: receipt, echo: true }, !away)
    if (copyOnReceipt(fields.mirror)) {
      slice.emit({ type: 'send', text: fields.echo ?? '', echo: true, mirror: fields.mirror }, !away)
      return { inboxID: item.id, delivery: item.delivery, ...fields, ...away, acked: false }
    }
    return { inboxID: item.id, delivery: item.delivery, ...fields, ...away, acked: item.delivery === 'queue' }
  })
  slice.emit({ type: 'queue-now', keys: draft.inbox.map((item) => ackKey(item.inboxID)) })
}
