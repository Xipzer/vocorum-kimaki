import { Events, type Client } from 'discord.js'

import type { Bot } from './bot.ts'
import { fanOutToPeers, isMirroredPrompt } from './mirror.ts'
import { hubJson, hubRequest } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { REMOTE_SEND_PREFIX } from './remote-send.ts'

const logger = createLogger('FOLLOW')

const READABLE = new Set([0, 19, 20, 23])
const THREAD_TYPES = new Set([10, 11, 12])
type Raw = Record<string, any>

type Sent = { own: Set<string>; asking: Set<string> }
const sentBy = new WeakMap<Client, Sent>()
const asks = (message: Raw) => JSON.stringify(message['components'] ?? []).includes('"custom_id"')
function sent(client: Client): Sent {
  const known = sentBy.get(client)
  if (known) return known
  const own = new Set<string>(), asking = new Set<string>()
  sentBy.set(client, { own, asking })
  const rest = client.rest
  const request = rest.request.bind(rest)
  rest.request = (async (options: Parameters<typeof request>[0]) => {
    const answer = await request(options)
    if (options.method !== 'GET' && answer && typeof answer === 'object' && typeof (answer as Raw)['id'] === 'string' && typeof (answer as Raw)['channel_id'] === 'string') {
      own.add((answer as Raw)['id'])
      if (own.size > 20_000) own.delete(own.values().next().value!)
      if (asks(answer as Raw)) asking.add((answer as Raw)['id'])
      if (asking.size > 20_000) asking.delete(asking.values().next().value!)
    }
    return answer
  }) as typeof rest.request
  return { own, asking }
}

export function watchDiscordMessages(bot: Bot, { ownWaitMs = 2_500 }: { ownWaitMs?: number } = {}): () => void {
  if (bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const { own, asking } = sent(bot.discord)
  const passed = new Set<string>()
  const remember = (id: string) => {
    passed.add(id)
    if (passed.size > 20_000) passed.delete(passed.values().next().value!)
  }
  const coming = new Map<string, Raw | null>()
  const projectChannels = async () => new Set((await bot.db.query.channel_directories.findMany({ columns: { channel_id: true } }).catch(() => [])).map((row) => row.channel_id))

  const prompted = async (channelId: string) => {
    const projects = await projectChannels()
    if (projects.has(channelId)) return true
    const channel = bot.discord.channels.cache.get(channelId) ?? await bot.discord.channels.fetch(channelId).catch(() => null)
    return !!channel && THREAD_TYPES.has(channel.type) && 'parentId' in channel && !!channel.parentId && projects.has(channel.parentId)
  }

  const isOwn = async (message: Raw) => {
    const self = bot.discord.user?.id
    const app = bot.discord.application?.id ?? self
    if (message['interaction_metadata'] || message['interaction'] || (message['webhook_id'] && message['webhook_id'] === app)) return message['author']?.id === self || message['webhook_id'] === app
    if (message['author']?.id !== self) return false
    if ((message['embeds'] as Raw[] | undefined)?.[0]?.['footer']?.['text']?.startsWith(REMOTE_SEND_PREFIX)) return true
    if (own.has(message['id'])) return true
    await new Promise((settle) => setTimeout(settle, ownWaitMs))
    return own.has(message['id'])
  }

  const onCreate = async (message: Raw) => {
    if (!message['guild_id'] || !READABLE.has(message['type'] ?? 0) || !message['author']) return
    const id: string = message['id']
    coming.set(id, message)
    const person = !message['author']['bot'] && !message['webhook_id']
    const own = await isOwn(message).catch(() => false)
    const prompt = !own && person && (await prompted(message['channel_id']).catch(() => false))
    const latest = coming.get(id)
    coming.delete(id)
    if (own) return
    if (prompt) {
      if (!latest) onDelete(message['guild_id'], message['channel_id'], id)
      else if (latest !== message) onUpdate(latest)
      return
    }
    if (!latest) return
    remember(id)
    fanOutToPeers(bot, 'mirror.message', { message: latest })
  }
  const onUpdate = (message: Raw) => {
    if (!message['author'] || typeof message['content'] !== 'string') return
    if (coming.get(message['id'])) return void coming.set(message['id'], message)
    if (passed.has(message['id'])) return fanOutToPeers(bot, 'mirror.message', { message })
    const closed = asking.has(message['id']) && !asks(message)
    if (closed) asking.delete(message['id'])
    if (!message['guild_id'] || !message['edited_timestamp'] || !READABLE.has(message['type'] ?? 0) || (own.has(message['id']) && !closed)) return
    fanOutToPeers(bot, 'mirror.message', { edited: message })
  }
  const onDelete = (guildId: unknown, channelId: string, id: string) => {
    if (coming.has(id)) return void coming.set(id, null)
    if (!passed.delete(id) && (!guildId || own.has(id))) return
    fanOutToPeers(bot, 'mirror.message', { deleted: { id, channel_id: channelId } })
  }
  const onRaw = (packet: { t?: string | null; d?: Raw }) => {
    const d = packet.d
    if (!d) return
    if (packet.t === 'MESSAGE_CREATE') void onCreate(d).catch((error: Error) => logger.warn(`message ${d['id']}`, error))
    else if (packet.t === 'MESSAGE_UPDATE') onUpdate(d)
    else if (packet.t === 'MESSAGE_DELETE') onDelete(d['guild_id'], d['channel_id'], d['id'])
    else if (packet.t === 'MESSAGE_DELETE_BULK') for (const id of d['ids'] as string[]) onDelete(d['guild_id'], d['channel_id'], id)
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}

export async function mirrorDiscordMessage(
  bot: Pick<Bot, 'hubUrl' | 'token'> & Partial<Pick<Bot, 'outbox'>>,
  input: { message?: Record<string, unknown>; edited?: Record<string, unknown>; deleted?: { id: string; channel_id: string } },
): Promise<{ mirrored: boolean }> {
  const message = input.message ?? input.edited
  const id = message?.['id'] ?? input.deleted?.id
  if (!bot.hubUrl || typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return { mirrored: false }
  if (input.edited && isMirroredPrompt(id)) return { mirrored: false }
  const route = `/hub/mirror/messages/${id}${input.edited ? '/edit' : ''}`
  const response = await (message
    ? bot.outbox?.put(route, 'PUT', JSON.stringify(message)) ?? hubJson(bot.token, `${bot.hubUrl}${route}`, message, 'PUT', 30_000)
    : bot.outbox?.put(route, 'DELETE') ?? hubRequest(bot.token, `${bot.hubUrl}${route}`, { method: 'DELETE' }, 30_000)
  ).catch((error: Error) => error)
  if (response instanceof Error || (!response.ok && response.status !== 404 && response.status !== 409)) logger.warn(`hub mirror of message ${id} failed: ${response instanceof Error ? response.message : response.status}`)
  return { mirrored: !(response instanceof Error) && response.ok }
}
