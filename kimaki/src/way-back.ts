import { isCoordinatorChannel, oc, type Bot } from './bot.ts'
import { actionsWith, saveAction } from './delivery-store.ts'
import { ConfigError } from './errors.ts'
import { lastRunMessages } from './last-run.ts'
import { createLogger } from './logger.ts'
import { byItself, firstId, storedParts } from './merged-prompt.ts'
import { promptIdForMessage, send } from './prompt.ts'
import { listLinks } from './session-links.ts'
import { shownThere } from './thread-questions.ts'
import { finalAnswer, formatDuration, formatTokens, sessionUsage } from './session-events.ts'
import { plannedWake } from './sleeps.ts'
import { isBusy, isKimakiEvent, type ThreadEvent, type ThreadView } from './thread-reducer.ts'

const logger = createLogger('WAY-BACK')
const OWED = 'owes:'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const MOST_ANSWER = 1_000
const SHELLS_MS = 30 * MINUTE
const SETTLES_MS = 3_000
const MOST_TURNS = 12
const ROUNDS_MS = 60 * MINUTE
const LONG_TOKENS = 400_000
const STILL_MS = 60 * MINUTE

type Owed = { threadId: string; sessionId: string; prompt: string; to: string; asker?: string; at: number; wake?: number; idleSince?: number }

const BY_ITSELF = '-# Sent by Kimaki, as its run ended without a message to you.'
const more = (threadId: string) => `${BY_ITSELF} All of it: kimaki session read ${threadId}`

export const asks = (text: string) => !text.includes(BY_ITSELF) && /\S\?(?=[\s"'”’)\]*_]|$)/.test(text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|https?:\/\/\S+|"[^"\n]{1,40}\?"|“[^”\n]{1,40}\?”/g, ' '))

const POLITE = new Set('ok okay thanks thank you so very much thx noted understood received acknowledged got it that this all great perfect good will do for the answer reply update info'.split(' '))
export const onlyThanks = (text: string) => {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}?]+/gu, ' ').trim().split(' ')
  return words.every((word) => POLITE.has(word)) && words.some((word) => /^(thank|thx|noted|understood|received|acknowledged|got)/.test(word))
}

export function createWayBack() {
  let bot: Bot | null = null
  let owed = new Map<string, Owed>()
  const asked = new Map<string, number>()
  const turns = new Map<string, { from: string; at: number }[]>()
  const warned = new Map<string, number>()
  const settling = new Set<string>()
  const timers = new Set<NodeJS.Timeout>()

  const pair = (a: string, b: string) => [a, b].sort().join(' ')
  const put = (id: string, entry?: Owed) => {
    saveAction(bot!, `${OWED}${id}`, entry)
    if (entry) owed.set(id, entry)
    else owed.delete(id)
  }
  const recent = (a: string, b: string) => (turns.get(pair(a, b)) ?? []).filter((turn) => Date.now() - turn.at < ROUNDS_MS)

  async function whyNot(b: Bot, sessionId: string): Promise<string | null> {
    const [active, listed] = await Promise.all([
      oc(b, 'session.active', (client) => client.session.active()),
      oc(b, 'message.list', (client) => client.message.list({ sessionID: sessionId, limit: 20, order: 'desc' })),
    ])
    if (active instanceof Error || listed instanceof Error || sessionId in active) return null
    const usage = sessionUsage([...listed.data].reverse()), still = usage ? Date.now() - usage.endedAt : 0
    return usage && usage.contextTokens > LONG_TOKENS && still > STILL_MS ? `it holds ${formatTokens(usage.contextTokens)} tokens and has been still for ${formatDuration(still)}` : null
  }

  async function before(b: Bot, { from, to, text, sessionId, target }: { from: string; to: string; text: string; sessionId?: string; target?: string }): Promise<ConfigError | null> {
    const answers = asked.has(`${to} ${from}`)
    if (!answers && onlyThanks(text)) return new ConfigError({ reason: 'Not sent: thanks or "noted" would only wake the other agent. Nothing more is needed' })
    const spoken = recent(from, to)
    if (spoken.length >= MOST_TURNS && spoken.at(-1)!.from !== from) return new ConfigError({ reason: 'Not sent: you two have gone back and forth six times in an hour without a word of the user. Stop here, and tell him in this chat in one line where it stands and what is still open' })
    if (!sessionId || !target || answers) return null
    const key = `${from} ${to}`
    if (Date.now() - (warned.get(key) ?? 0) < ROUNDS_MS) return null
    const links = await listLinks(b, sessionId)
    if (links instanceof Error || links.some((link) => link.sessionId === target)) return null
    const why = await whyNot(b, target)
    if (!why) return null
    warned.set(key, Date.now())
    return new ConfigError({ reason: `Not sent yet: ${why}, so waking its agent reads all of that again. Read it first: kimaki session read ${to}, with --find '<words>' for one thing. If the answer is not there, or the user named this thread himself, send it again` })
  }

  async function known(b: Bot, { from, to, text, sessionId, fromSession }: { from: string; to: string; text: string; sessionId: string; fromSession?: string }): Promise<boolean> {
    const askedAt = asked.get(`${to} ${from}`)
    if (!askedAt || !text.includes(BY_ITSELF)) return false
    const run = await lastRunMessages(b, sessionId), beginning = JSON.stringify(text.split('\n')[0]!.slice(0, 200).replace(/…$/, '')).slice(1, -1)
    if (run instanceof Error) return false
    return run.some((message) => message.type === 'assistant' && message.content.some((part) => {
      if (part.type !== 'tool' || (part.time.completed ?? 0) < askedAt) return false
      const command = JSON.stringify(part.state.input ?? '')
      return /kimaki session (?:read|wait)|--wait/.test(command) && (command.includes(from) || Boolean(fromSession && command.includes(fromSession))) && JSON.stringify(part).includes(beginning)
    }))
  }

  function passed(b: Bot, { from, to, text, prompt, asker, sessionId, wake, quiet = false, waits = false }: { from: string; to: string; text: string; prompt?: string; asker?: string; sessionId?: string; wake?: number | null; quiet?: boolean; waits?: boolean }): { asks: boolean; answers: boolean } {
    if (from === to) return { asks: false, answers: false }
    const spoken = recent(from, to)
    if (spoken.at(-1)?.from !== from) turns.set(pair(from, to), [...spoken, { from, at: Date.now() }])
    for (const [id, entry] of owed) if (entry.threadId === from && entry.to === to) put(id)
    const answers = asked.delete(`${to} ${from}`)
    if (quiet || answers || !asks(text)) return { asks: false, answers }
    asked.set(`${from} ${to}`, Date.now())
    if (prompt && sessionId && !waits && !isCoordinatorChannel(b, from)) put(prompt, { threadId: to, sessionId, prompt, to: from, ...(asker && { asker }), at: Date.now(), ...(wake && { wake }) })
    return { asks: !waits, answers }
  }

  function wroteElsewhere(b: Bot, { sessionId, to, asker, text, quiet }: { sessionId: string; to: string; asker?: string; text: string; quiet?: boolean }) {
    const from = b.store.getState().sessionThreads[sessionId]
    if (from) passed(b, { from, to, text, quiet })
    for (const [id, entry] of owed) if (entry.sessionId === sessionId && asker && entry.asker === asker) put(id)
  }

  const waitsFor = (view: ThreadView) =>
    Object.keys(view.forms).length > 0 || Object.keys(view.permissions).length > 0 || view.agentUi.some((prompt) => prompt.sessionId === view.sessionId) || Object.values(view.children).some((child) => child.running && child.background)

  async function settle(id: string) {
    const entry = owed.get(id), b = bot
    if (!b || !entry || settling.has(id)) return
    settling.add(id)
    try {
      const view = b.store.getState().threads[entry.threadId]
      if (view ? isBusy(view) || waitsFor(view) : false) return
      const [active, inbox, wake] = await Promise.all([
        oc(b, 'session.active', (client) => client.session.active()),
        oc(b, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: entry.sessionId })),
        plannedWake(b, entry.sessionId),
      ])
      if (active instanceof Error || inbox instanceof Error || entry.sessionId in active || inbox.length > 0 || (wake && wake !== entry.wake)) return
      if (view && Object.keys(view.shells).length > 0 && Date.now() - (entry.idleSince ?? Date.now()) < SHELLS_MS) {
        if (!entry.idleSince) put(id, { ...entry, idleSince: Date.now() })
        return
      }
      const parts = (message: { type: string; metadata?: unknown }) => (message.type === 'user' ? storedParts(message.metadata) : null) ?? []
      const mine = (message: { id: string; type: string; metadata?: unknown }) => [message, ...parts(message)].some(({ id }) => firstId(id) === firstId(entry.prompt))
      const messages = await lastRunMessages(b, entry.sessionId, mine)
      if (messages instanceof Error || owed.get(id) !== entry) return
      const at = messages.findIndex(mine), later = messages.slice(at + 1)
      const byPerson = later.some((message) => message.type === 'user' && !message.metadata?.['sender']) || (at >= 0 && parts(messages[at]!).some((part) => !byItself(part)))
      const last = later.findLast((message) => message.type === 'assistant')
      const text = finalAnswer(later)
      const why = at < 0 ? 'your message was taken out of its queue' : byPerson ? 'the user stepped in there, and it went on with what he said' : !last || (last.type === 'assistant' && last.error) ? 'its run was stopped or failed' : text ? null : 'its run ended without a word'
      const others = at < 0 ? 0 : parts(messages[at]!).length - 1
      const shown = why || (await shownThere(b, { from: entry.threadId, to: entry.to }))
      const said = !shown ? 'It has answered in its own chat, which not everybody here can see. Ask it for what you need.' : why ? `No answer: ${why}.` : `${others > 0 ? 'It read your message together with others. Its last words:\n\n' : ''}${text!.length > MOST_ANSWER ? `${text!.slice(0, MOST_ANSWER).trimEnd()}…` : text}`
      const sent = await send(b, { threadId: entry.to, prompt: `${said}\n\n${shown ? more(entry.threadId) : BY_ITSELF}`, senderSessionId: entry.sessionId }, { messageId: `back-${id}`, back: true }).catch((error: Error) => error)
      if (sent instanceof Error) {
        logger.warn(`thread ${entry.to} did not get the answer of ${entry.threadId}`, sent)
        if (sent instanceof ConfigError || Date.now() - entry.at > DAY) put(id)
      } else logger.log(`thread ${entry.to} got ${why ? 'the reason' : 'the answer'} of ${entry.threadId}, which sent none`)
    } finally { settling.delete(id) }
  }

  const later = (work: () => void) => {
    const timer = setTimeout(() => { timers.delete(timer); work() }, SETTLES_MS)
    timers.add(timer.unref())
  }

  return {
    before,
    isQuestion: ({ from, to, text }: { from: string; to: string; text: string }) => asks(text) && !asked.has(`${to} ${from}`),
    known,
    passed,
    wroteElsewhere,
    observe(view: ThreadView, event: ThreadEvent) {
      if (!bot || isKimakiEvent(event) || Reflect.get(event.data, 'sessionID') !== view.sessionId) return
      if (event.type === 'session.inbox.delivered') {
        const item = view.inbox.find((candidate) => candidate.inboxID === event.data.inboxID)
        const here = bot.store.getState().sessionThreads[view.sessionId]
        if (here && item && (!item.sent || item.sent === 'click')) for (const key of turns.keys()) if (key.split(' ').includes(here)) turns.delete(key)
        return
      }
      if (!['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type)) return
      for (const [id, entry] of owed) if (entry.sessionId === view.sessionId) later(() => void settle(id))
    },
    start(b: Bot): () => void {
      bot = b
      owed = new Map(actionsWith<Owed>(b, OWED).map(({ id, value }) => [id.slice(OWED.length), value]))
      const look = setInterval(() => { for (const [id, entry] of owed) if (Date.now() - entry.at > MINUTE) void settle(id) }, MINUTE).unref()
      return () => {
        bot = null
        clearInterval(look)
        for (const timer of timers) clearTimeout(timer)
      }
    },
  }
}

export type WayBack = ReturnType<typeof createWayBack>
