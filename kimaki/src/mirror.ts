import fs from 'node:fs'
import path from 'node:path'

import { MessageFlags } from 'discord-api-types/v10'
import { ActivityType, ChannelType, Events, Routes, type AnyThreadChannel, type DMChannel, type NonThreadGuildBasedChannel } from 'discord.js'

import { oc, readMarker, textChannel, type Bot, type SessionMarker } from './bot.ts'
import { discordSource, getJson } from './hub-icons.ts'
import { hubJson, hubRequest } from './hub-sender.ts'
import { isCaptionlessUpload, replayPeerMedia, type MirroredPrompt } from './queue.ts'
import { hubHasUpload, originalImageType, readIngressFile } from './mirror-files.ts'
import { attachmentName, sourceId } from './voice-note.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { heldRoutineReceipts } from './held-routine.ts'
import * as schema from './schema.ts'
import { channelForDirectory } from './sessions.ts'
import { copyForHub, rememberHubThread } from './discord-copy.ts'
import { isBusy, type ThreadEvent } from './thread-reducer.ts'
import { readPeerDb } from './peer-db.ts'
import { routineTitle } from './routine-title.ts'
import { onPlansChanged } from './plans-changed.ts'

const logger = createLogger('MIRROR')

export function isPeerMarker(bot: Pick<Bot, 'peerDataDirs'>, marker: SessionMarker | null): boolean {
  return Boolean(marker?.dataDir && bot.peerDataDirs.includes(path.resolve(marker.dataDir)))
}

export async function adoptPeerSession(bot: Bot, { sessionId, held }: { sessionId: string; held: readonly ThreadEvent[] }): Promise<string | null> {
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) {
    logger.warn(`cannot read session ${sessionId}`, info)
    return null
  }
  const marker = readMarker(info.metadata)
  if (info.parentID || !isPeerMarker(bot, marker)) return null
  const peerThread = typeof marker?.fields['threadId'] === 'string' ? marker.fields['threadId'] : null
  const peerChannel = typeof marker?.fields['channelId'] === 'string' ? marker.fields['channelId'] : null
  if (!peerThread || peerThread === peerChannel) return null
  if (!bot.hubUrl && copyForHub(bot, { thread: peerThread, channel: peerChannel }) !== 'all') {
    logger.log(`session ${sessionId} stays on the hub: the Discord copy is off for thread ${peerThread}`)
    return null
  }
  if (marker?.fields['btw'] === true) return adoptPeerBtw(bot, { sessionId, source: info.fork?.sessionID, held })
  const isNew = held[0]?.type === 'session.created'
  const directory = info.location.directory
  const title = (info.title ?? 'Untitled').replace(/\s+/g, ' ').slice(0, 100)

  const known = peerChannel
    ? await bot.db.query.channel_directories.findFirst({ where: { channel_id: peerChannel } }).catch(() => undefined)
    : undefined
  if (known && bot.hubUrl) {
    await hubPut(bot, `/hub/mirror/channels/${peerThread}`, { id: peerThread, guild_id: known.guild_id, type: 11, name: title, parent_id: known.channel_id })
  }
  const same = known ? await bot.discord.channels.fetch(peerThread).catch(() => null) : null
  const bound = same?.isThread() && same.parentId === known?.channel_id ? { thread: same, channelId: same.parentId, created: false } : await (async () => {
    const channelId = known ? known.channel_id : await channelForDirectory(bot, directory)
    if (channelId instanceof Error) return channelId
    const channel = await textChannel(bot, channelId)
    if (channel instanceof Error) return channel
    const thread = await channel.threads.create({ name: title, autoArchiveDuration: 1440 }).catch((cause: Error) => cause)
    if (thread instanceof Error) return thread
    return { thread, channelId, created: true }
  })()
  if (bound instanceof Error) {
    logger.warn(`no thread for session ${sessionId}`, bound)
    return null
  }
  const threadId = bound.thread.id
  if (!bot.hubUrl && bound.created) rememberHubThread(bot, threadId, { thread: peerThread, channel: peerChannel })
  const saved = await bot.db
    .insert(schema.thread_sessions)
    .values({ thread_id: threadId, session_id: sessionId, source: 'kimaki' })
    .onConflictDoUpdate({ target: schema.thread_sessions.thread_id, set: { session_id: sessionId } })
    .catch((cause: Error) => cause)
  if (saved instanceof Error) {
    logger.warn(`cannot save the thread of session ${sessionId}`, saved)
    return null
  }
  const history = !isNew && bound.created
    ? await oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, order: 'desc', limit: 100 }))
    : null
  const importedPeer = !isNew && !bound.created && bot.hubUrl && bot.home ? peerThread : null
  const first: ThreadEvent[] = isNew
    ? [...held]
    : history && !(history instanceof Error)
      ? [{ type: 'kimaki.replay', messages: [...history.data].reverse(), ...(bot.hubUrl && { mirrorFromThread: peerThread }), note: '-# Mirrored session: messages here and in the other chat reach the same agent.' }]
      : importedPeer ? heldRoutineReceipts(held, sessionId, importedPeer, bot.home) : []
  await bot.eventLoop.bind({ threadId, sessionId, channelId: bound.channelId, directory, isNew, first })
  if (!isNew) {
    if (bot.hubUrl && bot.home) {
      for (const e of held) {
        if (e.type !== 'session.inbox.enqueued' || e.data.sessionID !== sessionId || e.data.item.type !== 'user') continue
        const effect = replayPeerMedia(e.data.item.payload, { threadId: peerThread, home: bot.home })
        if (effect && isCaptionlessUpload(effect.mirror)) bot.effects.run(threadId, [effect])
      }
    }
    const hydrated = await bot.eventLoop.syncThread(threadId, importedPeer)
    if (hydrated instanceof Error) logger.warn(`hydrate ${threadId}`, hydrated)
  }
  logger.log(`mirrored session ${sessionId} in thread ${threadId}${bound.created ? '' : ' (same ID)'}`)
  return threadId
}

async function adoptPeerBtw(bot: Bot, { sessionId, source, held }: { sessionId: string; source: string | undefined; held: readonly ThreadEvent[] }): Promise<string | null> {
  const threadId = source && bot.store.getState().sessionThreads[source]
  if (!threadId) return null
  const saved = await bot.db
    .insert(schema.btw_sessions)
    .values({ session_id: sessionId, thread_id: threadId })
    .onConflictDoNothing()
    .catch((cause: Error) => cause)
  if (saved instanceof Error) {
    logger.warn(`cannot save the thread of side question ${sessionId}`, saved)
    return null
  }
  bot.eventLoop.bindBtw({ threadId, sessionId, first: held })
  logger.log(`side question ${sessionId} mirrored in thread ${threadId}`)
  return threadId
}

async function hubPut(bot: Pick<Bot, 'hubUrl' | 'token' | 'outbox'>, pathname: string, body: unknown): Promise<boolean> {
  if (!bot.hubUrl) return false
  const raw = body instanceof FormData || body instanceof Uint8Array
  if (bot.outbox) return (await bot.outbox.put(pathname, 'PUT', raw ? body : JSON.stringify(body))).ok
  const response = await hubRequest(bot.token, `${bot.hubUrl}${pathname}`, {
    method: 'PUT',
    headers: { ...(!raw && { 'content-type': 'application/json' }), ...(body instanceof Uint8Array && { 'content-type': 'application/octet-stream' }) },
    body: raw ? (body as FormData | Uint8Array) : JSON.stringify(body),
  }, 30_000).catch((error: Error) => error)
  if (response instanceof Error || !response.ok) {
    logger.warn(`hub PUT ${pathname} failed: ${response instanceof Error ? response.message : `${response.status} ${(await response.text().catch(() => '')).slice(0, 200)}`}`)
    return false
  }
  return true
}

const DISCORD_EPOCH = 1_420_070_400_000

function voiceSource(dir: string, messageId: string, id: string) {
  return sourceId.test(messageId) && sourceId.test(id) ? path.join(dir, 'attachments', messageId, `voice-${id}`) : null
}

export async function cacheVoiceSource(dir: string, messageId: string, id: string, audio: Buffer) {
  const file = voiceSource(dir, messageId, id)
  if (!file || !audio.length) return
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    .then(() => fs.promises.writeFile(tmp, audio, { mode: 0o600, flag: 'wx' }))
    .then(() => fs.promises.rename(tmp, file))
    .catch(async () => {
      logger.warn(`voice source unavailable for mirror of ${messageId}; keeping the transcript`)
      await fs.promises.unlink(tmp).catch(() => undefined)
    })
}

type HubMirror = Pick<Bot, 'hubUrl' | 'token' | 'peerDataDirs' | 'outbox'>
type Upload = { id: string; filename: string; content_type?: string; duration_secs?: number; data: Buffer }

async function voiceUpload(bot: HubMirror, prompt: MirroredPrompt): Promise<Upload | null> {
  const note = prompt.voiceNote
  if (!note?.attachment) return null
  const { id, name, contentType } = note.attachment
  for (const dir of bot.peerDataDirs) {
    const file = voiceSource(dir, prompt.messageId, id)
    if (!file) continue
    const data = await fs.promises.readFile(file).catch(() => null)
    if (data?.length) return { id, filename: attachmentName(name), content_type: contentType, ...(note.durationSecs !== undefined && { duration_secs: note.durationSecs }), data }
  }
  return null
}

async function putPrompt(bot: HubMirror, threadId: string, prompt: MirroredPrompt, edited: string | null) {
  const note = prompt.voiceNote
  const captionless = isCaptionlessUpload(prompt)
  if (captionless && !edited && await hubHasUpload(bot, threadId, prompt)) return true
  const audio = await voiceUpload(bot, prompt)
  const files: Upload[] = []
  for (const [index, file] of (note && !audio ? [] : prompt.files).entries()) {
    const data = captionless ? await readIngressFile(bot.peerDataDirs, prompt.messageId, index, file) : await fs.promises.readFile(file.path).catch(() => null)
    if (captionless && !data) {
      logger.warn(`missing original file for captionless mirror ${prompt.messageId}`)
      return false
    }
    if (data) {
      const type = file.contentType ?? (captionless ? originalImageType(data) : undefined)
      files.push({ id: file.id ?? String(index), filename: attachmentName(file.name), ...(type && { content_type: type }), data })
    }
  }
  if (audio) files.push(audio)
  const voice = { ...(note?.durationSecs !== undefined && { duration_secs: note.durationSecs }), ...(audio && { attachment_id: audio.id }) }
  const payload = {
    id: prompt.messageId,
    channel_id: threadId,
    author: { id: prompt.userId, username: prompt.username },
    content: prompt.text,
    timestamp: new Date(Number(BigInt(prompt.messageId) >> 22n) + DISCORD_EPOCH).toISOString(),
    ...(edited && { edited_timestamp: edited }),
    type: 0,
    ...(note && { flags: MessageFlags.IsVoiceMessage, ...(Object.keys(voice).length > 0 && { voice_note: voice }) }),
    attachments: files.map(({ data, ...info }) => ({ ...info, size: data.length })),
  }
  const route = `/hub/mirror/messages/${prompt.messageId}`
  if (!files.length) return hubPut(bot, route, payload)
  const form = new FormData()
  form.append('payload_json', JSON.stringify(payload))
  files.forEach((file, index) => form.append(`files[${index}]`, new Blob([new Uint8Array(file.data)], { type: file.content_type ?? 'application/octet-stream' }), file.filename))
  return hubPut(bot, route, form)
}

const mirroredPrompts = new Map<string, { threadId: string; prompt: MirroredPrompt; edited: string | null; written: Promise<boolean> }>()

export const isMirroredPrompt = (messageId: string) => mirroredPrompts.has(messageId)

export function mirrorPrompt(bot: HubMirror) {
  return (threadId: string, prompt: MirroredPrompt) => {
    const prev = mirroredPrompts.get(prompt.messageId)
    const copy = prev?.edited && prev.prompt.voiceNote ? prev : { threadId, prompt, edited: null }
    const write = () => putPrompt(bot, copy.threadId, copy.prompt, copy.edited)
    const written = prev ? prev.written.then(write) : write()
    mirroredPrompts.set(prompt.messageId, { ...copy, written })
    if (mirroredPrompts.size > 500) mirroredPrompts.delete(mirroredPrompts.keys().next().value!)
    return written
  }
}

export async function syncPeerChannels(bot: Bot): Promise<void> {
  if (!bot.hubUrl) return
  type Row = { channel_id: string; directory: string; channel_type: string; guild_id: string | null }
  const rows: Row[] = []
  for (const dir of bot.peerDataDirs) {
    const read = await readPeerDb(dir, "SELECT channel_id, directory, channel_type, guild_id FROM channel_directories WHERE channel_type = 'text'")
    if (read instanceof Error) {
      logger.warn(`cannot read the project channels of ${dir}`, read)
      continue
    }
    for (const row of read ?? []) rows.push({ channel_id: String(row['channel_id']), directory: String(row['directory']), channel_type: String(row['channel_type']), guild_id: row['guild_id'] ? String(row['guild_id']) : null })
  }
  const mine = new Set((await bot.db.query.channel_directories.findMany().catch(() => [])).map((row) => row.channel_id))
  const missing = rows.filter((row) => !mine.has(row.channel_id))
  if (missing.length === 0) return
  const source = await discordSource(bot.peerDataDirs)
  const discordApi = 'https://discord.com/api/v10'
  const headers = source ? { authorization: `Bot ${source.token}`, 'user-agent': 'DiscordBot (https://github.com/remorses/kimaki, 1)' } : null
  const joined = new Set<string>()
  let added = 0
  for (const row of missing) {
    const discordChannel = !row.guild_id && headers ? await getJson(`${discordApi}/channels/${row.channel_id}`, headers) : null
    const guildId = row.guild_id ?? (typeof discordChannel?.['guild_id'] === 'string' ? discordChannel['guild_id'] : null)
    if (!guildId) continue
    if (!joined.has(guildId)) {
      const guild = headers ? await getJson(`${discordApi}/guilds/${guildId}`, headers) : null
      if (!(await hubPut(bot, `/hub/mirror/guilds/${guildId}`, { name: typeof guild?.['name'] === 'string' ? guild['name'] : '' }))) continue
      joined.add(guildId)
      const icon = typeof guild?.['icon'] === 'string' ? await fetch(`https://cdn.discordapp.com/icons/${guildId}/${guild['icon']}.png?size=256`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null
      if (icon) await hubPut(bot, `/hub/mirror/guilds/${guildId}/icon`, new Uint8Array(icon))
    }
    const exists = await bot.discord.channels.fetch(row.channel_id).catch(() => null)
    if (!exists && headers) {
      const channel = discordChannel ?? await getJson(`${discordApi}/channels/${row.channel_id}`, headers)
      if (!channel) continue
      const parent = typeof channel['parent_id'] === 'string' ? await getJson(`${discordApi}/channels/${channel['parent_id']}`, headers) : null
      if (parent && !(await hubPut(bot, `/hub/mirror/channels/${String(parent['id'])}`, parent))) continue
      if (!(await hubPut(bot, `/hub/mirror/channels/${row.channel_id}`, channel))) continue
    }
    const saved = await bot.db
      .insert(schema.channel_directories)
      .values({ channel_id: row.channel_id, directory: row.directory, channel_type: 'text', guild_id: guildId })
      .onConflictDoNothing()
      .catch((error: Error) => error)
    if (saved instanceof Error) logger.warn(`cannot save project channel ${row.channel_id}`, saved)
    else added++
  }
  logger.log(`project channels from the other chat: ${added} added, in ${joined.size} hub guild(s)`)
}

export type MirroredRoutine = { id: string; prompt: string; schedule: string; channel_id: string | null; thread_id: string | null; agent: string | null; model: string | null; next_run: string; status: string; title?: string }

async function routinesIn(dir: string): Promise<MirroredRoutine[] | Error> {
  const routines: MirroredRoutine[] = []
  const read = await readPeerDb(dir, "SELECT id, status, schedule_kind, run_at, cron_expr, timezone, next_run_at, prompt_preview, payload_json, channel_id, thread_id, project_directory FROM scheduled_tasks WHERE status IN ('planned', 'running') ORDER BY next_run_at")
  if (read instanceof Error) return read
  for (const row of read ?? []) {
    const payload = (() => {
      try {
        return JSON.parse(String(row['payload_json'])) as Record<string, unknown>
      } catch {
        return {}
      }
    })()
    const model = payload['model']
    const title = await routineTitle({ name: payload['name'], prompt: String(payload['prompt'] ?? row['prompt_preview']), directory: row['project_directory'] ? String(row['project_directory']) : null })
    const schedule = row['schedule_kind'] === 'cron' ? `${String(row['cron_expr'])}${row['timezone'] ? ` (${String(row['timezone'])})` : ''}` : `at ${String(row['run_at'])}`
    routines.push({
      id: String(row['id']),
      prompt: String(row['prompt_preview']),
      schedule,
      channel_id: row['channel_id'] ? String(row['channel_id']) : null,
      thread_id: row['thread_id'] ? String(row['thread_id']) : typeof payload['threadId'] === 'string' ? payload['threadId'] : null,
      agent: typeof payload['agent'] === 'string' ? payload['agent'] : null,
      model: typeof model === 'string' ? model : model && typeof model === 'object' && 'id' in model ? `${String((model as Record<string, unknown>)['providerID'])}/${String((model as Record<string, unknown>)['id'])}` : null,
      next_run: String(row['next_run_at']),
      status: String(row['status']),
      ...(title && { title }),
    })
  }
  return routines
}

export function watchRoutines(bot: Bot): () => void {
  const hub = { hubUrl: bot.hubGateway, token: bot.token, outbox: bot.outbox }
  if (!hub.hubUrl) return () => undefined
  const known = new Map<string, MirroredRoutine[]>()
  const inThisChat = ({ channel_id, thread_id }: MirroredRoutine) => [channel_id, thread_id].some((id) => id !== null && bot.discord.channels.cache.has(id))
  let last = ''
  const look = async () => {
    const routines: MirroredRoutine[] = []
    const ids = new Set<string>()
    for (const dir of [bot.dataDir, ...bot.peerDataDirs]) {
      const read = await routinesIn(dir)
      if (!(read instanceof Error)) known.set(dir, read)
      for (const routine of known.get(dir) ?? []) {
        if (dir === bot.dataDir && !inThisChat(routine)) continue
        const id = ids.has(routine.id) ? `${routine.id} (${path.basename(dir)})` : routine.id
        ids.add(id)
        routines.push({ ...routine, id })
      }
    }
    const body = JSON.stringify({ routines })
    if (body === last) return
    last = body
    await hubPut(hub, '/hub/mirror/routines', { routines })
  }
  let looking = Promise.resolve()
  const lookAgain = () => { looking = looking.then(look).catch((error: Error) => logger.warn('the plans were not told to the hub', error)) }
  lookAgain()
  const unwatch = onPlansChanged(bot, lookAgain)
  const timer = setInterval(lookAgain, 60_000)
  timer.unref()
  return () => {
    clearInterval(timer)
    unwatch()
  }
}

type PeerRoute = 'buttons' | 'upload-request' | 'upload' | 'mirror.echo' | 'mirror.channel' | 'mirror.message' | 'mirror.presences' | 'post' | 'choice.claim' | 'copy.settings' | 'copy.pairs' | 'job.set' | 'job.done' | 'job.remove' | 'secret.asked' | 'secret.stale' | 'sleep.changed' | 'queue.replacing' | 'session.archived' | 'session.wrote'

export function fanOutToPeers(bot: Pick<Bot, 'peerDataDirs'>, route: PeerRoute, input: Record<string, unknown>): void {
  void tellPeers(bot, route, input)
}

export async function tellPeers(bot: Pick<Bot, 'peerDataDirs'>, route: PeerRoute, input: Record<string, unknown>, timeoutMs = 60_000): Promise<string[]> {
  const reasons = await Promise.all(bot.peerDataDirs.map(async (dataDir) => {
    const answer = await callPeerBot({ dataDir, route, input, timeoutMs })
    if (!answer || answer.ok) return null
    logger.warn(`${route} on the other chat failed: ${answer.reason}`)
    return answer.reason
  }))
  return reasons.filter((reason): reason is string => reason !== null)
}

export async function replacing(bot: Bot, { threadId, inboxIDs, status, merged }: { threadId: string; inboxIDs: readonly string[]; status: string; merged?: { ids: readonly string[]; into: string } }) {
  if (!inboxIDs.length) return
  markReplaced(bot, { threadId, inboxIDs, status, merged })
  const sessionId = bot.store.getState().roots[threadId]
  if (sessionId) await tellPeers(bot, 'queue.replacing', { sessionId, inboxIDs, status, ...(merged && { merged }) }, 3_000)
}
export function markReplaced(bot: Bot, { threadId, inboxIDs, status, merged }: Parameters<typeof replacing>[1]) {
  bot.eventLoop.dispatch(threadId, { type: 'kimaki.queue.replacing', inboxIDs, status })
  if (merged) bot.features.queues.merging(merged.ids, { threadId, into: merged.into })
}

export async function askPeers<T>(bot: Pick<Bot, 'peerDataDirs'>, route: 'buttons' | 'choice.claim' | 'briefing.answers', input: Record<string, unknown>, timeoutMs = 15_000): Promise<T | null> {
  for (const dataDir of bot.peerDataDirs) {
    const answer = await callPeerBot({ dataDir, route, input, timeoutMs })
    if (answer && !answer.ok) logger.warn(`${route} on the other chat failed: ${answer.reason}`)
    if (answer?.ok && answer.data !== null) return answer.data as T
  }
  return null
}

export function watchRenames(bot: Bot, { sweepAfterMs = 90_000 }: { sweepAfterMs?: number } = {}): () => void {
  if (bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const projectChannels = async () => new Set((await bot.db.query.channel_directories.findMany({ columns: { channel_id: true } }).catch(() => [])).map((row) => row.channel_id))
  const told = new Map<string, string>()
  const changed = (id: string, name: string) => {
    if (told.get(id) === name) return false
    told.set(id, name)
    return true
  }
  const onThread = (_before: AnyThreadChannel, after: AnyThreadChannel) => {
    if (!after.parentId || !changed(after.id, after.name)) return
    void projectChannels().then((channels) => {
      if (!channels.has(after.parentId!)) return
      fanOutToPeers(bot, 'mirror.channel', { channel: threadForMirror(after) })
      logger.log(`thread ${after.id} renamed on Discord to "${after.name}": told the other chat`)
    })
  }
  const onChannel = (_before: DMChannel | NonThreadGuildBasedChannel, after: DMChannel | NonThreadGuildBasedChannel) => {
    if (!('name' in after) || !changed(after.id, after.name)) return
    void projectChannels().then(async (channels) => {
      const mirrored = channels.has(after.id) || (after.type === ChannelType.GuildCategory && [...after.children.cache.keys()].some((id) => channels.has(id)))
      if (!mirrored) return
      const channel = await bot.discord.rest.get(Routes.channel(after.id)).catch(() => null)
      if (!channel) return logger.warn(`channel ${after.id} was renamed on Discord and could not be read`)
      fanOutToPeers(bot, 'mirror.channel', { channel })
      logger.log(`channel ${after.id} renamed on Discord to "${after.name}": told the other chat`)
    })
  }
  bot.discord.on(Events.ThreadUpdate, onThread)
  bot.discord.on(Events.ChannelUpdate, onChannel)
  const catchUp = setTimeout(() => void sweepThreadNames(bot, told), sweepAfterMs)
  catchUp.unref()
  return () => {
    clearTimeout(catchUp)
    bot.discord.off(Events.ThreadUpdate, onThread)
    bot.discord.off(Events.ChannelUpdate, onChannel)
  }
}

export async function sweepThreadNames(bot: Bot, told = new Map<string, string>()): Promise<number> {
  const channels = new Set((await bot.db.query.channel_directories.findMany({ columns: { channel_id: true } }).catch(() => [])).map((row) => row.channel_id))
  let sent = 0
  for (const channel of bot.discord.channels.cache.values()) {
    if (!channel.isThread() || !channel.parentId || !channels.has(channel.parentId) || channel.archived) continue
    told.set(channel.id, channel.name)
    fanOutToPeers(bot, 'mirror.channel', { channel: threadForMirror(channel) })
    sent++
    await new Promise((settle) => setTimeout(settle, 40))
  }
  if (sent > 0) logger.log(`thread names: ${sent} open thread(s) passed to the other chat`)
  return sent
}

export function threadForMirror(thread: AnyThreadChannel): Record<string, unknown> {
  const archivedAt = thread.archiveTimestamp ?? thread.createdTimestamp ?? Date.now()
  return {
    id: thread.id,
    guild_id: thread.guildId,
    type: thread.type,
    name: thread.name,
    parent_id: thread.parentId,
    owner_id: thread.ownerId,
    thread_metadata: {
      archived: thread.archived === true,
      auto_archive_duration: thread.autoArchiveDuration ?? 1440,
      archive_timestamp: new Date(archivedAt).toISOString(),
      locked: thread.locked === true,
      ...(thread.invitable !== null && { invitable: thread.invitable }),
      ...(thread.createdTimestamp && { create_timestamp: new Date(thread.createdTimestamp).toISOString() }),
    },
    ...(thread.lastMessageId && { last_message_id: thread.lastMessageId }),
    ...(thread.messageCount !== null && { message_count: thread.messageCount }),
    ...(thread.memberCount !== null && { member_count: thread.memberCount }),
    ...(thread.totalMessageSent !== null && { total_message_sent: thread.totalMessageSent }),
    ...(thread.rateLimitPerUser !== null && { rate_limit_per_user: thread.rateLimitPerUser }),
    flags: thread.flags.bitfield,
  }
}

export async function mirrorChannel(bot: Pick<Bot, 'hubUrl' | 'token' | 'outbox'>, channel: Record<string, unknown>): Promise<{ mirrored: boolean }> {
  const id = channel['id']
  if (!bot.hubUrl || typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return { mirrored: false }
  const route = `/hub/mirror/channels/${id}?known=1`
  const response = await (bot.outbox?.put(route, 'PUT', JSON.stringify(channel)) ??
    hubJson(bot.token, `${bot.hubUrl}${route}`, channel, 'PUT', 30_000)).catch((error: Error) => error)
  if (response instanceof Error || (!response.ok && response.status !== 404)) logger.warn(`hub mirror of channel ${id} failed: ${response instanceof Error ? response.message : response.status}`)
  return { mirrored: !(response instanceof Error) && response.ok }
}

export async function sendToPeers(bot: Pick<Bot, 'peerDataDirs'>, route: 'upload', input: Record<string, unknown>, timeoutMs = 120_000): Promise<boolean> {
  const results = await Promise.all(bot.peerDataDirs.map(async (dataDir) => {
    const answer = await callPeerBot({ dataDir, route, input, timeoutMs })
    if (answer && !answer.ok) logger.warn(`${route} on the other chat failed: ${answer.reason}`)
    return answer?.ok === true
  }))
  return results.includes(true)
}

export async function followPeerPrompt(bot: HubMirror & { effects: Pick<Bot['effects'], 'editEcho'> }, { messageId, text }: { messageId: string; text: string | null }): Promise<{ followed: boolean }> {
  if (!bot.hubUrl) return { followed: await bot.effects.editEcho(messageId, text) }
  const mirrored = mirroredPrompts.get(messageId)
  if (!mirrored) return { followed: false }
  if (text === null) {
    mirroredPrompts.delete(messageId)
    await mirrored.written
    if (bot.outbox) return {followed:(await bot.outbox.put(`/hub/mirror/messages/${messageId}`, 'DELETE')).ok}
    const response = await hubRequest(bot.token, `${bot.hubUrl}/hub/mirror/messages/${messageId}`, { method: 'DELETE' }, 30_000).catch(() => null)
    return { followed: Boolean(response?.ok) }
  }
  const { threadId, prompt } = mirrored
  if (prompt.voiceNote && !text.trim()) return { followed: await mirrored.written }
  const updated = { ...prompt, text, ...(prompt.voiceNote && { voiceNote: { ...prompt.voiceNote, transcript: text } }) }
  const edited = new Date().toISOString()
  const written = mirrored.written.then(() => putPrompt(bot, threadId, updated, edited))
  mirroredPrompts.set(messageId, { threadId, prompt: updated, edited, written })
  return { followed: await written }
}

export function watchHubStatus(bot: Pick<Bot, 'hubGateway' | 'discord' | 'store'>): () => void {
  if (!bot.hubGateway) return () => undefined
  let shown = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  const update = (readyShard?: number) => {
    if (!bot.discord.user) return
    const busy = Object.values(bot.store.getState().threads).filter(isBusy).length
    const state = busy === 0 ? 'Idle' : `Working in ${busy} thread${busy === 1 ? '' : 's'}`
    if (state === shown && readyShard === undefined) return
    bot.discord.user.setPresence({
      ...(state === shown && { shardId: readyShard }),
      activities: [{ type: ActivityType.Custom, name: 'Custom Status', state }],
    })
    shown = state
  }
  bot.discord.on(Events.ShardReady, update)
  update()
  const off = bot.store.subscribe(() => {
    timer ??= setTimeout(() => {
      timer = null
      update()
    }, 2_000)
  })
  return () => {
    off()
    bot.discord.off(Events.ShardReady, update)
    if (timer) clearTimeout(timer)
  }
}
