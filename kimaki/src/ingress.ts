// Discord ingress (spec 4): gates every messageCreate, parses it into a Route
// and calls actions. Gates, in order: webhooks and our own messages (except
// remote send envelopes), system messages (a thread rename only sets the
// session title), channel ownership (only channels mapped in this
// machine's SQLite), permission (other bots need the Kimaki role).
// Messages of one channel are handled in arrival order, after OpenCode is ready.
//
// Messages sent while the bot was offline are not fetched here: gateway-proxy
// buffers MESSAGE_* and THREAD_* events for a disconnected client (200 max)
// and replays them after the next READY, and discord.js RESUME replays short
// drops. Both arrive as normal messageCreate events. The listener is
// registered before login so the replayed events are not missed.
//
// Attachments become prompt files; voice messages are transcribed into the
// same Route as text. Edits and deletes of queued messages update the queue.
// A Discord reply to a message of a btw (its question, answers, follow-ups)
// continues that btw session instead of the root (btw_messages in SQLite).
//
// A voice message gets one subtext status reply while transcription rounds fail
// ("retrying in 4s"). It is deleted on success, or becomes the error with a Retry
// button (custom id voice_retry:<messageId>) that handles the voice message again.
// A voice message sent while the bot was offline gets no reply: replying
// `retranscribe` to it (or any voice message) handles it again the same way.

import { planNotice } from './plan-notice.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ChannelType,
  Events,
  GuildMember,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
  Routes,
  type Attachment,
  type ButtonInteraction,
  type Guild,
  type Message,
  ButtonStyle,
} from 'discord.js'
import * as errore from 'errore'

import { fetchConversation, isCoordinatorChannel, oc, projectOf, workingDirectory, type Bot, type PromptFile } from './bot.ts'
import { asSubtext, button, buttonRow, formatError, NOTIFY_MESSAGE_FLAGS, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import { resolveTarget, type InteractionRoutes } from './interaction-context.ts'
import { ConfigError, OpenCodeMissingError, OpenCodeV1Error, OpenCodeVersionError } from './errors.ts'
import { createLogger } from './logger.ts'
import { parseInput, sendInput } from './lock-routes.ts'
import { dispatch, send } from './prompt.ts'
import { deletePrompt, editPrompt, unanswered } from './queue-edit.ts'
import { cacheVoiceSource, fanOutToPeers } from './mirror.ts'
import { loadPeerBindings, missingSession } from './peer-bindings.ts'
import { REMOTE_PROMPT_FILE, REMOTE_RESULT_PREFIX, REMOTE_SEND_PREFIX, smallPictureOf } from './remote-send.ts'
import { echoPayloads, formatEcho } from './queue.ts'
import { parseTextMessage, type Route } from './routes.ts'
import { btwOfReply, primaryAgents, startCoordinator, startSession } from './sessions.ts'
import { isVoiceAttachment, notePcm, parseVoiceMessage, transcribe, voiceFailureText, voiceMediaType, VoiceNoteIncompleteError, wavOf, type AttachmentLike, type TranscriptionProject } from './voice.ts'
import { MARKS_MS, placeMarks, readVoiceMarks } from './voice-marks.ts'
import { spelledByHub } from './voice-names.ts'
import { attachmentName, type VoiceNote } from './voice-note.ts'
import { createDeliveries, readStart, withDelivery, type Capture, type Obligation, type Start } from './delivery.ts'
import { pickedModel } from './commands/preference-commands.ts'
import { addressHere, noteOrigin } from './old-files.ts'
import { obligationReceipt, type Receipt } from './obligation.ts'
import { forgetTaken, takeRelay, takenBefore } from './remote-wait.ts'
import { isPost, routePostReply } from './post-relay.ts'
import type { Replied } from './replied.ts'
import { repliedTo } from './thread-reading.ts'
import { copyOf } from './discord-copy.ts'

const logger = createLogger('INGRESS')
const DOWNLOAD_TIMEOUT_MS = 60_000
const VOICE_RETRY_PREFIX = 'voice_retry:'

// Owner, Administrator, Manage Server, or a role named "Kimaki"; with
// --allow-all-users every member. A role named "no-kimaki" always denies.
// Missing member data fails closed.
export async function canUseKimaki(
  bot: Pick<Bot, 'allowAllUsers'>,
  { guild, userId }: { guild: Guild; userId: string },
): Promise<boolean> {
  const member = await guild.members.fetch({ user: userId, force: true }).catch((error: Error) => error)
  if (member instanceof Error) {
    // Still denied, but say why: a REST failure must not look like a missing role.
    logger.warn(`cannot check Kimaki permission of ${userId}`, member)
    return false
  }
  if (!(member instanceof GuildMember)) return false
  return memberCanUseKimaki(bot, member)
}

export function interactionCanUseKimaki(bot: Pick<Bot, 'allowAllUsers'>, { guild, member, userId }: { guild: Guild; member: unknown; userId: string }): Promise<boolean> {
  if (member instanceof GuildMember) return Promise.resolve(memberCanUseKimaki(bot, member))
  return canUseKimaki(bot, { guild, userId })
}

// MESSAGE_CREATE carries the author's current roles: no REST fetch on the hot path.
// Discord omits the member only for webhook and ephemeral messages, which never get here.
function authorCanUseKimaki(bot: Bot, message: Message<true>): Promise<boolean> {
  if (message.member instanceof GuildMember) return Promise.resolve(memberCanUseKimaki(bot, message.member))
  return canUseKimaki(bot, { guild: message.guild, userId: message.author.id })
}

export function memberCanUseKimaki(bot: Pick<Bot, 'allowAllUsers'>, member: GuildMember): boolean {
  const roleNames = member.roles.cache.map((role) => role.name.toLowerCase())
  if (roleNames.includes('no-kimaki')) return false
  // Other bots are opt-in: only the Kimaki role lets them in, never admin rights or --allow-all-users.
  if (member.user.bot) return roleNames.includes('kimaki')
  if (bot.allowAllUsers) return true
  if (member.guild.ownerId === member.id) return true
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true
  return roleNames.includes('kimaki')
}

// Attachments are saved under <dataDir>/attachments/<messageId>/ and sent as
// file:// URIs; OpenCode reads them into the prompt (images are resized there).
export async function saveAttachments({
  dataDir,
  messageId,
  attachments,
  hub,
}: {
  dataDir: string
  messageId: string
  hub: string | null | undefined
  attachments: readonly Attachment[]
}): Promise<AttachmentError | PromptFile[]> {
  if (attachments.length === 0) return []
  const directory = path.join(dataDir, 'attachments', messageId)
  const created = await fs.promises
    .mkdir(directory, { recursive: true })
    .catch((e) => new AttachmentError({ file: directory, cause: e }))
  if (created instanceof Error) return created
  let large = Promise.resolve<unknown>(null)
  const saved = await Promise.all(attachments.map((attachment, index) => {
    const save = () => saveAttachment({ attachment, messageId, hub, file: path.join(directory, `${index}-${path.basename(attachment.name) || 'attachment'}`) })
    return attachment.size > LARGE_BYTES ? (large = large.then(save)) as ReturnType<typeof save> : save()
  }))
  return saved.find((file) => file instanceof Error) ?? (saved as PromptFile[])
}

const LARGE_BYTES = 20 * 1024 * 1024

async function saveAttachment({ attachment, messageId, hub, file }: { attachment: Attachment; messageId: string; hub: string | null | undefined; file: string }): Promise<AttachmentError | PromptFile> {
  const source = { id: attachment.id, ...(attachment.contentType && { contentType: attachment.contentType }) }
  const [bytes, small] = await Promise.all([fromHere(attachment.url, hub), hub && isPicture(attachment) ? smallPicture(addressHere(attachment.url, hub)) : null])
  if (bytes instanceof Error) {
    logger.warn(`attachment ${attachment.name} of message ${messageId} not downloaded`, bytes)
    return { uri: '', name: attachment.name, source, missing: true }
  }
  const beside = smallPictureOf(file)
  const written = await Promise.all([fs.promises.writeFile(file, bytes), small && fs.promises.writeFile(beside, small)])
    .catch((e) => new AttachmentError({ file: attachment.name, cause: e }))
  if (written instanceof Error) return written
  if (hub) await noteOrigin(file, attachment.url, bytes)
  return { uri: pathToFileURL(file).href, name: attachment.name, source, ...(small && { small: pathToFileURL(beside).href }) }
}

const SMALL_PICTURE_MS = 3_000
const isPicture = (attachment: Attachment) => /^image\/(png|jpe?g|webp)\b/.test(attachment.contentType ?? '')
async function smallPicture(url: string): Promise<Buffer | null> {
  const address = new URL(url)
  address.searchParams.set('agent', '1')
  const done = new AbortController()
  const response = await fetch(address, { signal: AbortSignal.any([done.signal, AbortSignal.timeout(SMALL_PICTURE_MS)]) }).catch(() => null)
  if (response?.ok && response.headers.get('x-vocorum-copy') === 'agent') return response.arrayBuffer().then(Buffer.from, () => null)
  done.abort()
  return null
}

class AttachmentError extends errore.createTaggedError({
  name: 'AttachmentError',
  message: 'Could not download attachment $file',
}) {}

async function remotePromptText(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error(`HTTP ${response.status}`) })
  return response.text().catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
}

const NOT_TRUSTED = /^(CERT_|ERR_TLS_CERT_|UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)|(DEPTH_ZERO_)?SELF_SIGNED_CERT)/
const notTrusted = (e: unknown): boolean => e instanceof Error && (NOT_TRUSTED.test(String((e as { code?: unknown }).code ?? '')) || notTrusted(e.cause))
const RETRY_SCALE = Number(process.env['KIMAKI_DOWNLOAD_RETRY_SCALE'] ?? 1)
export async function downloadWithRetry(url: string, { delays = [2_000, 5_000, 12_000].map((ms) => ms * RETRY_SCALE), get = download }: { delays?: readonly number[]; get?: (url: string) => Promise<AttachmentError | Buffer> } = {}): Promise<AttachmentError | Buffer> {
  let result = await get(url)
  for (const delay of delays) {
    if (!(result instanceof Error) || /\(HTTP 4\d\d\)/.test(result.message) || notTrusted(result)) return result
    logger.log(`attachment download failed (${result.message}), trying again in ${delay / 1000}s`)
    await sleep(delay)
    result = await get(url)
  }
  return result
}

async function fromHere(url: string, hub: string | null | undefined) {
  const here = addressHere(url, hub), result = await downloadWithRetry(here)
  if (here === url || !(result instanceof Error) || !/\(HTTP 4\d\d\)/.test(result.message)) return result
  const there = await downloadWithRetry(url)
  return there instanceof Error ? result : there
}

async function download(url: string): Promise<AttachmentError | Buffer> {
  const file = URL.canParse(url) ? new URL(url).host : 'attachment'
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((e) => new AttachmentError({ file, cause: e }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: `${file} (HTTP ${response.status})` })
  const body = await response.arrayBuffer().catch((e) => new AttachmentError({ file, cause: e }))
  if (body instanceof Error) return body
  return Buffer.from(body)
}

function attachmentLike(attachment: Attachment): AttachmentLike {
  return {
    contentType: attachment.contentType,
    name: attachment.name,
    duration: attachment.duration,
    waveform: attachment.waveform,
    width: attachment.width,
    height: attachment.height,
  }
}

// Voice: transcribe first. The transcription picks the route (spec 9.4).
async function voiceRoute(
  bot: Bot,
  { message, attachment, projectDirectory, sessionId, onRetry }: { message: Message; attachment: Attachment; projectDirectory: string; sessionId: string | undefined; onRetry: (text: string) => void },
): Promise<Error | { route: Route; voiceNote: VoiceNote; heard: string }> {
  const begun = Date.now()
  let audio = await fromHere(attachment.url, bot.hubGateway)
  const fetched = Date.now() - begun
  if (audio instanceof Error) return /\(HTTP 4(04|10)\)/.test(audio.message) ? new VoiceNoteIncompleteError({ state: 'incomplete', cause: audio }) : audio
  const whole = (bytes: Buffer) => bytes.length > 0 && !(attachment.size > 0 && bytes.length < attachment.size)
  if (!whole(audio)) {
    logger.warn(`voice message ${message.id}: ${audio.length} of ${attachment.size} bytes arrived, downloading again`)
    const again = await fromHere(attachment.url, bot.hubGateway)
    if (!(again instanceof Error)) audio = again
    if (!whole(audio)) return new VoiceNoteIncompleteError({ state: audio.length === 0 ? 'empty' : 'incomplete' })
  }
  let known: ReturnType<TranscriptionProject> | undefined
  const project: TranscriptionProject = () => (known ??= (async () => {
    const directory = sessionId ? await workingDirectory(bot, { sessionId, projectDirectory }) : projectDirectory
    if (directory instanceof Error) return directory
    const agents = await primaryAgents(bot, directory)
    if (agents instanceof Error) return agents
    // The ID is what switchAgent and session.create take.
    return { directory, agents: agents.map((agent) => ({ name: agent.id, description: agent.description ?? '' })) }
  })())
  const contentType = voiceMediaType(attachment)
  const asked = {
    db: bot.db,
    token: bot.token,
    opencodeDbFile: bot.opencodeDbFile,
    baseUrls: bot.transcriptionBaseUrls,
    project,
    inSession: Boolean(sessionId),
  }
  const result = await transcribe({
    ...asked,
    audio,
    mediaType: contentType,
    onRetry: ({ delayMs, attempt }) => onRetry(`transcription failed, retrying in ${delayMs / 1000}s (attempt ${attempt})`),
  })
  if (result instanceof Error) return result
  logger.log(`voice message ${message.id} -> ${result.route}${result.agent ? ` (${result.agent})` : ''}, fetched in ${fetched} ms, words after ${Date.now() - begun}`)
  const placed = await markedWords(bot, { message, note: attachment, text: result.transcription, audio, contentType, hear: (part) => transcribe({ ...asked, audio: part, mediaType: 'audio/wav', only: result.by ?? '' }) })
  const heard = await spelledByHub(bot, { messageId: message.id, text: placed })
  const text = [message.content.trim(), heard].filter(Boolean).join('\n')
  const voiceNote: VoiceNote = {
    transcript: text,
    ...(attachment.duration !== null && Number.isFinite(attachment.duration) && attachment.duration >= 0 && { durationSecs: attachment.duration }),
    attachment: { id: attachment.id, name: attachmentName(attachment.name), contentType },
  }
  if (!bot.hubUrl && bot.peerDataDirs.length) await cacheVoiceSource(bot.dataDir, message.id, attachment.id, audio)
  return { route: parseVoiceMessage({ ...result, transcription: text }), voiceNote, heard }
}

async function markedWords(bot: Bot, { message, note, text, audio, contentType, hear }: { message: Message; note: Attachment; text: string; audio: Buffer; contentType: string; hear: (part: Buffer) => ReturnType<typeof transcribe> }) {
  const files = [...message.attachments.values()].filter((file) => file !== note)
  if (!files.length) return text
  const late = AbortSignal.timeout(MARKS_MS)
  const marks = readVoiceMarks(await bot.discord.rest.get(Routes.channelMessage(message.channelId, message.id), { signal: late }).catch(() => null), files.length)
  if (!marks.length) return text
  const kind = (n: number) => /^(image|video)\//.exec(files[n - 1]!.contentType ?? '')?.[1]
  const placed = await placeMarks({
    text, marks, late,
    name: (n) => `${{ image: 'picture', video: 'video' }[kind(n) ?? ''] ?? 'file'} ${n}`,
    pcm: await notePcm(audio, contentType),
    hear: async (pcm, rate) => {
      const part = await hear(wavOf(pcm, rate))
      return part instanceof Error ? null : part.transcription
    },
  })
  logger.log(`voice message ${message.id}: ${marks.length} mark(s) on its files`)
  return placed
}

// The one status reply under a voice message. `initial` is the error message whose Retry was clicked.
// Steps run in order, so a slow edit never lands after the delete.
function voiceStatus(message: Message, initial: Message | null) {
  let current = Promise.resolve(initial)
  const step = (next: (status: Message | null) => Promise<Message | null>) => {
    current = current.then((status) =>
      next(status).catch((error: Error) => {
        logger.warn(`voice status of ${message.id}`, error)
        return status
      }),
    )
    return current
  }
  // Only the error has the Retry button and notifies.
  const put = ({ content, failed }: { content: string; failed: boolean }) => {
    const components = failed ? [buttonRow([button({ customId: `${VOICE_RETRY_PREFIX}${message.id}`, label: 'Retry', style: ButtonStyle.Success })])] : []
    const flags = failed ? NOTIFY_MESSAGE_FLAGS : SILENT_MESSAGE_FLAGS
    return step((status) => (status ? status.edit({ content, components }) : message.reply({ content, components, flags, allowedMentions: { parse: [] } })))
  }
  return {
    retrying: (text: string) => put({ content: asSubtext(text), failed: false }),
    failed: (error: Error) => {
      logger.error(`voice message ${message.id} failed`, error)
      return put({ content: formatError(voiceFailureText(error)), failed: true })
    },
    clear: () =>
      step(async (status) => {
        await status?.delete()
        return null
      }),
  }
}

// The error reply stays where it is: it shows the retry status, then goes away or shows the new error.
async function clickVoiceRetry(bot: Bot, interaction: ButtonInteraction) {
  const messageId = interaction.customId.slice(VOICE_RETRY_PREFIX.length)
  const voice = interaction.channel ? await interaction.channel.messages.fetch(messageId).catch(() => null) : null
  if (!voice) {
    await interaction.reply({ content: 'The voice message no longer exists', flags: MessageFlags.Ephemeral })
    return
  }
  await interaction.update({ content: asSubtext('transcribing again'), components: [] })
  bot.features.ingress.retry(bot, { message: voice, status: interaction.message })
}

export const voiceRetryRoutes: InteractionRoutes = { buttons: { [VOICE_RETRY_PREFIX]: clickVoiceRetry } }

// The voice message a `retranscribe` reply points at, else null (issue #263).
async function retranscribeTarget(message: Message): Promise<Message | null> {
  if (!message.reference?.messageId || message.attachments.size > 0 || message.content.trim().toLowerCase() !== 'retranscribe') return null
  const replied = await message.fetchReference().catch(() => null)
  return replied?.attachments.some((attachment) => isVoiceAttachment(attachmentLike(attachment))) ? replied : null
}

// A remote send envelope another machine's `kimaki send` posted in a channel this bot owns.
async function handleRemoteEnvelope(bot: Bot, { message, channelId, threadId, cutOff = false }: { message: Message; channelId: string; threadId: string | null; cutOff?: boolean }) {
  const footer = message.embeds[0]?.footer?.text
  if (!footer?.startsWith(REMOTE_SEND_PREFIX)) return
  const decoded = errore.try(
    () => ({ value: JSON.parse(footer.slice(REMOTE_SEND_PREFIX.length)) as unknown }),
    (cause) => new AttachmentError({ file: 'remote envelope', cause }),
  )
  if (decoded instanceof Error) return
  const value = decoded.value
  if (!value || typeof value !== 'object') return
  if (!('requestId' in value) || typeof value.requestId !== 'string' || !/^[0-9a-f]{16}$/.test(value.requestId)) return
  if (!('options' in value) || !value.options || typeof value.options !== 'object' || Array.isArray(value.options)) return
  const promptInFile = 'promptFile' in value && value.promptFile === REMOTE_PROMPT_FILE
  const first = message.attachments.first()
  const promptAttachment = promptInFile && first?.name === REMOTE_PROMPT_FILE ? first : undefined
  // Never fall back to the truncated preview in the message content.
  const prompt = !promptInFile
    ? message.content
    : promptAttachment
      ? await remotePromptText(promptAttachment.url)
      : new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error('missing from the remote envelope') })
  if (await bot.features.threadQuestions.take(bot, { threadId, messageId: message.id, prompt, options: value.options as Record<string, unknown>, cutOff })) return
  const target = threadId ? { threadId } : { channelId }
  const cut = cutOff ? new ConfigError({ reason: 'Kimaki stopped here while it was starting this, so it may have begun. Look there before you send it again.' }) : null
  const input = cut ?? (prompt instanceof Error ? prompt : parseInput(sendInput, { ...value.options, ...target, prompt }))
  const attachments = [...message.attachments.values()].filter((attachment) => attachment !== promptAttachment)
  const saved = await saveAttachments({ dataDir: bot.dataDir, hub: bot.hubGateway, messageId: message.id, attachments })
  const lost = saved instanceof Error ? null : saved.find((file) => file.missing)
  const files = lost ? new AttachmentError({ file: lost.name }) : saved
  const result = input instanceof Error ? input : files instanceof Error ? files : await send(bot, { ...input, files }, { localOnly: true, shownIn: message.id })
  if (!(result instanceof Error) && Reflect.get(value.options, 'receipt') === false) return result
  const answer = JSON.stringify(result instanceof Error ? { error: result.message } : result)
  await message
    .reply({
      content: result instanceof Error ? formatError(result.message) : asSubtext(`Delivered to <#${result.threadId}>`),
      embeds: [{ footer: { text: `${REMOTE_RESULT_PREFIX}${value.requestId}:${answer}` } }],
      allowedMentions: { parse: [] },
      // The data is in the embed: SuppressEmbeds would hide it.
      flags: MessageFlags.SuppressNotifications,
    })
    .catch((error: Error) => logger.warn(`remote acknowledgment`, error))
  return result instanceof Error ? null : result
}

async function handleKeptEnvelope(bot: Bot, { message, obligation, answer }: { message: Message; obligation: Obligation; answer: Receipt }) {
  const thread = message.channel.isThread() ? message.channel : null
  const channelId = thread ? thread.parentId : message.channelId
  const project = channelId ? await projectOf(bot, channelId) : null
  if (project instanceof Error) { logger.warn(project); return answer(null, 'It could not read the project for this channel.') }
  if (!channelId || !project || project.channel_type === 'voice') return answer(null, 'No project is connected to this channel there.')
  const started = await takeRelay(bot, { messageId: message.id, channelId: message.channelId, obligation }, async (cutOff) => ({ result: await handleRemoteEnvelope(bot, { message, channelId, threadId: thread?.id ?? null, cutOff }) }))
  if (started) answer(started.result && 'sessionId' in started.result ? started.result.sessionId : null)
  forgetTaken(bot, message.id)
}

async function startModel(bot: Bot, channelId: string, start: Start) {
  const target = await resolveTarget(bot, channelId)
  const picked = target instanceof Error ? target : await pickedModel(bot, { target, given: start })
  return picked instanceof Error ? picked : picked.model
}

// `statusMessage`: set when a Retry click handles a voice message again.
async function handleMessage(bot: Bot, { message, statusMessage = null, captured = {} }: { message: Message; statusMessage?: Message | null; captured?:Capture }) {
  const receipt = obligationReceipt(bot,captured.obligation,message.id,message.channelId)
  if (!receipt) return
  const channel = message.channel
  const thread = channel.isThread() ? channel : null
  const channelId = thread ? thread.parentId : channel.id
  if (!channelId || !message.inGuild()) return receipt(null,'This message is outside a project channel.')

  const project = await projectOf(bot, channelId)
  if (project instanceof Error) { logger.warn(project); return receipt(null,'I could not read the project for this channel.') }
  if (!project) return receipt(null,'No project is connected to this channel.')
  if (project.channel_type === 'voice') {
    // The text chat of the voice channel talks to the running call.
    receipt(null,'Voice channel text goes to the call, not an agent session.')
    if (message.author.bot || thread || !(await authorCanUseKimaki(bot, message))) return
    bot.features.voiceCalls.text(bot, {
      guildId: message.guild.id,
      channelId,
      author: { id: message.author.id, username: message.author.username },
      content: message.content,
    })
    return
  }
  if (isPost(message)) return receipt(null,'A post does not start an agent session.')
  if (message.author.id === bot.discord.user?.id) {
    receipt(null,'Bot messages do not start agent sessions.')
    await handleRemoteEnvelope(bot, { message, channelId, threadId: thread?.id ?? null })
    return
  }
  if (!(await authorCanUseKimaki(bot, message))) {
    logger.log(`ignoring ${message.author.username}: no Kimaki permission`)
    return receipt(null,'You do not have permission to use this agent.')
  }
  if (copyOf(bot, thread?.id ?? channelId) === 'none') {
    receipt(null,'The Discord copy is turned off. Continue in Vocorum.')
    await message.reply({ content: asSubtext('This conversation continues in Vocorum only: its Discord copy is turned off.'), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
    return
  }
  const replied = await retranscribeTarget(message)
  if (replied) {
    receipt(null,'This is a transcription request for an earlier message.')
    return handleMessage(bot, { message: replied })
  }
  // A coordinator channel has its root session under the channel ID.
  const coordinator = !thread && isCoordinatorChannel(bot, channelId)
  if (thread) loadPeerBindings(bot,thread.id)
  const sessionId = bot.store.getState().roots[thread?.id ?? (coordinator ? channelId : '')]
  const conversation = thread?.id ?? (coordinator && sessionId ? channelId : null)
  if (thread && !sessionId) {
    receipt(null,missingSession)
    if ((bot.hubGateway || thread.ownerId === bot.discord.user?.id) && !message.author.bot) {
      if (bot.hubGateway) bot.features.queues.undelivered(thread.id, message.id, 'No agent is connected to this thread.')
      await message.reply({ content: formatError(bot.hubGateway ? missingSession : 'This thread has no session any more, so the message was not delivered. Send it in the project channel to start a new one.'), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
    }
    return
  }
  const author = { id: message.author.id, username: message.author.username }
  bot.mentions?.remember(author.id,author.username)
  if (bot.mentions) for (const user of message.mentions.users.values()) bot.mentions.remember(user.id,user.username)
  const reportError = async (error: Error) => {
    logger.error(`message ${message.id} failed`, error)
    if (captured.obligation && bot.features.ingress.closing()) return
    if (conversation) bot.features.queues.undelivered(conversation, message.id, error.message)
    receipt(sessionId ?? null,'Could not submit the message to the agent.')
    await message.reply({ content: formatError(error.message), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
  }

  const attachments = [...message.attachments.values()]
  const voice = attachments.find((attachment) => isVoiceAttachment(attachmentLike(attachment)))
  const status = voice ? voiceStatus(message, statusMessage) : null
  // Until the voice message has a route, every failure can be retried.
  const routeError = async (error: Error) => {
    if (captured.obligation && bot.features.ingress.closing()) return logger.error(`message ${message.id} failed`, error)
    if (status) { await status.failed(error); receipt(sessionId ?? null,'Voice message could not be delivered.') }
    else await reportError(error)
  }
  const target = repliedTo(bot, message)
  const [files, spoken] = await Promise.all([
    saveAttachments({ dataDir: bot.dataDir, hub: bot.hubGateway, messageId: message.id, attachments: attachments.filter((attachment) => attachment !== voice) }),
    voice && status ? voiceRoute(bot, { message, attachment: voice, projectDirectory: project.directory, sessionId, onRetry: (text) => void status.retrying(text) }) : null,
  ])
  if (files instanceof Error) return routeError(files)
  const missing = files.filter((file) => file.missing).map((file) => file.name)
  if (missing.length > 0) {
    await message.reply({ content: formatError(`Could not download ${missing.join(', ')}. Sent your message without ${missing.length === 1 ? 'it' : 'them'}; attach ${missing.length === 1 ? 'it' : 'them'} again if needed.`), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
    if (!voice && !message.content.trim() && missing.length === files.length) return receipt(sessionId ?? null,'No attachments could be downloaded.')
  }
  if (conversation && !voice && (await routePostReply(bot, message, files))) return receipt(sessionId ?? null,'This reply was handled as a post, not a prompt for this thread.')
  if (spoken instanceof Error) return routeError(spoken)
  const parsed = spoken?.route ?? parseTextMessage({ content: message.content }) ?? (files.length > 0 ? { kind: 'steer' as const, text: '' } : null)
  const delivery = conversation ? captured.delivery : undefined
  const route = parsed && delivery ? withDelivery(parsed, delivery) : parsed
  if (conversation && delivery) bot.features.queues.chose(conversation, message.id)
  await status?.clear()
  if (!route) return receipt(sessionId ?? null,'No text or file to send to the agent.')
  if (route.kind !== 'shell' && route.kind !== 'command') {
    await planNotice(bot, { channelId: thread?.parentId ?? channelId, directory: project.directory, reply: (content) => message.reply({ content, allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }) })
  }
  const repliesTo = await target
  if (repliesTo) bot.features.ingress.repliesTo(message.id, repliesTo)
  const input = { author, messageId: message.id, files, voiceNote: spoken?.voiceNote, ...(message.author.bot && { sender: { kind: 'agent' as const } }) }
  if (spoken && (thread || coordinator) && route.kind !== 'shell' && route.kind !== 'command' && route.kind !== 'skill') {
    // A long transcript continues in more messages after the reply.
    for (const [index, payload] of echoPayloads(formatEcho({ username: author.username, text: spoken.heard }), bot.textLimit).entries()) {
      const options = { ...payload, allowedMentions: { parse: [] }, flags: ('flags' in payload ? payload.flags : 0) | SILENT_MESSAGE_FLAGS }
      const sent = index === 0 ? message.reply(options) : channel.isSendable() ? channel.send(options) : null
      void sent?.catch((error: Error) => logger.warn(`words of voice message ${message.id} not posted`, error))
    }
  }

  const forking = conversation && delivery === 'fork' && route.kind === 'fork' ? conversation : null
  if (forking) bot.features.queues.forking(forking, message.id)

  // A Discord reply to a btw question or answer continues that btw session.
  const conversationId = thread?.id ?? (coordinator ? channelId : null)
  const btw = conversationId && sessionId && message.reference?.messageId
    ? await btwOfReply(bot, { messageId: message.reference.messageId, conversationId })
    : null
  if (btw instanceof Error) return reportError(btw)
  const startedNote = (result: { threadId: string }) =>
    route.kind === 'fork' ? `Session forked! Continue in <#${result.threadId}>` : `Started a new session in <#${result.threadId}>`

  const start = thread ? null : captured.start ?? (captured.again && bot.hubGateway ? readStart(await bot.discord.rest.get(Routes.channelMessage(message.channelId, message.id)).catch(() => null)) : null)
  const picked = start && await startModel(bot, channelId, start)
  if (picked instanceof Error) return reportError(picked)

  // Coordinator: the channel is the conversation of one long session.
  if (coordinator && channel.type === ChannelType.GuildText) {
    const own = route.kind === 'steer' && picked && !btw ? { model: picked, showInput: Boolean(voice) } : null
    const result = route.kind === 'new-session' || (route.kind === 'steer' && (route.agent || own) && !btw)
      ? await startSession(bot, { ...input, channelId, directory: project.directory, route: { kind: 'steer', text: route.text, ...(route.agent && { agent: route.agent }) }, ...(own ?? { startMessageId: null }) })
      : bot.store.getState().roots[channel.id]
        ? await dispatch(bot, { ...input, conversation: channel, route, btw: btw ?? undefined })
        : await startCoordinator(bot, {
            channel,
            // Queue, btw and fork need a session to wait for or fork from: the first input is a plain prompt.
            route: route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' || route.kind === 'steer' ? route : { kind: 'steer', text: route.text },
            ...input,
          })
    if (forking) bot.features.queues.forked(forking, message.id, result && !(result instanceof Error) ? result.threadId : null)
    if (result instanceof Error) return reportError(result)
    receipt(result?.sessionId ?? sessionId ?? null)
    if (!result || result.threadId === channel.id || own) return
    await message.reply({ content: asSubtext(startedNote(result)), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
    return
  }

  if (!thread) {
    // A channel message starts a session. Queue, btw and fork need one to wait
    // for or fork from: here they are plain prompts.
    const first = route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' ? route : { ...route, kind: 'steer' as const }
    const started = await startSession(bot, {
      channelId,
      directory: project.directory,
      route: first,
      ...input,
      showInput: Boolean(voice),
      ...(picked && { model: picked }),
    })
    if (started instanceof Error) return reportError(started)
    receipt(started.sessionId)
    return
  }

  const result = await dispatch(bot, { ...input, conversation: thread, route, btw: btw ?? undefined })
  if (forking) bot.features.queues.forked(forking, message.id, result && !(result instanceof Error) ? result.threadId : null)
  if (result instanceof Error) return reportError(result)
  receipt(result?.sessionId ?? sessionId ?? null)
  // A btw answers in this thread: no note.
  if (!result || result.threadId === thread.id) return
  await message.reply({ content: asSubtext(startedNote(result)), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
}

// A rename in the Discord UI posts a CHANNEL_NAME_CHANGE message with the new
// name as content (issue #258): the session title follows it, nothing is prompted.
async function handleThreadRename(bot: Bot, message: Message) {
  if (!message.inGuild() || !message.channel.isThread()) return
  const sessionId = bot.store.getState().roots[message.channel.id]
  if (!sessionId || !(await authorCanUseKimaki(bot, message))) return
  const title = message.content
  const renamed = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: sessionId, title }))
  if (renamed instanceof Error) return logger.warn(`title of ${sessionId} from thread rename`, renamed)
  logger.log(`session ${sessionId} renamed to "${title}" by ${message.author.username}`)
}

export type Ingress = ReturnType<typeof createIngress>

// Messages of one channel are handled in arrival order: a text sent while a voice
// message is transcribed waits for it (voice-attachments.e2e.test.ts). A Retry click joins the same chain.
export async function filesAgain(bot: Bot, { threadId, messageId }: { threadId: string; messageId: string }): Promise<Error | string[]> {
  const thread = await fetchConversation(bot, threadId)
  if (thread instanceof Error) return thread
  const places = [thread, ...(thread.isThread() && thread.parent?.isTextBased() ? [thread.parent] : [])]
  for (const place of places) {
    const message = 'messages' in place ? await place.messages.fetch(messageId).catch(() => null) : null
    if (!message) continue
    const saved = await saveAttachments({ dataDir: bot.dataDir, hub: bot.hubGateway, messageId, attachments: [...message.attachments.values()] })
    return saved instanceof Error ? saved : saved.flatMap((file) => (file.missing ? [] : [fileURLToPath(file.uri)]))
  }
  return new ConfigError({ reason: `Message ${messageId} is neither in this thread nor where it began` })
}

export function createIngress() {
  const deliveries = createDeliveries()
  const chains = new Map<string, Promise<void>>()
  let closing = false

  function serialize({ bot, channelId, task, message, failed }: { bot: Bot; channelId: string; task: () => Promise<void>; message?: Message; failed?:()=>void }) {
    const tell = (text: string) => {
      failed?.()
      if (closing && failed) return
      if (!message || message.author.bot) return
      if (message.channel.isThread() || isCoordinatorChannel(bot, message.channelId)) bot.features.queues.undelivered(message.channelId, message.id, text)
      return message.reply({ content: formatError(text), flags: NOTIFY_MESSAGE_FLAGS }).then(() => undefined, () => undefined)
    }
    const previous = chains.get(channelId) ?? Promise.resolve()
    const next = previous.then(async () => {
      // gateway-proxy replays messages missed while offline right after READY,
      // often before the OpenCode connection and hydration are done.
      const ready = await bot.opencode.ready
      if (ready instanceof Error) {
        logger.warn(`ingress skipped, OpenCode not ready`, ready)
        closing ||= !(ready instanceof OpenCodeVersionError || ready instanceof OpenCodeV1Error || ready instanceof OpenCodeMissingError)
        return tell('OpenCode is not available, so this message was not delivered. Send it again in a minute.')
      }
      await task().catch((error: Error) => {
        logger.error(`ingress failed`, error)
        return tell(`This message was not delivered: ${error.message}`)
      })
    })
    chains.set(channelId, next)
    void next.then(() => {
      if (chains.get(channelId) === next) chains.delete(channelId)
    })
  }

  function whileUnanswered(bot: Bot, { channelId, task, failed }: { channelId: string; task: () => Promise<Error | void> | undefined; failed: string }) {
    const open = unanswered(bot, channelId)
    serialize({ bot, channelId, task: async () => {
      if (!open && !unanswered(bot, channelId)) return
      const result = await task()
      if (!(result instanceof Error)) return
      logger.warn(`change of a message in ${channelId} failed`, result)
      bot.effects.run(channelId, [{ type: 'send', text: formatError(`${failed}: ${result.message}`), notify: true }], new Set())
    } })
  }

  // A thread can be visible before its first prompt and binding are ready.
  function holdThread(bot: Bot, threadId: string) {
    const ready = Promise.withResolvers<void>()
    serialize({ bot, channelId: threadId, task: () => ready.promise })
    return { [Symbol.dispose]: () => ready.resolve() }
  }

  function register(bot: Bot) {
    const hydrated = new WeakMap<Capture,Message>()
    const owed = (channelId:string, id:string, captured:Capture)=>{
      if (!bot.hubGateway) return
      const failed = () => obligationReceipt(bot,captured.obligation,id,channelId)?.(null,'The bot could not process this message.')
      serialize({bot,channelId,failed,task:async()=>{
        const answer = obligationReceipt(bot,captured.obligation,id,channelId)
        if (!answer) return forgetTaken(bot,id)
        let message = hydrated.get(captured)
        if (!message) {
          const channel = await bot.discord.channels.fetch(channelId)
          if (!channel?.isTextBased()) return answer(null,'This channel is unavailable.')
          message = await channel.messages.fetch({message:id,force:true})
        }
        if (captured.obligation && message.author.id === bot.discord.user?.id && message.embeds[0]?.footer?.text.startsWith(REMOTE_SEND_PREFIX)) return handleKeptEnvelope(bot,{message,obligation:captured.obligation,answer})
        if (message.webhookId || message.author.bot || (message.type !== MessageType.Default && message.type !== MessageType.Reply)) return answer(null,'Only a person’s message can start an agent session.')
        await handleMessage(bot,{message,captured})
      }})
    }
    deliveries.watch(bot.discord,owed,()=>{ if (bot.hubGateway) for (const {messageId,channelId,obligation} of takenBefore(bot)) owed(channelId,messageId,{obligation,again:true}) })
    const hasMirrorSource = async (message: Pick<Message, 'id' | 'channelId' | 'attachments'>) => {
      if (!bot.peerDataDirs.length) return false
      const roots = bot.store.getState().roots
      if (roots[message.channelId] || roots[message.id]) return true
      if (!message.attachments.some((a) => isVoiceAttachment(attachmentLike(a)))) return false
      const project = await projectOf(bot, message.channelId)
      return !(project instanceof Error) && project?.channel_type === 'text'
    }
    bot.discord.on(Events.MessageCreate, (message) => {
      // Webhooks have no member to check. Own messages only matter as remote send envelopes.
      if (message.webhookId) return
      if (message.author.id === bot.discord.user?.id && !message.embeds[0]?.footer?.text.startsWith(REMOTE_SEND_PREFIX)) return
      if (message.type === MessageType.ChannelNameChange) return serialize({ bot, channelId: message.channelId, task: () => handleThreadRename(bot, message) })
      // Pins, joins, boosts and other system messages are never prompts.
      if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return
      bot.features.askers.heard(message.id, message.author.id)
      const captured = deliveries.capture(message.id)
      if (captured.obligation && bot.hubGateway) { hydrated.set(captured,message); return }
      serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message, captured }), message })
    })
    // Deleting a queued Discord message removes it from the queue.
    bot.discord.on(Events.MessageDelete, (message) => {
      bot.features.asks.changed(message.id, null)
      if (bot.peerDataDirs.length) void hasMirrorSource(message).then((yes) => { if (yes) fanOutToPeers(bot, 'mirror.echo', { messageId: message.id, text: null }) })
      whileUnanswered(bot, { channelId: message.channelId, task: () => deletePrompt(bot, { threadId: message.channelId, messageId: message.id }), failed: 'The agent does not know that you deleted this message' })
    })
    bot.discord.on(Events.MessageUpdate, (old, message) => {
      if (message.author?.bot) return
      if (bot.peerDataDirs.length && typeof message.content === 'string' && old.content !== message.content) {
        const text = message.content
        void hasMirrorSource(message).then((yes) => { if (yes) fanOutToPeers(bot, 'mirror.echo', { messageId: message.id, text }) })
      }
      if (typeof message.content === 'string' && old.content !== message.content) bot.features.asks.changed(message.id, message.content)
      if (!old.partial && old.content === message.content && old.attachments.size === message.attachments.size) return
      whileUnanswered(bot, { channelId: message.channelId, failed: 'Your edit did not reach the agent, so send it as a message', task: async () => {
        const full = message.partial ? await message.fetch().catch(() => null) : message
        if (!full?.guild || !(await canUseKimaki(bot, { guild: full.guild, userId: full.author.id }))) return
        return editPrompt(bot, {
          message: full,
          before: old.content,
          voice: full.attachments.find((attachment) => isVoiceAttachment(attachmentLike(attachment))),
          waited: [old.content, full.content].some((content) => content && parseTextMessage({ content })?.kind === 'queue') || deliveries.of(full.id) === 'queue',
          save: (attachments) => saveAttachments({ dataDir: bot.dataDir, hub: bot.hubGateway, messageId: full.id, attachments }),
        })
      } })
    })
  }

  function retry(bot: Bot, { message, status }: { message: Message; status: Message }) {
    serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message, statusMessage: status, captured: { again: true } }) })
  }

  function redeliver(bot: Bot, message: Message) {
    const captured: Capture = {delivery:deliveries.of(message.id),again:true}
    serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message,captured }), message })
  }

  return { register, retry, holdThread, close: () => { closing = true }, closing: () => closing, redeliver, spoken: (messageId: string) => deliveries.capture(messageId).spoken,
    replied: (messageId: string) => deliveries.capture(messageId).replied, repliesTo: (messageId: string, replied: Replied) => deliveries.add(messageId, { replied }) }
}
