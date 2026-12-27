import crypto from 'node:crypto'
import fs from 'node:fs'
import { readState, saveState } from './fork-state.ts'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Message } from 'discord.js'

import { fetchConversation, oc, threadOfSession, type Bot } from './bot.ts'
import { ConfigError, DiscordError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { copyOf } from './discord-copy.ts'
import { fanOutToPeers } from './mirror.ts'
import { choiceKind } from './choice-kinds.ts'
import { takeChoice } from './mirror-choice.ts'
import { send } from './prompt.ts'
import type { AgentButton } from './thread-reducer.ts'

const logger = createLogger('POST')

export const POST_BUTTON_PREFIX = 'post_button:'
export const POST_INSTRUCTION_KEY = 'kimaki-post-relay'
const HEADER = /^-# post from <#(\d{5,30})>/
const TEXT_LIMIT = 1900
const STYLES = { white: ButtonStyle.Secondary, blue: ButtonStyle.Primary, green: ButtonStyle.Success, red: ButtonStyle.Danger } as const

const settingFile = (dataDir: string) => path.join(dataDir, 'post-relay.json')

export function relayOn(dataDir: string): boolean {
  try {
    return readState(settingFile(dataDir)).on === true
  } catch {
    return false
  }
}

function relayKnown(dataDir: string): boolean {
  return fs.existsSync(settingFile(dataDir))
}

export function setRelay(dataDir: string, on: boolean): { on: boolean } {
  saveState(settingFile(dataDir), {on})
  return { on }
}

export function postHeader(originThreadId: string): string {
  return `-# post from <#${originThreadId}> · replies and clicks go there`
}

export function postOrigin(content: string | null | undefined): string | null {
  return content?.match(HEADER)?.[1] ?? null
}

export function postChunks(text: string, limit = TEXT_LIMIT): string[] {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit / 2) cut = limit
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest || out.length === 0) out.push(rest)
  return out
}

export const POST_INSTRUCTIONS = [
  'Messages for the person without a run (`kimaki post`): when you need their input (a question or a choice) or have a result they',
  "must see, and it belongs in another thread they read (an orchestrator thread), run `kimaki post --thread <id> --text '...'",
  "[--button 'Label[:color]'] [--file <path>]` instead of `kimaki send`. It shows there on Discord and Vocorum without",
  'waking that thread\'s agent; their clicks on its buttons and their replies to it come back to you as a new prompt.',
  'Never use it to tell another agent something, not even an FYI: use `kimaki send`, so the receiving agent has it in its',
  'context.',
].join('\n')

export type PostInput = {
  threadId: string
  text: string
  buttons: readonly AgentButton[]
  files: ReadonlyArray<{ uri: string; name: string }>
  originSessionId?: string
  originThreadId?: string
  mirrored?: boolean
  postId?: string
  targetSessionId?: string
}

type PostRecord = { threadId: string; messageIds: string[]; at: number; chosen?: { label: string; user: string } }
const KEEP_MS = 30 * 86_400_000
const postsFile = (dataDir: string) => path.join(dataDir, 'posts.json')

function readPosts(dataDir: string): Record<string, PostRecord> {
  try {
    return readState(postsFile(dataDir)) as Record<string, PostRecord>
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return {}
  }
}

function writePosts(dataDir: string, posts: Record<string, PostRecord>) {
  const now = Date.now()
  const kept = Object.fromEntries(Object.entries(posts).filter(([, record]) => now - record.at < KEEP_MS))
  saveState(postsFile(dataDir), kept)
}

export async function claimPost(bot: Bot, { postId, label, user, away }: { postId: string; label: string; user: string; away?: true }): Promise<{ chosen: boolean; label: string }> {
  const posts = readPosts(bot.dataDir)
  const record = posts[postId]
  if (record?.chosen) return { chosen: false, label: record.chosen.label }
  posts[postId] = { threadId: record?.threadId ?? '', messageIds: record?.messageIds ?? [], at: record?.at ?? Date.now(), chosen: { label, user } }
  writePosts(bot.dataDir, posts)
  const last = record?.messageIds.at(-1)
  if (record?.threadId && last) {
    const thread = await fetchConversation(bot, record.threadId)
    const message = thread instanceof Error ? null : await thread.messages.fetch(last).catch(() => null)
    if (message && message.components.length > 0) {
      const said = away && copyOf(bot, record.threadId) === 'own' ? '' : `\n-# ${user} chose **${label}**`
      await message.edit({ content: `${message.content}${said}`, components: [] }).catch((error: Error) => logger.warn(`close post ${postId}`, error))
    }
  }
  return { chosen: true, label }
}

choiceKind('post', (bot, { id, label, user, away }) => claimPost(bot, { postId: id, label, user: user ?? '', ...(away && { away }) }))

export async function post(bot: Bot, input: PostInput): Promise<Error | { threadId: string; originThreadId: string; messageIds: string[] }> {
  if (!input.mirrored && !relayOn(bot.dataDir)) return new ConfigError({ reason: 'Post relay is off on this bot. Turn it on with `kimaki post-relay on`, or use kimaki send' })
  const origin = (input.originSessionId ? threadOfSession(bot, input.originSessionId) : null) ?? input.originThreadId ?? null
  const threadId = (input.targetSessionId ? threadOfSession(bot, input.targetSessionId) : null) ?? input.threadId
  if (!origin) return new ConfigError({ reason: 'No origin thread: run it from an agent shell, or pass --from-session <session or thread>' })
  if (origin === threadId) return new ConfigError({ reason: 'A post goes to another thread than its origin' })
  if (!input.text.trim() && input.files.length === 0) return new ConfigError({ reason: 'Nothing to post: pass --text or --file' })
  const files = input.files.map((file) => ({ attachment: file.uri.startsWith('file:') ? fileURLToPath(file.uri) : file.uri, name: file.name }))
  const missing = files.find((file) => !fs.existsSync(file.attachment))
  if (missing) return new ConfigError({ reason: `No such file: ${missing.attachment}` })
  if (input.mirrored && copyOf(bot, threadId) === 'own') return { threadId, originThreadId: origin, messageIds: [] }
  const postId = input.postId ?? crypto.randomBytes(6).toString('hex')
  if (!input.mirrored) {
    const { roots } = bot.store.getState()
    fanOutToPeers(bot, 'post', { ...input, threadId, originThreadId: origin, originSessionId: roots[origin] ?? input.originSessionId, targetSessionId: roots[threadId], postId, mirrored: true })
  }
  const thread = await fetchConversation(bot, threadId)
  if (thread instanceof Error) return thread
  const chunks = postChunks(input.text)
  const row = input.buttons.length > 0
    ? new ActionRowBuilder<ButtonBuilder>().addComponents(input.buttons.map((button, index) =>
      new ButtonBuilder().setCustomId(`${POST_BUTTON_PREFIX}${origin}:${postId}:${index}`).setLabel(button.label).setStyle(STYLES[button.color])))
    : null
  const messageIds: string[] = []
  for (const [index, chunk] of chunks.entries()) {
    const last = index === chunks.length - 1
    const sent = await thread.send({
      content: `${postHeader(origin)}\n${chunk}`.trim(),
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
      ...(last && files.length > 0 && { files }),
      ...(last && row && { components: [row] }),
    }).catch((cause) => new DiscordError({ operation: `post in ${threadId}`, cause }))
    if (sent instanceof Error) return sent
    messageIds.push(sent.id)
  }
  if (input.buttons.length > 0) {
    const posts = readPosts(bot.dataDir)
    posts[postId] = { ...posts[postId], threadId, messageIds, at: Date.now() }
    writePosts(bot.dataDir, posts)
  }
  logger.log(`post from thread ${origin} in thread ${threadId}: ${messageIds.length} message(s), ${input.buttons.length} button(s), no run`)
  return { threadId, originThreadId: origin, messageIds }
}

async function clickPostButton(bot: Bot, interaction: ButtonInteraction) {
  const [origin = '', postId = '', index = '0'] = interaction.customId.slice(POST_BUTTON_PREFIX.length).split(':')
  const label = ('label' in interaction.component && interaction.component.label) || `option ${Number(index) + 1}`
  await interaction.deferUpdate().catch(() => undefined)
  const claimed = await takeChoice(bot, { kind: 'post', id: postId, label, user: interaction.user.username })
  if (!claimed.chosen) {
    await interaction.message.edit({ components: [] }).catch(() => undefined)
    return interaction.followUp({ content: `Already chosen: ${claimed.label}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const where = interaction.channel && 'name' in interaction.channel ? interaction.channel.name : interaction.channelId
  const result = await send(bot, {
    threadId: origin,
    prompt: `User clicked: ${label}\n\n(on your post in "${where}", thread ${interaction.channelId})`,
    user: [interaction.user.id],
  }, { clicked: true })
  if (result instanceof Error) {
    logger.warn(`click on a post in ${interaction.channelId} for ${origin}`, result)
    return interaction.followUp({ content: `Could not reach the thread of this post: ${result.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const fresh = await interaction.message.fetch().catch(() => interaction.message)
  if (fresh.components.length > 0) await fresh.edit({ content: `${fresh.content}\n-# ${interaction.user.username} chose **${label}**`, components: [] }).catch(() => undefined)
}

export const postRoutes: InteractionRoutes = { buttons: { [POST_BUTTON_PREFIX]: clickPostButton } }

export async function routePostReply(bot: Bot, message: Message, files: ReadonlyArray<{ uri: string; name: string }>): Promise<boolean> {
  const referenced = message.reference?.messageId
  if (!referenced || !message.channel.isTextBased()) return false
  const target = await message.channel.messages.fetch(referenced).catch(() => null)
  if (!target?.author.bot) return false
  const origin = postOrigin(target.content)
  if (!origin || origin === message.channelId) return false
  const where = 'name' in message.channel ? message.channel.name : message.channelId
  const result = await send(bot, {
    threadId: origin,
    prompt: `${message.content.trim() || '(files)'}\n\n(reply to your post in "${where}", thread ${message.channelId})`,
    user: [message.author.id],
    files: [...files],
  }, { person: true, username: message.author.username })
  if (result instanceof Error) {
    logger.warn(`reply to a post in ${message.channelId} for ${origin}`, result)
    await message.reply({ content: `-# Could not reach the thread of this post: ${result.message}`, allowedMentions: { parse: [] } }).catch(() => undefined)
    return true
  }
  await message.react('📨').catch(() => undefined)
  logger.log(`reply to a post in thread ${message.channelId} sent to thread ${origin}, no run in ${message.channelId}`)
  return true
}

export function isPost(message: Pick<Message, 'author' | 'content'>): boolean {
  return message.author.bot && postOrigin(message.content) !== null
}

const synced = new WeakMap<Bot, Map<string, boolean>>()
export async function syncPostInstructions(bot: Bot, sessionId: string): Promise<void> {
  if (!relayKnown(bot.dataDir)) return
  const on = relayOn(bot.dataDir)
  const seen = synced.get(bot) ?? new Map<string, boolean>()
  synced.set(bot, seen)
  if (seen.get(sessionId) === on) return
  seen.set(sessionId, on)
  const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
  if (listed instanceof Error) return void seen.delete(sessionId)
  const current = listed.find((entry) => entry.key === POST_INSTRUCTION_KEY)
  const result = on
    ? current?.value === POST_INSTRUCTIONS ? null : await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: POST_INSTRUCTION_KEY, value: POST_INSTRUCTIONS }))
    : current ? await oc(bot, 'instructions.entry.remove', (client) => client.session.instructions.entry.remove({ sessionID: sessionId, key: POST_INSTRUCTION_KEY })) : null
  if (result instanceof Error) {
    seen.delete(sessionId)
    logger.warn(`post instructions of ${sessionId}`, result)
  }
}
