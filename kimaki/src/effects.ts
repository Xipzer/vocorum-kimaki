import { answerNonce } from './answer-nonce.ts'
import type { MirroredPrompt } from './queue.ts'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
  DiscordAPIError,
  ComponentType,
  MessageFlags,
  Routes,
  type APIMessageTopLevelComponent,
  type Client,
  type MessageCreateOptions,
  type SendableChannels,
} from 'discord.js'

import { DISCORD_MEDIA_URL, embedFlags, formatFooter, SILENT_MESSAGE_FLAGS, type ModelRef, type UiMessage } from './format-parts.ts'
import { shownEffects, type Copy } from './discord-copy.ts'
import { createThinkingLines } from './thinking-status.ts'
import { createLogger } from './logger.ts'
import { copiedEcho, echoPayloads, formatEcho, isCaptionlessUpload } from './queue.ts'
import { ASK_KEY, QUEUE_KEY, isKept, isLine, noLongerQueued, type QueueLines } from './queue-lines.ts'
import { markdownPayloads, segmentPayloads, type DiscordPayload } from './markdown/components.ts'
import { DISCORD_TEXT_LIMIT, renderMarkdown } from './markdown/render-markdown.ts'
import { DiscordError } from './errors.ts'
import type { Effect, UploadFile } from './thread-reducer.ts'

const logger = createLogger('EFFECTS')

const TYPING_REFRESH_MS = 7_000
const FOOTER_MODEL_TIMEOUT_MS = 2_000
const execFileAsync = promisify(execFile)

async function gitBranch(directory: string): Promise<string | null> {
  const result = await execFileAsync('git', ['branch', '--show-current'], { cwd: directory, timeout: 5_000 }).catch(() => null)
  return result?.stdout.trim() || null
}

async function readDefaultBranch(directory: string): Promise<string | null> {
  const git = (args: string[]) => execFileAsync('git', args, { cwd: directory, timeout: 5_000 }).then((r) => r.stdout.trim(), () => '')
  const remoteHead = await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (remoteHead) return remoteHead.replace(/^origin\//, '')
  // No origin/HEAD (repo never cloned, or no remote): fall back to a local main or master.
  const local = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'])
  return local.split('\n')[0] || null
}

// Directory -> default branch, read once per process: it almost never changes.
const defaultBranches = new Map<string, Promise<string | null>>()

function defaultBranch(directory: string): Promise<string | null> {
  const cached = defaultBranches.get(directory)
  if (cached) return cached
  const lookup = readDefaultBranch(directory)
  defaultBranches.set(directory, lookup)
  return lookup
}

// Project folder and default agent of a channel, read when a footer is posted. null: not a project channel.
export type FooterDefaults = (channelId: string) => Promise<Error | null | { projectDirectory: string; defaultAgent: string | null }>
type FooterModelLimit = (input: { directory: string; model: ModelRef; signal: AbortSignal }) => Promise<Error | number | null>

async function footerText({ effect, footerDefaults, footerModelLimit }: { effect: Extract<Effect, { type: 'footer' }>; footerDefaults: FooterDefaults; footerModelLimit: FooterModelLimit }): Promise<string> {
  const { channelId, directory, model, contextTokens, contextLimit } = effect
  // An earlier catalog read may have failed or missed the model that ran this turn.
  const [branch, mainBranch, defaults, limit] = await Promise.all([
    gitBranch(directory),
    defaultBranch(directory),
    footerDefaults(channelId),
    contextTokens > 0 && contextLimit === null ? footerModelLimit({ directory, model, signal: AbortSignal.timeout(FOOTER_MODEL_TIMEOUT_MS) }) : contextLimit,
  ])
  if (defaults instanceof Error) logger.warn(`footer defaults of channel ${channelId} failed`, defaults)
  if (limit instanceof Error) logger.warn(`footer model limit for ${model.providerID}/${model.id} failed`, limit)
  const known = defaults instanceof Error ? null : defaults
  return formatFooter({
    ...effect,
    contextLimit: limit instanceof Error ? null : limit,
    projectDirectory: known?.projectDirectory ?? null,
    branch,
    defaultBranch: mainBranch,
    defaultAgent: known?.defaultAgent ?? null,
  })
}

// post() adds the notification flags to the payload's own flag.
type PostOptions = Omit<MessageCreateOptions, 'flags'> & { flags?: MessageFlags.IsComponentsV2 }

type ThreadWorker = {
  queue: Effect[]
  drained: Promise<void>
  running: boolean
  typing: ReturnType<typeof setInterval> | null
  // Bumped by dispose(): effects taken before it are dropped.
  generation: number
  // Prompt key -> IDs of its posted messages, until edited. The only
  // Discord facts kept in memory (spec 6.3 #4).
  prompts: Map<string, readonly string[]>
}

function markdownMessages({ text, blankLineBefore }: { text: string; blankLineBefore: boolean }, textLimit: number): DiscordPayload[] {
  const segments = renderMarkdown(text, { limit: textLimit - 1 })
  const [first, ...rest] = segments
  if (!blankLineBefore || first?.kind !== 'text') return segmentPayloads(segments)
  return segmentPayloads([{ kind: 'text', markdown: `\n${first.markdown}` }, ...rest])
}

// Discord takes at most 10 files and 25 MiB per message request; the margin
// leaves room for the multipart envelope. A file over the per-file limit
// (20 MiB unless boosted) is sent alone and Discord's error goes back.
// https://docs.discord.com/developers/resources/message#create-message
const MAX_FILES_PER_MESSAGE = 10
const MAX_UPLOAD_REQUEST_BYTES = 24 * 1024 * 1024

export const HUB_UPLOAD_LIMITS = { files: Number.POSITIVE_INFINITY, bytes: 60 * 1024 * 1024 }

export function uploadBatches(files: readonly UploadFile[], limits = { files: MAX_FILES_PER_MESSAGE, bytes: MAX_UPLOAD_REQUEST_BYTES }): UploadFile[][] {
  const batches: Array<{ files: UploadFile[]; bytes: number }> = []
  for (const file of files) {
    const last = batches.at(-1)
    // audio goes alone in a plain message, see isAudio
    const joinable = last && !isAudio(file.name) && !isAudio(last.files[0]!.name)
    if (joinable && last.files.length < limits.files && last.bytes + file.size <= limits.bytes) {
      last.files.push(file)
      last.bytes += file.size
    } else {
      batches.push({ files: [file], bytes: file.size })
    }
  }
  return batches.map((batch) => batch.files)
}

// Components V2 have no audio player: Media Gallery takes only images and
// videos, and a File component shows audio as a download card. Only a plain
// attachment gets Discord's inline player, so each audio file is sent alone
// in a message without IS_COMPONENTS_V2.
// https://docs.discord.com/developers/components/reference#media-gallery
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac'])

function isAudio(name: string): boolean {
  return AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase())
}

// Media Gallery takes images and videos; everything else is a File component.
const GALLERY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.mov'])

// Plain `files` let the Discord client group images into a mosaic apart from
// other files. Components V2 place each file explicitly, so the thread shows
// them in argument order. With several files each gallery or file gets a
// numbered label, so the user and the agent can point at "file 3".
// Discord's viewer swipes only inside one Media Gallery, so consecutive images
// and videos share one gallery. A batch has at most 10 files, the gallery limit.
// https://docs.discord.com/developers/components/reference#media-gallery
function uploadMessage({ files, first, numbered }: { files: readonly UploadFile[]; first: number; numbered: boolean }) {
  const used = new Set<string>()
  const entries = files.map((file, index) => {
    const number = first + index
    // attachment:// needs a unique name Discord keeps as is.
    const safe = file.name.replace(/[^\w.-]/g, '_') || 'file'
    const name = used.has(safe) ? `${number}-${safe}` : safe
    used.add(name)
    return { file, number, name, gallery: GALLERY_EXTENSIONS.has(path.extname(name).toLowerCase()) }
  })
  const groups: Array<typeof entries> = []
  for (const entry of entries) {
    const last = groups.at(-1)
    if (entry.gallery && last?.[0]!.gallery) last.push(entry)
    else groups.push([entry])
  }
  const components = groups.flatMap((group): APIMessageTopLevelComponent[] => {
    const media = group.map((entry) => ({ url: `attachment://${entry.name}` }))
    const body: APIMessageTopLevelComponent = group[0]!.gallery
      ? { type: ComponentType.MediaGallery, items: media.map((item) => ({ media: item })) }
      : { type: ComponentType.File, file: media[0]! }
    if (!numbered) return [body]
    const label = group.map((entry) => `${entry.number}. \`${entry.file.name}\``).join(' · ')
    return [{ type: ComponentType.TextDisplay, content: `-# ${label}` }, body]
  })
  return { files: entries.map((entry) => ({ attachment: entry.file.path, name: entry.name })), components, flags: MessageFlags.IsComponentsV2 | SILENT_MESSAGE_FLAGS }
}

// Components V2 messages come back with an empty `attachments` list: Discord
// resolves each attachment:// URL inside the components instead, in upload order.
function mediaUrls(components: readonly APIMessageTopLevelComponent[]): string[] {
  return components.flatMap((component) => {
    if (component.type === ComponentType.MediaGallery) return component.items.map((item) => item.media.url)
    if (component.type === ComponentType.File) return [component.file.url]
    return []
  })
}

// Effects that will never run: an upload still waits for its answer.
function drop(effects: readonly Effect[]) {
  for (const effect of effects) {
    if (effect.type === 'attachments') effect.settle(new DiscordError({ operation: 'upload (the thread no longer shows a session)' }))
  }
}

const SEND_RETRY_WAITS_MS = [2_000, 5_000, 10_000]
const EDIT_RETRY_WAITS_MS = [2_000, 10_000, 60_000, 300_000]
const refused = (error: Error) => error instanceof DiscordAPIError && error.status < 500
export function neverLeft(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? ((error as { cause?: NodeJS.ErrnoException }).cause?.code ?? '')
  return /^(UND_ERR_CONNECT_TIMEOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/.test(code) || /Connect Timeout Error|getaddrinfo (ENOTFOUND|EAI_AGAIN)/.test(error.message)
}

export type MarkViewed = (input: { sessionId: string; idle: number }) => Promise<Error | void>
// A posted message of a btw answer: a Discord reply to it continues that btw session.
export type RecordBtwMessage = (input: { messageId: string; sessionId: string }) => Promise<Error | void>

export type MirrorPrompt = (threadId: string, prompt: MirroredPrompt) => Promise<boolean>

export function createEffectsRunner({ discord, markViewed, recordBtwMessage, footerDefaults, footerModelLimit, mirrorPrompt, textLimit = DISCORD_TEXT_LIMIT, copyOf = () => 'all', runOurs = () => true, stopRun = async () => undefined, queueLines, outboxSent = async () => true, sourceOf = () => null }: {
  sourceOf?: (sessionId: string, threadId: string) => string | null
  queueLines?: QueueLines
  outboxSent?: (threadId: string) => Promise<boolean>
  stopRun?: (sessionId: string) => Promise<Error | void>
  copyOf?: (threadId: string) => Copy
  runOurs?: (threadId: string) => boolean
 discord: Client; markViewed: MarkViewed; recordBtwMessage: RecordBtwMessage; footerDefaults: FooterDefaults; footerModelLimit: FooterModelLimit; mirrorPrompt?: MirrorPrompt; textLimit?: number }) {
  const workers = new Map<string, ThreadWorker>()
  const silenced = new Set<string>()
  const echoes = new Map<string, { threadId: string; ids: string[]; label: string; files: MirroredPrompt['files'] }>()
  // After stop(): no more sends or typing, even from effects already queued.
  const lifecycle = { closed: false }

  async function renameThread(threadId: string, title: string) {
    const name = title.replace(/\s+/g, ' ').trim().slice(0, 100)
    const channel = name ? await discord.channels.fetch(threadId).catch(() => null) : null
    if (!channel?.isThread() || channel.name === name || lifecycle.closed) return
    const renamed = await discord.rest.patch(Routes.channel(threadId), { body: { name }, signal: AbortSignal.timeout(20_000) }).catch((cause: Error) => cause)
    if (renamed instanceof Error) logger.warn(`thread ${threadId} was not renamed to "${name}"`, renamed)
    else logger.log(`thread ${threadId} renamed to "${name}" after its session`)
  }

  const thinking = new Map<string, ReturnType<typeof createThinkingLines>>()
  function thinkingLines(threadId: string) {
    const existing = thinking.get(threadId)
    if (existing) return existing
    const created = createThinkingLines({
      queueTick: (key) => run(threadId, [{ type: 'thinking', key, phase: 'tick', headline: '' }]),
      post: async (message) => {
        const id = await post({ threadId, options: { content: message.content, components: [] }, notify: false })
        await refreshTyping(threadId)
        return id
      },
      edit: async (messageId, message) => {
        const channel = await sendableChannel(threadId)
        if (!channel || lifecycle.closed) return false
        return channel.messages.edit(messageId, { content: message.content, flags: MessageFlags.SuppressEmbeds }).then(
          () => true,
          (e: Error) => {
            logger.warn(`thinking line ${messageId} stopped: edit failed`, e)
            return false
          },
        )
      },
      remove: async (messageId) => {
        const channel = await sendableChannel(threadId)
        if (!channel || lifecycle.closed) return
        await channel.messages.delete(messageId).catch((e: Error) => logger.warn(`deleting thinking line ${messageId} failed`, e))
      },
    })
    thinking.set(threadId, created)
    return created
  }

  function worker(threadId: string): ThreadWorker {
    const existing = workers.get(threadId)
    if (existing) return existing
    const created: ThreadWorker = { queue: [], drained: Promise.resolve(), running: false, typing: null, generation: 0, prompts: new Map() }
    workers.set(threadId, created)
    return created
  }

  async function findLines(threadId: string) {
    const lost = [...(queueLines?.of(threadId) ?? [])].flatMap(([key, ids]) => (isKept(key) && !ids.length && !workers.get(threadId)?.prompts.has(key) ? [key] : []))
    if (!lost.length || !(await outboxSent(threadId))) return
    const channel = await sendableChannel(threadId)
    const messages = await channel?.messages.fetch({ limit: 100, cache: false }).catch((error: Error) => logger.warn(`lines of waiting prompts in thread ${threadId} not looked for`, error))
    if (!messages) return
    const known = new Set([...queueLines!.of(threadId).values(), ...(workers.get(threadId)?.prompts.values() ?? [])].flat())
    const own = [...messages.values()].reverse().filter((message) => message.author.id === discord.user?.id && !known.has(message.id))
    for (const key of lost.filter((one) => one.startsWith(ASK_KEY))) {
      const card = own.find((message) => JSON.stringify(message.components.map((one) => one.toJSON())).includes(`:${key.slice(ASK_KEY.length)}`))
      if (card) queueLines!.keep(threadId, key, [card.id])
      else queueLines!.forget(threadId, key)
      lost.splice(lost.indexOf(key), 1)
    }
    const lines = own.filter((message) => isLine(message.content))
    const answered = (key: string) => lines.findIndex(({ reference }) => reference?.messageId && key.includes(reference.messageId))
    for (const at of [answered, () => lines.findIndex(({ reference }) => !reference?.messageId)]) {
      for (const key of [...lost]) {
        const [line] = lines.splice(at(key) >>> 0, 1)
        if (!line) continue
        queueLines!.keep(threadId, key, [line.id])
        lost.splice(lost.indexOf(key), 1)
      }
    }
    for (const key of lost) queueLines!.forget(threadId, key)
  }

  async function sendableChannel(threadId: string) {
    const channel = await discord.channels.fetch(threadId).catch((e: Error) => e)
    if (channel instanceof Error || !channel?.isSendable()) {
      logger.warn(`thread ${threadId} is not sendable`, ...(channel instanceof Error ? [channel] : []))
      return null
    }
    return channel
  }

  async function pulseTyping(threadId: string) {
    if (lifecycle.closed) return
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return
    await channel.sendTyping().catch((e: Error) => logger.warn(`typing failed in ${threadId}`, e))
  }

  function stopTyping(threadId: string) {
    const thread = workers.get(threadId)
    if (!thread?.typing) return
    clearInterval(thread.typing)
    thread.typing = null
  }

  async function post({ threadId, options: given, notify, mentions = true, from }: { threadId: string; options: PostOptions; notify: boolean; mentions?: boolean; from?: string }) {
    if (lifecycle.closed) return null
    const source = from ? sourceOf(from, threadId) : null
    const options = source ? { ...given, content: `${given.content ?? ''}\n${source}` } : given
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return null
    const flags = (options.flags ?? 0) | embedFlags(options.content) | (notify ? 0 : MessageFlags.SuppressNotifications)
    // Replies never ping their author: the footer is what notifies.
    const send = () => channel.send({ ...options, flags, allowedMentions: { parse: mentions ? ['users'] : [], repliedUser: false } }).catch((e: Error) => e)
    let sent = await send()
    for (const wait of SEND_RETRY_WAITS_MS) {
      if (!(sent instanceof Error) || !neverLeft(sent) || lifecycle.closed) break
      logger.warn(`send in ${threadId} did not leave the machine, trying again in ${wait / 1000}s`, sent)
      await sleep(wait, undefined, { ref: false })
      sent = await send()
    }
    if (!(sent instanceof Error)) return sent.id
    logger.error(`send failed in ${threadId}`, sent)
    return null
  }

  // Unlike post(), the error goes back to the agent that uploaded.
  async function postFiles(threadId: string, files: readonly UploadFile[], signal?: AbortSignal): Promise<Error | string[]> {
    let first = 1
    const urls: string[] = []
    for (const batch of uploadBatches(files, textLimit > DISCORD_TEXT_LIMIT ? HUB_UPLOAD_LIMITS : undefined)) {
      if (lifecycle.closed) return new DiscordError({ operation: 'upload (bot stopped)' })
      if (signal?.aborted) return new DiscordError({ operation: 'upload (stopped: the command that asked for it ended first)' })
      const channel = await sendableChannel(threadId)
      if (!channel) return new DiscordError({ operation: `upload to thread ${threadId}` })
      const audio = batch.length === 1 && isAudio(batch[0]!.name) ? batch[0]! : null
      const message = audio
        ? {
            ...(files.length > 1 && { content: `-# ${first}. \`${audio.name}\`` }),
            files: [{ attachment: audio.path, name: audio.name.replace(/[^\w.-]/g, '_') || 'audio' }],
            flags: SILENT_MESSAGE_FLAGS,
          }
        : uploadMessage({ files: batch, first, numbered: files.length > 1 })
      const sent = await channel
        .send({ ...message, allowedMentions: { parse: [] } })
        .catch((cause: Error) => new DiscordError({ operation: `upload of ${batch.map((file) => file.name).join(', ')} (${cause.message})`, cause }))
      if (sent instanceof Error) return sent
      if (audio) urls.push(...sent.attachments.map((attachment) => attachment.url))
      else urls.push(...mediaUrls(sent.components.map((component) => component.toJSON())))
      first += batch.length
    }
    return urls
  }

  async function edit(threadId: string, { messageId, message }: { messageId: string; message: UiMessage | null }): Promise<boolean> {
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return false
    const done = await (message
      ? channel.messages.edit(messageId, { content: message.content, components: [...message.components], flags: DISCORD_MEDIA_URL.test(message.content) ? [] : MessageFlags.SuppressEmbeds })
      : channel.messages.delete(messageId)
    ).catch((e: Error) => e)
    if (!(done instanceof Error)) return true
    logger.warn(`${message ? 'edit' : 'delete'} of ${messageId} failed`, done)
    return refused(done)
  }

  async function endButtons(threadId: string, messageId: string) {
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return
    const message = await channel.messages.fetch(messageId).catch((e: Error) => e)
    if (message instanceof Error || (message.content && message.components.length === 0)) return
    await (message.content ? message.edit({ components: [] }) : message.delete()).catch((e: Error) => logger.warn(`ending the buttons of ${messageId} failed`, e))
  }

  async function editAgain(threadId: string, change: { messageId: string; message: UiMessage | null }): Promise<boolean> {
    for (const wait of EDIT_RETRY_WAITS_MS) {
      await sleep(wait, undefined, { ref: false })
      if (lifecycle.closed) return false
      if (await edit(threadId, change)) return true
    }
    return false
  }

  // A bot message ends the typing indicator in the Discord UI.
  async function refreshTyping(threadId: string) {
    if (worker(threadId).typing) await pulseTyping(threadId)
  }

  async function keepBtw(messageId: string | null, sessionId: string | undefined) {
    const recorded = messageId && sessionId ? await recordBtwMessage({ messageId, sessionId }) : undefined
    if (recorded instanceof Error) logger.warn(`btw message ${messageId} of ${sessionId} not recorded`, recorded)
  }

  // Every effect but bot lines, which drain() merges and posts itself.
  async function runOne(threadId: string, effect: Exclude<Effect, { type: 'send' | 'footer' }>) {
    const thread = worker(threadId)
    if (effect.type === 'attachments') {
      effect.settle(effect.signal?.aborted ? new DiscordError({ operation: 'upload (not posted: the command that asked for it ended first)' }) : await postFiles(threadId, effect.files, effect.signal))
      return
    }
    if (effect.type === 'rename') {
      void renameThread(threadId, effect.name)
      return
    }
    if (effect.type === 'stop-run') {
      if (Date.now() - effect.at > 120_000) return
      void stopRun(effect.sessionId).then((error) => {
        if (error) logger.warn(`stopping the waiting run of ${effect.sessionId} failed`, error)
        else logger.log(`run of ${effect.sessionId} stopped: out of credit and the next try is far off`)
      })
      return
    }
    if (effect.type === 'viewed') {
      // Not awaited: a slow OpenCode call must not hold back Discord output.
      void markViewed(effect).then((error) => {
        if (error) logger.warn(`marking ${effect.sessionId} as viewed failed`, error)
      })
      return
    }
    if (effect.type === 'typing') {
      if (!effect.on) {
        stopTyping(threadId)
        return
      }
      if (thread.typing || lifecycle.closed) return
      thread.typing = setInterval(() => void pulseTyping(threadId), TYPING_REFRESH_MS)
      await pulseTyping(threadId)
      return
    }
    if (effect.type === 'thinking') {
      await thinkingLines(threadId).apply(effect)
      return
    }
    if (effect.type === 'edit') {
      if (effect.once && !thread.prompts.get(effect.once)?.length) return
      const line = isKept(effect.key)
      if (line && !thread.prompts.has(effect.key)) await findLines(threadId)
      const ids = thread.prompts.get(effect.key) ?? (line ? queueLines?.of(threadId).get(effect.key) : undefined) ?? []
      thread.prompts.delete(effect.key)
      if (effect.ends && !effect.remove) {
        for (const id of ids) if (id) await endButtons(threadId, id)
        if (line) queueLines?.forget(threadId, effect.key)
        return
      }
      const fallback = (textLimit > DISCORD_TEXT_LIMIT && effect.hubFallback) || effect.fallback
      if (ids.length === 0 && fallback) {
        for (const payload of echoPayloads(fallback, textLimit)) await post({ threadId, options: payload, notify: false, mentions: false, from: effect.from })
        await refreshTyping(threadId)
        return
      }
      if (lifecycle.closed) return
      const late: Array<Promise<boolean>> = []
      for (const [index, messageId] of [...ids.entries()].reverse()) {
        if (!messageId) continue
        const one = effect.messages[index] ?? effect.messages[effect.messages.length - 1]
        const message = one && index === 0 && effect.hubContent && textLimit > DISCORD_TEXT_LIMIT ? { ...one, content: effect.hubContent } : one
        const change = effect.remove ? { messageId, message: null } : message && { messageId, message }
        if (change && !(await edit(threadId, change))) late.push(editAgain(threadId, change))
      }
      if (lifecycle.closed) return
      if (line && ids.length > 0) {
        if (late.length === 0) queueLines?.forget(threadId, effect.key)
        else void Promise.all(late).then((done) => { if (done.every(Boolean)) queueLines?.forget(threadId, effect.key) })
      }
      if (effect.reply === undefined) return
      // A key from before a restart: the reply still marks the moment, without a reference.
      const replyTo = effect.replyTo ?? ids.find(Boolean)
      await post({ threadId, options: { content: effect.reply, ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }) }, notify: false })
      await refreshTyping(threadId)
      return
    }
    if (effect.type === 'queue-now') {
      await findLines(threadId)
      const left = [...(queueLines?.of(threadId) ?? [])].filter(([key]) => key.startsWith(QUEUE_KEY) && !effect.keys.includes(key) && !thread.prompts.has(key))
      const channel = left.length > 0 ? await sendableChannel(threadId) : null
      if (lifecycle.closed || !channel) return
      for (const [key, ids] of left) {
        let right = true
        for (const id of ids) {
          const message = await channel.messages.fetch(id).catch((e: Error) => e)
          if (message instanceof Error) {
            right = refused(message) && right
            continue
          }
          const content = noLongerQueued(message.content)
          if (content !== message.content) right = (await edit(threadId, { messageId: id, message: { content, components: [] } })) && right
        }
        if (right) queueLines?.forget(threadId, key)
      }
      return
    }
    if (effect.type === 'show') {
      const ids: string[] = []
      if (isKept(effect.key)) queueLines?.keep(threadId, effect.key, [])
      for (const [index, message] of effect.messages.entries()) {
        const replyTo = index === 0 ? effect.replyTo : null
        const last = index === effect.messages.length - 1
        const content = last && effect.ifLost && ids.includes('') ? `${message.content}\n${effect.ifLost}` : message.content
        const id = await post({
          threadId,
          options: {
            content: index === 0 && effect.hubContent && textLimit > DISCORD_TEXT_LIMIT ? effect.hubContent : content,
            components: [...message.components],
            ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }),
          },
          notify: effect.notify && (last || !effect.quiet),
          mentions: !effect.echo,
          from: index === 0 ? effect.from : undefined,
        })
        ids.push(id ?? '')
      }
      if (!ids.some(Boolean)) ids.length = 0
      thread.prompts.set(effect.key, ids)
      if (ids.length > 0 && isKept(effect.key)) queueLines?.keep(threadId, effect.key, ids)
      else if (isKept(effect.key)) queueLines?.forget(threadId, effect.key)
      await refreshTyping(threadId)
      return
    }
    for (const [index, payload] of markdownMessages(effect, textLimit).entries()) {
      const replyTo = index === 0 ? effect.replyTo : null
      // A btw has no footer to notify: its answer does.
      const id = await post({ threadId, options: { ...payload, ...(effect.answers && { nonce: answerNonce(effect.answers) }), ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }) }, notify: Boolean(effect.btw) })
      // Awaited: a reply the user sends right after the answer must find the binding.
      await keepBtw(id, effect.btw)
    }
    await refreshTyping(threadId)
  }

  // Runs the effects queued so far in order. Adjacent bot lines (sends and
  // footers) become one message while the joined text fits.
  async function runBatch(threadId: string, batch: readonly Effect[]) {
    const thread = worker(threadId)
    const generation = thread.generation
    const live = () => thread.generation === generation
    // A merged message notifies when any of its lines does. Echoes and
    // bot lines never merge, so an echo never pings and a bot line can.
    // Lines with Discord media only merge with each other: their message
    // shows embeds, so other links merged in would unfurl too.
    let lines: { text: string; notify: boolean; mentions: boolean; media: boolean } | null = null
    const flush = async () => {
      const pending = lines
      lines = null
      if (pending === null || !live()) return
      await post({ threadId, options: { content: pending.text }, notify: pending.notify, mentions: pending.mentions })
      await refreshTyping(threadId)
    }
    for (const [index, effect] of batch.entries()) {
      if (!live()) return drop(batch.slice(index))
      if (effect.type !== 'send' && effect.type !== 'footer') {
        await flush()
        if (!live()) return drop(batch.slice(index))
        await runOne(threadId, effect)
        continue
      }
      if (effect.type === 'send' && effect.mirror) {
        await flush()
        if (mirrorPrompt && (await mirrorPrompt(threadId, effect.mirror))) {
          await keepBtw(effect.mirror.messageId, effect.btw)
          continue
        }
        if (!effect.text || (mirrorPrompt && isCaptionlessUpload(effect.mirror))) continue
        const ids: string[] = []
        for (const payload of echoPayloads(effect.text, textLimit)) {
          const id = await post({ threadId, options: payload, notify: false, mentions: false, from: effect.from })
          if (id) ids.push(id)
          await keepBtw(id, effect.btw)
        }
        echoes.set(effect.mirror.messageId, { threadId, ids, label: effect.mirror.label, files: effect.mirror.files })
        if (echoes.size > 500) echoes.delete(echoes.keys().next().value!)
        await refreshTyping(threadId)
        continue
      }
      const text = effect.type === 'send' ? effect.text : await footerText({ effect, footerDefaults, footerModelLimit })
      const notify = effect.notify === true
      const echo = effect.type === 'send' && effect.echo === true
      const mentions = !echo
      const from = effect.type === 'send' && effect.from && sourceOf(effect.from, threadId) ? effect.from : undefined
      if (from || text.length > textLimit) {
        await flush()
        for (const payload of echo ? echoPayloads(text, textLimit) : markdownPayloads(text, textLimit)) {
          if (!live()) return drop(batch.slice(index + 1))
          await post({ threadId, options: payload, notify, mentions, from })
        }
        await refreshTyping(threadId)
        continue
      }
      const media = DISCORD_MEDIA_URL.test(text)
      const joined: string | null = lines === null ? null : `${lines.text}\n${text}`
      if (lines !== null && joined !== null && lines.mentions === mentions && lines.media === media && joined.length <= textLimit) {
        lines = { text: joined, notify: lines.notify || notify, mentions, media }
        continue
      }
      await flush()
      lines = { text, notify, mentions, media }
    }
    await flush()
  }

  async function drain(threadId: string) {
    const thread = worker(threadId)
    if (thread.running) return
    thread.running = true
    while (thread.queue.length > 0) await runBatch(threadId, thread.queue.splice(0))
    thread.running = false
  }

  function run(threadId: string, effects: Effect[], away?: ReadonlySet<Effect>): void {
    if (effects.length === 0) return
    if (lifecycle.closed) return drop(effects)
    const copy = copyOf(threadId)
    const shown = shownEffects(copy, effects, away ?? new Set(copy === 'own' && !runOurs(threadId) ? effects : []))
    drop(effects.filter((effect) => !shown.includes(effect)))
    if (copy !== 'none') silenced.delete(threadId)
    else if (!silenced.has(threadId)) {
      logger.log(`thread ${threadId}: the Discord copy is off, nothing is posted there`)
      silenced.add(threadId)
    }
    if (shown.length === 0) return
    const thread = worker(threadId)
    thread.queue.push(...shown)
    if (!thread.running) thread.drained = drain(threadId)
  }

  return {
    run,
    findLines,
    posted: async (threadId: string): Promise<void> => workers.get(threadId)?.drained,
    async editEcho(messageId: string, text: string | null): Promise<boolean> {
      const echo = echoes.get(messageId)
      if (!echo) return false
      if (text !== null && copyOf(echo.threadId) !== 'all') return true
      const channel = await sendableChannel(echo.threadId)
      if (!channel || lifecycle.closed) return false
      const [first, ...rest] = echo.ids
      if (text === null || !first) {
        for (const id of echo.ids) await channel.messages.delete(id).catch(() => undefined)
        echoes.delete(messageId)
        return true
      }
      const payload = echoPayloads(copiedEcho({ ...echo, text }) ?? formatEcho({ username: echo.label, text }), textLimit)[0]
      await channel.messages.edit(first, { content: payload && 'content' in payload ? payload.content : '' }).catch((e: Error) => logger.warn(`edit echo ${first}`, e))
      for (const id of rest) await channel.messages.delete(id).catch(() => undefined)
      echo.ids = [first]
      return true
    },
    // The thread no longer shows a session: drop what is pending and stop typing.
    dispose(threadId: string): void {
      const thread = workers.get(threadId)
      if (!thread) return
      drop(thread.queue.splice(0))
      thread.generation++
      for (const key of queueLines?.of(threadId).keys() ?? []) queueLines?.forget(threadId, key)
      thread.prompts.clear()
      thinking.get(threadId)?.clear()
      stopTyping(threadId)
    },
    stop(): void {
      lifecycle.closed = true
      for (const [threadId, thread] of workers) {
        drop(thread.queue.splice(0))
        stopTyping(threadId)
      }
      for (const lines of thinking.values()) lines.clear()
    },
  }
}

export type EffectsRunner = ReturnType<typeof createEffectsRunner>
