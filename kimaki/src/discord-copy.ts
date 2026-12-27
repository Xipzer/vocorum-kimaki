import path from 'node:path'
import type { SessionInfo, SessionMessageInfo } from '@opencode/client'
import { Events } from 'discord.js'

import { oc, readMarker, type Bot } from './bot.ts'
import { shortDate } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { callBot } from './lock-server.ts'
import { fanOutToPeers } from './mirror.ts'
import { readState, saveState } from './fork-state.ts'
import { hubJson, hubRequest } from './hub-sender.ts'
import { oursNow, originsOf } from './run-origin.ts'
import type { Effect } from './thread-reducer.ts'

const logger = createLogger('COPY')

export type Copy = 'all' | 'own' | 'none'
export type CopySettings = { hub: boolean; channels: Record<string, boolean> }
type HubIds = { thread: string; channel: string | null }

const state = new Map<string, { settings: CopySettings | null; map: Map<string, HubIds> | null }>()
function of(bot: Pick<Bot, 'dataDir'>) {
  const key = path.resolve(bot.dataDir)
  let entry = state.get(key)
  if (!entry) state.set(key, (entry = { settings: loadSaved(bot.dataDir), map: null }))
  return entry
}

export function parseCopySettings(value: unknown): CopySettings | null {
  if (!value || typeof value !== 'object') return null
  const { hub, channels } = value as { hub?: unknown; channels?: unknown }
  if (typeof hub !== 'boolean') return null
  const entries = channels && typeof channels === 'object' ? Object.entries(channels as Record<string, unknown>) : []
  return { hub, channels: Object.fromEntries(entries.filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) }
}

export function resolveCopy(settings: CopySettings | null, { thread, channel }: { thread: string | null; channel: string | null }): Copy {
  const entry = settings && [thread, channel].find((id) => id && id in settings.channels)
  if (entry) return settings.channels[entry] ? 'all' : 'none'
  return !settings || settings.hub ? 'all' : 'own'
}

function ending(effect: Effect): Effect[] {
  if (effect.type === 'edit') return [{ type: 'edit', key: effect.key, messages: [], ...(effect.remove && { remove: true }), ...(effect.once && { once: effect.once }), ends: true }]
  return (effect.type === 'typing' && !effect.on) || (effect.type === 'thinking' && effect.phase === 'end') || effect.type === 'queue-now' ? [effect] : []
}

export function shownEffects(copy: Copy, effects: readonly Effect[], away: ReadonlySet<Effect>): Effect[] {
  if (copy === 'none') return []
  return copy === 'all' ? [...effects] : effects.flatMap((effect) => (away.has(effect) ? ending(effect) : [effect]))
}

const settingsFile = (dataDir: string) => path.join(dataDir, 'discord-copy.json')
function loadSaved(dataDir: string): CopySettings | null {
  try {
    return parseCopySettings(readState(settingsFile(dataDir)))
  } catch {
    return null
  }
}

const mapFile = (dataDir: string) => path.join(dataDir, 'hub-threads.json')
function hubMap(bot: Pick<Bot, 'dataDir'>): Map<string, HubIds> {
  const entry = of(bot)
  if (!entry.map) {
    try {
      entry.map = new Map(Object.entries(readState(mapFile(bot.dataDir)) as Record<string, HubIds>))
    } catch {
      entry.map = new Map()
    }
  }
  return entry.map
}

export function rememberHubThread(bot: Pick<Bot, 'dataDir' | 'peerDataDirs' | 'discord'>, discordThread: string, hub: HubIds, { tell = true }: { tell?: boolean } = {}): void {
  const map = hubMap(bot)
  if (discordThread === hub.thread) return
  const known = map.get(discordThread)?.thread === hub.thread
  map.set(discordThread, hub)
  saveState(mapFile(bot.dataDir), Object.fromEntries(map))
  if (tell && !known) fanOutToPeers(bot, 'copy.pairs', { copies: [{ copy: discordThread, thread: hub.thread, ...serverOf(bot, discordThread) }] })
}

export type ThreadCopy = { copy: string; thread: string; server?: string }

function serverOf({ discord }: Pick<Bot, 'discord'>, thread: string): { server?: string } {
  const channel = discord.channels.cache.get(thread)
  const server = channel ? ('guildId' in channel ? channel.guildId : null) : discord.guilds.cache.size === 1 ? discord.guilds.cache.firstKey() : null
  return server ? { server } : {}
}

export async function knownCopies(bot: Bot): Promise<ThreadCopy[]> {
  await learnHubThreads(bot)
  return [...hubMap(bot)].map(([copy, hub]) => ({ copy, thread: hub.thread, ...serverOf(bot, copy) }))
}

export async function sendCopies(bot: Pick<Bot, 'hubGateway' | 'token' | 'outbox'>, copies: readonly ThreadCopy[]): Promise<number> {
  if (!bot.hubGateway || copies.length === 0) return 0
  const put = async (batch: readonly ThreadCopy[]) => {
    const route = '/hub/mirror/thread-copies'
    const response = await (bot.outbox?.put(route, 'PUT', JSON.stringify({ copies: batch })) ??
      hubJson(bot.token, `${bot.hubGateway}${route}`, { copies: batch }, 'PUT', 30_000)).catch(() => null)
    const body = (await response?.json().catch(() => null)) as { added?: unknown; refused?: { copy?: unknown; thread?: unknown; message?: unknown }[]; message?: unknown; error?: unknown } | null
    for (const one of Array.isArray(body?.refused) ? body.refused : []) logger.warn(`thread copy ${String(one.copy)} of ${String(one.thread)} refused: ${String(one.message).slice(0, 120)}`)
    const said = String(body?.message ?? body?.error ?? '')
    return { response, added: typeof body?.added === 'number' ? body.added : 0, said }
  }
  let added = 0
  for (let at = 0; at < copies.length; at += 1000) {
    const batch = copies.slice(at, at + 1000)
    const sent = await put(batch)
    if (sent.response?.ok) { added += sent.added; continue }
    if (sent.response?.status === 404 && !/thread/i.test(sent.said)) {
      logger.warn('this hub takes no thread copies yet')
      return added
    }
    if (![403, 404, 409].includes(sent.response?.status ?? 0)) { logger.warn(`thread copies not sent: ${sent.response?.status ?? 'no answer'} ${sent.said.slice(0, 120)}`); return added }
    for (const pair of batch) {
      const one = await put([pair])
      if (one.response?.ok) added += one.added
      else logger.warn(`thread copy ${pair.copy} of ${pair.thread} refused: ${one.response?.status ?? 'no answer'} ${one.said.slice(0, 120)}`)
    }
  }
  return added
}

export async function syncCopies(bot: Bot): Promise<void> {
  if (!bot.hubGateway) return
  for (const dataDir of bot.peerDataDirs) {
    const known = await callBot({ dataDir, route: 'copy.pairs.read', input: {}, signal: AbortSignal.timeout(120_000) })
    if (known instanceof Error) continue
    const copies = known.data
    if (copies.length === 0) continue
    const added = await sendCopies(bot, copies)
    logger.log(`thread copies: ${copies.length} known, ${added} new on the hub`)
  }
}

export function copyOf(bot: Pick<Bot, 'dataDir' | 'discord' | 'hubGateway'>, discordId: string): Copy {
  if (bot.hubGateway) return 'all'
  const settings = of(bot).settings
  if (!settings) return 'all'
  const known = hubMap(bot).get(discordId)
  if (known) return resolveCopy(settings, known)
  const channel = bot.discord.channels.cache.get(discordId)
  const parent = channel && 'parentId' in channel && channel.isThread() ? channel.parentId : null
  return resolveCopy(settings, channel?.isThread() ? { thread: discordId, channel: parent } : { thread: null, channel: discordId })
}

export function runOurs({ store }: Pick<Bot, 'store'>, discordId: string): boolean {
  const { roots, threads } = store.getState()
  const view = threads[discordId]
  return view ? oursNow(view) : !roots[discordId]
}

export function showsRun(bot: Pick<Bot, 'dataDir' | 'discord' | 'hubGateway' | 'store'>, discordId: string, ours = runOurs(bot, discordId)): boolean {
  const copy = copyOf(bot, discordId)
  return copy === 'all' || (copy === 'own' && ours)
}

export async function runsShown(bot: Pick<Bot, 'opencode' | 'home'>, { sessionId, threadId, messages }: { sessionId: string; threadId: string | null; messages: readonly SessionMessageInfo[] }): Promise<boolean[]> {
  const place = { threadId, home: bot.home ?? null }
  const prompts = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, type: 'user', order: 'desc', limit: 50 }))
  const listed = new Set(messages.map(({ id }) => id))
  const before = prompts instanceof Error ? [] : prompts.data.filter(({ id }) => !listed.has(id)).reverse()
  return originsOf(messages, place, originsOf(before, place).at(-1) ?? null).map((ours) => ours === true)
}

export async function titleShown(bot: Bot, discordId: string, { id, parentID, time }: Pick<SessionInfo, 'id' | 'parentID' | 'time'>): Promise<boolean> {
  if (copyOf(bot, discordId) !== 'own') return true
  const place = { threadId: null, home: bot.home ?? null }
  const prompts = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: parentID ?? id, type: 'user', ...(parentID ? { order: 'desc', limit: 50 } : { order: 'asc', limit: 1 }) }))
  if (prompts instanceof Error) return false
  const before = parentID ? prompts.data.filter((prompt) => prompt.time.created <= time.created).reverse() : prompts.data
  return originsOf(before, place).at(-1) === true
}
export const untitled = (ms: number): string => `Conversation in Vocorum (${shortDate(ms)})`

export function copyForHub(bot: Pick<Bot, 'dataDir'>, ids: HubIds): Copy {
  return resolveCopy(of(bot).settings, ids)
}

export async function applyCopySettings(bot: Bot, settings: CopySettings): Promise<{ applied: true }> {
  const before = of(bot).settings
  if (JSON.stringify(before) === JSON.stringify(settings)) return { applied: true }
  saveState(settingsFile(bot.dataDir), settings)
  of(bot).settings = settings
  logger.log(`Discord copy: hub ${settings.hub ? 'on' : 'off'}, ${Object.values(settings.channels).filter((on) => !on).length} channel(s) or thread(s) off`)
  if (before || [settings.hub, ...Object.values(settings.channels)].includes(false)) bot.eventLoop.copyChanged?.()
  if (!settings.hub || Object.values(settings.channels).includes(false)) void learnHubThreads(bot)
  return { applied: true }
}

const checked = new WeakMap<Bot,Map<string,string>>()
async function learnHubThreads(bot: Bot): Promise<void> {
  const bindings = checked.get(bot) ?? new Map<string,string>()
  checked.set(bot, bindings)
  const map = hubMap(bot)
  const { roots } = bot.store.getState()
  for (const [thread, sessionId] of Object.entries(roots)) {
    if (map.has(thread) || bindings.get(thread) === sessionId) continue
    const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
    if (info instanceof Error) continue
    bindings.set(thread, sessionId)
    const marker = readMarker(info.metadata)
    const peerThread = marker?.fields['threadId']
    const peerChannel = marker?.fields['channelId']
    if (marker?.dataDir && bot.peerDataDirs.includes(path.resolve(marker.dataDir)) && typeof peerThread === 'string' && peerThread !== thread) {
      rememberHubThread(bot, thread, { thread: peerThread, channel: typeof peerChannel === 'string' ? peerChannel : null }, { tell: false })
    }
  }
}

export function startCopySettings(bot: Bot): () => void {
  if (!bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const hub = bot.hubGateway
  const send = (settings: CopySettings) => fanOutToPeers(bot, 'copy.settings', { settings })
  const load = async () => {
    const response = await hubRequest(bot.token, `${hub}/hub/discord-copy`).catch(() => null)
    const settings = response?.ok ? parseCopySettings(await response.json().catch(() => null)) : null
    if (settings) send(settings)
    else logger.warn(`Discord copy settings not read (${response ? `HTTP ${response.status}` : 'no answer'}); the Discord side keeps its last ones`)
  }
  void load()
  const onReady = () => void load()
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'DISCORD_COPY_UPDATE') return
    const settings = parseCopySettings(packet.d)
    if (settings) send(settings)
  }
  bot.discord.on(Events.ShardResume, onReady)
  bot.discord.on(Events.Raw, onRaw)
  const timer = setInterval(() => void load(), 15 * 60_000)
  return () => {
    clearInterval(timer)
    bot.discord.off(Events.ShardResume, onReady)
    bot.discord.off(Events.Raw, onRaw)
  }
}

export async function pullCopySettings(bot: Bot): Promise<void> {
  if (bot.hubGateway) return
  for (const dataDir of bot.peerDataDirs) {
    const read = await callBot({ dataDir, route: 'copy.read', input: {}, signal: AbortSignal.timeout(15_000) })
    const settings = read instanceof Error ? null : parseCopySettings(read.data)
    if (settings) return void applyCopySettings(bot, settings)
  }
}

export async function readCopySettings(bot: Bot): Promise<CopySettings | null> {
  if (!bot.hubGateway) return of(bot).settings
  const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/discord-copy`).catch(() => null)
  return response?.ok ? parseCopySettings(await response.json().catch(() => null)) : null
}
