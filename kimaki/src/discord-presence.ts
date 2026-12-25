import { Events, GatewayIntentBits, IntentsBitField, Routes, type Client, type Presence } from 'discord.js'

import type { Bot } from './bot.ts'
import { hubJson } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { fanOutToPeers } from './mirror.ts'

const logger = createLogger('PRESENCE')
const PRESENCE_FLAGS = (1 << 12) | (1 << 13)
const BATCH_MS = 2_000
const WHOLE_EVERY_MS = 10 * 60_000

export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'offline'
export type GuildPresences = { guild_id: string; presences: Array<{ user_id: string; status: PresenceStatus }>; whole: boolean }

export async function addPresenceIntent(discord: Client, { token, timeoutMs = 5_000 }: { token?: string; timeoutMs?: number } = {}): Promise<boolean> {
  if (token) discord.rest.setToken(token)
  const app = await discord.rest.get(Routes.currentApplication(), { signal: AbortSignal.timeout(timeoutMs) }).catch((error: Error) => error)
  if (app instanceof Error) {
    logger.warn(`presence intent not checked (${app.message}): not asked for`)
    return false
  }
  const flags = Number((app as { flags?: unknown }).flags ?? 0)
  if (!(flags & PRESENCE_FLAGS)) return false
  discord.options.intents = new IntentsBitField(discord.options.intents).add(GatewayIntentBits.GuildPresences)
  logger.log('the application has the Presence intent: Discord presence goes to the hub')
  return true
}

export async function dropPresenceIntent(discord: Client): Promise<boolean> {
  const intents = new IntentsBitField(discord.options.intents)
  if (!intents.has(GatewayIntentBits.GuildPresences)) return false
  discord.options.intents = intents.remove(GatewayIntentBits.GuildPresences)
  const ws = (discord as unknown as { ws?: { _ws?: { destroy: (options: { code: number; reason: string }) => Promise<void> } | null } }).ws
  if (ws?._ws) {
    await ws._ws.destroy({ code: 1000, reason: 'Login again without the Presence intent' }).catch(() => undefined)
    ws._ws = null
  }
  return true
}

function isBot(discord: Client, presence: Pick<Presence, 'userId' | 'user'>): boolean {
  if (presence.userId === discord.user?.id) return true
  return (presence.user ?? discord.users.cache.get(presence.userId))?.bot === true
}

function statusOf(presence: Pick<Presence, 'status'> | null | undefined): PresenceStatus {
  const status = presence?.status
  return status === 'online' || status === 'idle' || status === 'dnd' ? status : 'offline'
}

export function wholeGuild(discord: Client, guildId: string): GuildPresences | null {
  const guild = discord.guilds.cache.get(guildId)
  if (!guild) return null
  const presences = [...guild.presences.cache.values()]
    .filter((presence) => !isBot(discord, presence) && statusOf(presence) !== 'offline')
    .map((presence) => ({ user_id: presence.userId, status: statusOf(presence) }))
  return { guild_id: guildId, presences, whole: true }
}

export function watchPresences(bot: Pick<Bot, 'discord' | 'hubGateway' | 'peerDataDirs'>, { batchMs = BATCH_MS }: { batchMs?: number } = {}): () => void {
  const discord = bot.discord
  if (bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const asked = () => new IntentsBitField(discord.options.intents).has(GatewayIntentBits.GuildPresences)
  const tell = (list: GuildPresences | null) => {
    if (list) fanOutToPeers(bot, 'mirror.presences', list)
  }
  const wholeAll = () => {
    if (!asked() || !discord.isReady()) return
    for (const id of discord.guilds.cache.keys()) tell(wholeGuild(discord, id))
  }
  const pending = new Map<string, Map<string, PresenceStatus>>()
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    timer = null
    for (const [guildId, changes] of pending) tell({ guild_id: guildId, presences: [...changes].map(([user_id, status]) => ({ user_id, status })), whole: false })
    pending.clear()
  }
  const onPresence = (before: Presence | null, after: Presence) => {
    if (!after.guild || isBot(discord, after) || statusOf(before) === statusOf(after)) return
    const changes = pending.get(after.guild.id) ?? new Map<string, PresenceStatus>()
    changes.set(after.userId, statusOf(after))
    pending.set(after.guild.id, changes)
    timer ??= setTimeout(flush, batchMs)
  }
  const onGuild = (guild: { id: string }) => {
    if (asked()) tell(wholeGuild(discord, guild.id))
  }
  discord.on(Events.PresenceUpdate, onPresence)
  discord.on(Events.GuildCreate, onGuild)
  discord.on(Events.ClientReady, wholeAll)
  const first = setTimeout(wholeAll, 15_000)
  const again = setInterval(wholeAll, WHOLE_EVERY_MS)
  first.unref()
  again.unref()
  wholeAll()
  return () => {
    clearTimeout(first)
    clearInterval(again)
    if (timer) clearTimeout(timer)
    discord.off(Events.PresenceUpdate, onPresence)
    discord.off(Events.GuildCreate, onGuild)
    discord.off(Events.ClientReady, wholeAll)
  }
}

export async function mirrorPresences(bot: Pick<Bot, 'discord' | 'hubUrl' | 'token'>, list: GuildPresences): Promise<{ mirrored: boolean }> {
  if (!bot.hubUrl || !bot.discord.guilds.cache.has(list.guild_id)) return { mirrored: false }
  const response = await hubJson(bot.token, `${bot.hubUrl}/hub/mirror/presences`, list, 'PUT', 30_000).catch((error: Error) => error)
  if (response instanceof Error || !response.ok) logger.warn(`hub presence of guild ${list.guild_id} not taken: ${response instanceof Error ? response.message : response.status}`)
  return { mirrored: !(response instanceof Error) && response.ok }
}
