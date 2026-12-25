import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PermissionFlagsBits, type Guild } from 'discord.js'
import * as orm from 'drizzle-orm'

import type { Bot } from './bot.ts'
import type { KimakiDb } from './db.ts'
import { DbError, DiscordError } from './errors.ts'
import { memberCanUseKimaki } from './ingress.ts'
import { createLogger } from './logger.ts'
import { record, storedParts } from './merged-prompt.ts'
import { mayPass, rightsOf, type Circle } from './rights.ts'
import * as schema from './schema.ts'
import { answersHere, eventSessionId, isKimakiEvent, type ThreadEvent, type ThreadView } from './thread-reducer.ts'

const logger = createLogger('ASKERS')

const HEARD_KEPT = 1_000
const KEEP_MS = 90 * 24 * 60 * 60_000
const MEMBERS_MOST = 1_000
const MEMBERS_MS = 10 * 60_000
const WRITERS_MS = 60_000

export type AskerSource = 'hub' | 'discord' | 'peer' | 'claimed' | 'routine' | 'wake' | 'unknown'
export type Writers = { people: string[]; asking: string[]; bots: string[]; channels: number; unknown: number; circle: Circle }

const text = (value: unknown) => (typeof value === 'string' ? value : null)
const idOf = (promptId: string) => promptId.replace(/^msg_discord_/, '').replace(/_f\d+$/, '')

export function sameGround(a: string, b: string): boolean {
  const inside = (outer: string, inner: string) => inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep)
  return inside(a, b) || inside(b, a)
}
const realPath = (directory: string) => fs.promises.realpath(directory).catch(() => path.resolve(directory))

export function peerFolders(bot: Pick<Bot, 'peerDataDirs'>): { channel_id: string; directory: string }[] {
  return bot.peerDataDirs.flatMap((dir) => {
    try {
      const db = new DatabaseSync(path.join(dir, 'kimaki.db'), { readOnly: true })
      try {
        return db.prepare("SELECT channel_id, directory FROM channel_directories WHERE channel_type = 'text' ORDER BY rowid").all() as { channel_id: string; directory: string }[]
      } finally {
        db.close()
      }
    } catch (error) {
      logger.warn('the folders of the other chat', error)
      return []
    }
  })
}

export function createAskers({ db }: { db: KimakiDb }) {
  const { askers } = schema
  let bot: Bot | null = null
  const heard = new Map<string, string>()
  const members = new Map<string, { at: number; list: Promise<Awaited<ReturnType<Guild['members']['list']>> | Error> }>()
  const grounds = new Map<string, { at: number; writers: Promise<Writers | null> }>()
  let last: Promise<unknown> = Promise.resolve()
  const write = (operation: string, run: () => Promise<unknown>) => {
    last = last.then(run).catch((cause) => logger.warn(new DbError({ operation, cause })))
  }

  function membersOf(guild: Guild) {
    const known = members.get(guild.id)
    if (known && Date.now() - known.at < MEMBERS_MS) return known.list
    const list = guild.members.list({ limit: MEMBERS_MOST }).catch((cause) => new DiscordError({ operation: `list the members of ${guild.id}`, cause }))
    members.set(guild.id, { at: Date.now(), list })
    return list
  }

  async function writersOf(b: Bot, channelId: string): Promise<Writers | null> {
    const own = await db.query.channel_directories.findMany({ where: { channel_type: 'text' } })
    const folder = own.find((row) => row.channel_id === channelId)?.directory
    if (!folder) return null
    const ground = await realPath(folder)
    const channels = new Set<string>([channelId])
    for (const row of [...own, ...peerFolders(b)]) if (sameGround(ground, await realPath(row.directory))) channels.add(row.channel_id)
    const [people, asking, bots] = [new Set<string>(), new Set<string>(), new Set<string>()]
    let circle: Circle = { writers: [], readers: [], unknown: 1 }
    let unknown = 0
    for (const id of channels) {
      const found = await channelCircle(b, id)
      if (id === channelId && found) circle = found.circle
      if (!found) {
        unknown++
        continue
      }
      for (const person of found.circle.writers) people.add(person)
      for (const person of found.asking) asking.add(person)
      for (const other of found.bots) bots.add(other)
    }
    return { people: [...people].sort(), asking: [...asking].sort(), bots: [...bots].sort(), channels: channels.size, unknown, circle }
  }

  async function channelCircle(b: Bot, id: string): Promise<{ circle: Circle; asking: string[]; bots: string[] } | null> {
    const channel = b.discord.channels.cache.get(id)
    if (!channel || channel.isDMBased() || channel.isThread()) return null
    const list = await membersOf(channel.guild)
    if (list instanceof Error || list.size >= MEMBERS_MOST) return null
    const [writers, readers, asking, bots]: string[][] = [[], [], [], []]
    for (const member of list.values()) {
      const can = channel.permissionsFor(member)
      if (!can.has(PermissionFlagsBits.ViewChannel)) continue
      const writes = can.any([PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads])
      if (member.user.bot) {
        if (writes) bots!.push(member.id)
        continue
      }
      readers!.push(member.id)
      if (!writes) continue
      writers!.push(member.id)
      if (memberCanUseKimaki(b, member)) asking!.push(member.id)
    }
    return { circle: { writers: writers!.sort(), readers: readers!.sort(), unknown: 0 }, asking: asking!, bots: bots! }
  }

  function writers(threadId: string): Promise<Writers | null> {
    if (!bot) return Promise.resolve(null)
    const channel = bot.discord.channels.cache.get(threadId)
    const channelId = (channel?.isThread() ? channel.parentId : null) ?? threadId
    const known = grounds.get(channelId)
    if (known && Date.now() - known.at < WRITERS_MS) return known.writers
    const found = writersOf(bot, channelId).catch((error: Error) => { logger.warn(`who can write in ${channelId}`, error); return null })
    grounds.set(channelId, { at: Date.now(), writers: found })
    return found
  }

  function sourceOf(messageId: string, userId: string | null, metadata: unknown): AskerSource {
    if (userId && heard.get(messageId) === userId) return bot?.hubGateway ? 'hub' : 'discord'
    const { discord, sender } = record(metadata)
    const home = text(record(discord)['home'])
    if (home && home !== bot?.home) return 'peer'
    const kind = record(sender)['kind']
    if (kind === 'routine' || kind === 'wake') return kind
    return userId ? 'claimed' : 'unknown'
  }

  return {
    start(started: Bot) {
      bot = started
      write('delete old askers', () => db.delete(askers).where(orm.lt(askers.at, new Date(Date.now() - KEEP_MS))))
    },

    heard(id: string, userId: string) {
      heard.set(id, userId)
      if (heard.size > HEARD_KEPT) heard.delete(heard.keys().next().value!)
    },

    observe(view: ThreadView, event: ThreadEvent) {
      if (isKimakiEvent(event)) return
      const sessionId = eventSessionId(event)
      if (!answersHere(view, sessionId)) return
      const threadId = bot?.store.getState().sessionThreads[sessionId] ?? view.channelId
      if (event.type === 'session.inbox.enqueued') {
        const { item, inboxID } = event.data
        if (item.type !== 'user' || storedParts(item.payload.metadata)) return
        const discord = record(record(item.payload.metadata)['discord'])
        const userId = text(discord['userId'])
        const id = text(discord['messageId']) ?? idOf(inboxID)
        const row = {
          message_id: id, session_id: sessionId, thread_id: threadId, user_id: userId, username: text(discord['username']),
          source: sourceOf(id, userId, item.payload.metadata), from_session: text(record(record(item.payload.metadata)['sender'])['sessionId']),
          at: new Date(), read_at: null, writers: null, rights: null, passes: null,
        }
        write('keep who asked', () => db.insert(askers).values(row).onConflictDoNothing())
        if (row.from_session && row.from_session !== sessionId) {
          write('keep whether it may come here', async () => {
            const from = bot?.store.getState().sessionThreads[row.from_session!]
            const [source, target] = [from ? await writers(from) : null, await writers(threadId)]
            const passes = source && target ? mayPass(source.circle, target.circle) : null
            await db.update(askers).set({ passes: passes ? `${passes.ask ? 'ask' : 'no ask'}, ${passes.answer ? 'answer' : 'no answer'}` : 'unknown sender' }).where(orm.and(orm.eq(askers.session_id, sessionId), orm.eq(askers.message_id, id)))
          })
        }
      }
      if (event.type === 'session.inbox.delivered') {
        const { inboxID } = event.data
        if (inboxID.startsWith('msg_fork_notice_')) return
        const parts = view.inbox.find((item) => item.inboxID === inboxID)?.parts?.map((part) => idOf(part.id)) ?? [(view.btws[sessionId]?.pending[inboxID] ?? view.inbox.find((item) => item.inboxID === inboxID))?.messageId ?? idOf(inboxID)]
        const readAt = new Date()
        write('keep when it was read', async () => {
          const found = await writers(threadId)
          const rights = found && bot?.mentions ? rightsOf({ writers: found.people, unknown: found.unknown }, bot.mentions.isOwner) : null
          const told = { read_at: readAt, writers: JSON.stringify(found), rights }
          for (const id of parts) await db.insert(askers).values({ message_id: id, session_id: sessionId, thread_id: threadId, user_id: null, username: null, source: 'unknown', from_session: null, at: readAt, passes: null, ...told })
            .onConflictDoUpdate({ target: [askers.session_id, askers.message_id], set: told })
        })
      }
    },

    settled: () => last,
  }
}

export type Askers = ReturnType<typeof createAskers>
