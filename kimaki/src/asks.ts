import { ChannelType } from 'discord.js'
import * as orm from 'drizzle-orm'

import { mask } from './mask-secrets.ts'
import { oc, type Bot } from './bot.ts'
import type { KimakiDb } from './db.ts'
import { ConfigError, DbError } from './errors.ts'
import { createLogger } from './logger.ts'
import { record } from './merged-prompt.ts'
import { ASKS_HEAD } from './plugin/asks.ts'
import { stripQueueSuffix } from './routes.ts'
import * as schema from './schema.ts'
import { maskSecrets } from './secret-mask.ts'
import { localTimestamp, stripTurnContext } from './system-prompt.ts'
import { answersHere, eventSessionId, isKimakiEvent, type ThreadEvent, type ThreadView } from './thread-reducer.ts'

const logger = createLogger('ASKS')

const ONE_ASK_WORDS = 25
const KEPT_CHARS = 200
const TOLD = 10
const ARRIVING_MS = 60_000
const KEEP_CLOSED_MS = 90 * 24 * 60 * 60_000

export const ASK_STATES = ['open', 'doing', 'done', 'waiting-you', 'waiting-agent', 'not-doing'] as const
export type AskState = (typeof ASK_STATES)[number]
const NEED_NOTE: ReadonlySet<string> = new Set(['done', 'not-doing', 'waiting-you', 'waiting-agent'])
const OPEN = ['open', 'doing', 'waiting-you', 'waiting-agent']
export const CLOSED = ['done', 'not-doing', 'split', 'withdrawn']

export type Ask = typeof schema.asks.$inferSelect

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length
function kept(text: string): string {
  const line = mask(maskSecrets(text)).replace(/\s+/g, ' ').trim()
  const chars = [...line]
  return chars.length > KEPT_CHARS ? `${chars.slice(0, KEPT_CHARS - 1).join('')}…` : line
}

export function isPrivate(bot: Pick<Bot, 'discord'>, threadId: string): boolean {
  const type = bot.discord.channels.cache.get(threadId)?.type
  return type !== ChannelType.PublicThread && type !== ChannelType.AnnouncementThread && type !== ChannelType.GuildText
}

const sourceOf = (promptId: string) => promptId.replace(/^msg_discord_/, '').replace(/_f\d+$/, '')

export function askOf({ text, metadata }: { text: string; metadata: unknown }) {
  const { discord: raw, sender: from, merged, corrects } = record(metadata)
  const discord = record(raw)
  const sender = from ? record(from) : null
  const [source, threadId] = [discord['messageId'], discord['threadId']]
  if (merged || corrects || typeof source !== 'string' || typeof threadId !== 'string' || (sender && sender['clicked'] !== true)) return null
  const own = discord['said'] ?? record(discord['voiceNote'])['transcript']
  const said = typeof own === 'string' ? own : stripTurnContext(text)
  return { source, threadId, said: sender ? said.replace(/^User clicked: /, '') : said, private: discord['private'] === true }
}

function line(ask: Ask): string {
  const said = ask.words === null ? `message ${ask.source} (private, so its words are not kept here)` : JSON.stringify(ask.words)
  return `${ask.n} · ${localTimestamp(ask.created_at.getTime())}${ask.state === 'open' ? '' : ` · ${ask.state}${ask.note ? `: ${ask.note}` : ''}`} · ${said}`
}

export function asksNote(open: readonly Ask[], arrived: Ask | null, told = 0): string | null {
  const parts: string[] = []
  if (open.length > 0) {
    parts.push(
      'Still open from before, oldest first:',
      ...open.slice(0, TOLD).map(line),
      ...(open.length > TOLD ? [`and ${open.length - TOLD} more: \`kimaki ask list\``] : []),
      "Say what became of each: `kimaki ask set <number> done --note 'what proves it'`, or doing, waiting-you, waiting-agent, not-doing. One he takes back or that was answered is done too.",
    )
  }
  if (told > 0) parts.push(`${told}${open.length > 0 ? ' more' : ''} still open that you were told of: \`kimaki ask list\`.`)
  if (arrived) parts.push(arrived.words === null ? `This message is ask ${arrived.n}. When all it asks is done: \`kimaki ask set ${arrived.n} done --note 'what proves it'\`.` : `This message is ask ${arrived.n}. If it asks several things, list them before you start, one short line each: \`kimaki ask split ${arrived.n} 'first' 'second'\`. Then close each when it is done, or ask ${arrived.n} itself if it is one thing.`)
  return parts.length > 0 ? `${ASKS_HEAD}, kept by Kimaki. ${parts.join('\n')}]` : null
}

export function createAsks({ db }: { db: KimakiDb }) {
  const { asks } = schema
  let last: Promise<unknown> = Promise.resolve()
  function inTurn<T>(operation: string, run: () => Promise<T>): Promise<T | DbError> {
    const next = last.then(run).catch((cause) => new DbError({ operation, cause }))
    last = next
    return next
  }
  const of = (sessionId: string) => orm.eq(asks.session_id, sessionId)
  const told = new Map<string, Map<number, string>>()
  const standing = (ask: Ask) => `${ask.state === 'queued' || ask.state === 'reading' ? 'open' : ask.state} ${ask.note ?? ''}`
  const move = (where: orm.SQL | undefined, state: string, note: string | null = null) => db.update(asks).set({ state, note, updated_at: new Date() }).where(where)
  const watched = (operation: string, run: () => Promise<unknown>) => void inTurn(operation, run).then((result) => { if (result instanceof Error) logger.warn(result) })

  async function add(sessionId: string, rows: Pick<Ask, 'part_of' | 'source' | 'thread_id' | 'words' | 'length' | 'state'>[]): Promise<Ask[]> {
    const [top] = await db.select({ n: orm.max(asks.n) }).from(asks).where(of(sessionId))
    const now = new Date()
    return db.insert(asks).values(rows.map((row, index) => ({ ...row, session_id: sessionId, n: (top?.n ?? 0) + index + 1, note: null, created_at: now, updated_at: now }))).returning()
  }

  const endTurn = (sessionId: string, answered: boolean) => watched('close the asks of a run', async () => {
    const read = orm.and(of(sessionId), orm.eq(asks.state, 'reading'))
    if (answered) await move(orm.and(read, orm.lte(asks.length, ONE_ASK_WORDS)), 'done', 'answered')
    await move(read, 'open')
  })

  return {
    start: () => watched('delete old asks', () => db.delete(asks).where(orm.and(orm.inArray(asks.state, CLOSED), orm.lt(asks.updated_at, new Date(Date.now() - KEEP_CLOSED_MS))))),

    arrive: ({ sessionId, text, metadata, view, private: hidden }: { sessionId: string; text: string; metadata: unknown; view: ThreadView | undefined; private: boolean }) => inTurn('keep an ask', async () => {
      const btw = view?.btws[sessionId]
      if (view && (!(btw ? btw.running : view.turn) || record(record(metadata)['discord'])['interrupted'])) {
        const waits = new Set((btw ? Object.keys(btw.pending).map((inboxID) => ({ inboxID, parts: [] })) : view.inbox).flatMap((item) => [item.inboxID, ...(item.parts ?? []).map((part) => part.id)]).map(sourceOf))
        const lost = await db.select().from(asks).where(orm.and(of(sessionId), orm.inArray(asks.state, ['queued', 'reading'])))
        for (const ask of lost) if (ask.state === 'reading' || (!waits.has(ask.source) && Date.now() - ask.updated_at.getTime() > ARRIVING_MS)) await move(orm.and(of(sessionId), orm.eq(asks.n, ask.n)), 'open')
      }
      const said = askOf({ text, metadata })
      const known = said && (await db.select().from(asks).where(orm.and(of(sessionId), orm.eq(asks.source, said.source))).orderBy(asks.n).limit(1))[0]
      const arrived = known ?? (said ? (await add(sessionId, [{ part_of: null, source: said.source, thread_id: said.threadId, words: hidden || said.private ? null : kept(said.said), length: wordCount(said.said), state: 'queued' }]))[0]! : null)
      if (known?.state === 'withdrawn' || known?.state === 'open') await move(orm.and(of(sessionId), orm.eq(asks.n, known.n)), 'queued')
      const open = await db.select().from(asks).where(orm.and(of(sessionId), orm.inArray(asks.state, OPEN))).orderBy(asks.n)
      const before = told.get(sessionId) ?? new Map<number, string>(), fresh = open.filter((ask) => before.get(ask.n) !== standing(ask))
      const shown = arrived && arrived.length > ONE_ASK_WORDS && !known ? arrived : null
      told.set(sessionId, new Map([...open, ...(shown ? [shown] : [])].map((ask) => [ask.n, standing(ask)])))
      const same = fresh.length === 0 && before.size === open.length
      return { note: asksNote(fresh, shown, same ? 0 : open.length - fresh.length) }
    }),

    observe(view: ThreadView, event: ThreadEvent) {
      if (isKimakiEvent(event)) return
      const sessionId = eventSessionId(event)
      if (!answersHere(view, sessionId)) return
      const answered = sessionId !== view.sessionId || view.turn?.texted !== false
      switch (event.type) {
        case 'session.inbox.delivered':
        case 'session.inbox.cancelled': {
          const item = view.inbox.find((candidate) => candidate.inboxID === event.data.inboxID)
          const sources = (item?.parts ?? [{ id: event.data.inboxID }]).map((part) => sourceOf(part.id))
          const mine = orm.and(of(sessionId), orm.inArray(asks.source, sources))
          if (event.type === 'session.inbox.cancelled') return watched('withdraw an ask', () => move(orm.and(mine, orm.eq(asks.state, 'queued')), 'withdrawn'))
          if (item?.delivery === 'queue') endTurn(sessionId, answered)
          return watched('read an ask', () => move(orm.and(mine, orm.inArray(asks.state, ['queued', 'withdrawn'])), 'reading'))
        }
        case 'session.compaction.ended':
          told.delete(sessionId)
          return
        case 'session.execution.succeeded':
          return endTurn(sessionId, answered)
        case 'session.execution.failed':
          return endTurn(sessionId, false)
        case 'session.execution.interrupted':
          return event.data.reason === 'shutdown' ? undefined : endTurn(sessionId, false)
      }
    },

    again: (sessionId: string) => inTurn('tell the asks again', async () => {
      const open = await db.select().from(asks).where(orm.and(of(sessionId), orm.notInArray(asks.state, [...CLOSED, 'queued']))).orderBy(asks.n)
      told.set(sessionId, new Map(open.map((ask) => [ask.n, standing(ask)])))
      return asksNote(open.map((ask) => (ask.state === 'reading' ? { ...ask, state: 'open' } : ask)), null)
    }),

    changed: (source: string, text: string | null) => watched('follow a changed message', async () => {
      if (text === null) return db.update(asks).set({ words: null, note: null, state: 'withdrawn', updated_at: new Date() }).where(orm.eq(asks.source, source))
      const words = stripQueueSuffix(text.trim()).text
      if (!words) return
      await db.update(asks).set({ words: orm.sql`CASE WHEN ${asks.words} IS NULL THEN NULL ELSE ${kept(words)} END`, length: wordCount(words), updated_at: new Date() })
        .where(orm.and(orm.eq(asks.source, source), orm.isNull(asks.part_of), orm.notInArray(asks.state, CLOSED)))
    }),

    list: ({ sessionId, all }: { sessionId?: string; all: boolean }) => inTurn('list asks', () => db.select().from(asks)
      .where(orm.and(sessionId ? of(sessionId) : undefined, all ? undefined : orm.notInArray(asks.state, CLOSED))).orderBy(asks.created_at, asks.n)),

    split: ({ sessionId, n, texts }: { sessionId: string; n: number; texts: readonly string[] }) => inTurn('split an ask', async () => {
      const one = orm.and(of(sessionId), orm.eq(asks.n, n))
      const [ask] = await db.select().from(asks).where(one)
      if (!ask) return new ConfigError({ reason: `There is no ask ${n} in this session: kimaki ask list` })
      if (ask.words === null) return new ConfigError({ reason: `Ask ${n} is from a private conversation, whose words are not kept: close it as one` })
      if (ask.state === 'split') return new ConfigError({ reason: `Ask ${n} is split already: kimaki ask list` })
      const parts = await add(sessionId, texts.map((text) => ({ part_of: n, source: ask.source, thread_id: ask.thread_id, words: kept(text), length: wordCount(text), state: 'open' })))
      await move(one, 'split')
      return parts
    }),

    set: ({ sessionId, n, state, note }: { sessionId: string; n: number; state: AskState; note?: string }) => inTurn('set an ask', async () => {
      if (NEED_NOTE.has(state) && !note) return new ConfigError({ reason: `${state} needs --note: ${state === 'done' ? 'what proves it' : state === 'not-doing' ? 'why not' : 'what it waits for'}` })
      const [ask] = await db.select().from(asks).where(orm.and(of(sessionId), orm.eq(asks.n, n), orm.ne(asks.state, 'split')))
      if (!ask) return new ConfigError({ reason: `There is no ask ${n} in this session: kimaki ask list` })
      if (ask.state === 'withdrawn') return new ConfigError({ reason: `Ask ${n} was taken back or deleted: there is nothing to say of it` })
      return (await move(orm.and(of(sessionId), orm.eq(asks.n, n)), state, note && ask.words !== null ? kept(note) : null).returning())[0]!
    }),
  }
}

export function asksAfterCompaction(bot: Bot, event: ThreadEvent) {
  if (event.type !== 'session.compaction.ended') return
  const sessionID = event.data.sessionID, threadId = bot.store.getState().sessionThreads[sessionID]
  if (!threadId || !bot.store.getState().threads[threadId]?.turn) return
  void (async () => {
    const note = await bot.features.asks.again(sessionID)
    const told = note && !(note instanceof Error) ? await oc(bot, 'session.synthetic', (client) => client.session.synthetic({ sessionID, text: note, description: 'What is still open', metadata: { source: 'asks' }, resume: false })) : note
    if (told instanceof Error) logger.warn(`session ${sessionID} was not told what is open`, told)
  })()
}

export type Asks = ReturnType<typeof createAsks>
