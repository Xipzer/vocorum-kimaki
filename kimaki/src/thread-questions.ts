import crypto from 'node:crypto'
import { Events } from 'discord.js'

import { fetchConversation, oc, type Bot } from './bot.ts'
import { actionsWith, saveAction } from './delivery-store.ts'
import { ConfigError } from './errors.ts'
import { hubJson, hubRequest, hubSender, transient } from './hub-sender.ts'
import type { SendInput } from './lock-routes.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { lastRunMessages } from './last-run.ts'
import { dispatch, handOver, layDown, promptIdForMessage, stopRun } from './prompt.ts'
import type { RemoteResult } from './remote-send.ts'
import { originOf } from './queue.ts'
import { standingOf, takenBefore } from './remote-wait.ts'
import { finalAnswer, type Message } from './session-events.ts'
import { linkRemote } from './session-links.ts'
import { plannedWake } from './sleeps.ts'
import { stripQueueSuffix } from './routes.ts'
import { attribute, harmless } from './thread-chat.ts'
import { isBusy, isKimakiEvent, type ThreadEvent, type ThreadView } from './thread-reducer.ts'

const logger = createLogger('QUESTIONS')
export const QUESTIONS_FEATURE = 'questions-v1'
export const MAY_FEATURE = 'agent-sends-v1'
const STOP = 'QUESTION_STOP'
const OWED = 'question-in:'
const NEWS = 'question-news:'
const MOST_TEXT = 20_000
const FOLLOWS_MS = 3_000
const SHELLS_MS = 60 * 60_000
const LOOK_MS = 60_000
const DAY_MS = 24 * SHELLS_MS

type Reason = 'person' | 'halted' | 'replaced' | 'error' | 'restart' | 'refused' | 'empty'
type End = { state: 'answered'; text: string } | { state: 'failed'; reason: Reason }
type Owed = { threadId: string; sessionId: string; prompt: string; begun: boolean; older: string[]; at: number; last?: string; idleSince?: number; end?: End }
type News = { threadId: string; prompt: string; quiet: boolean; at: number }

const told = new WeakMap<object, boolean>()
const judges = new WeakMap<object, boolean>()
export const hubTakesQuestions = (bot: Bot) => told.get(bot.discord) === true

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})
const isId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,64}$/.test(id)

const said = (body: Record<string, unknown>, status: number) => (typeof body['error'] === 'string' ? body['error'] : `Vocorum answered ${status}`)

async function askHub(bot: Bot, question: { from: string; to: string; text: string; answer: false; fyi?: boolean; itself?: boolean; session?: string }): Promise<Error | Record<string, unknown>> {
  return postHub(bot, '/hub/questions', { key: crypto.randomUUID(), ...question })
}

async function postHub(bot: Bot, path: string, body: Record<string, unknown>, unsaid = 'It is not known whether it was sent: look there before you send it again'): Promise<Error | Record<string, unknown>> {
  let response: Response | Error = new Error('not asked')
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt))
    response = await hubJson(bot.token, `${bot.hubGateway}${path}`, body, 'POST').catch((error: Error) => error)
    if (!(response instanceof Error) && !transient(response.status)) break
  }
  if (response instanceof Error) return new ConfigError({ reason: `Vocorum did not answer: ${response.message}. ${unsaid}` })
  const answer = record(await response.json().catch(() => null))
  return response.ok ? answer : new ConfigError({ reason: `${said(answer, response.status)}${response.status === 404 ? ' Nothing was sent: tell the user so here in one line.' : ''}` })
}

export async function mayWrite(bot: Bot, { sessionId, from: given, to, itself }: { sessionId?: string; from?: string; to: string; itself?: boolean }): Promise<Error | null> {
  const from = (sessionId && bot.store.getState().sessionThreads[sessionId]) || given
  if (!from || from === to) return null
  if (bot.hubGateway) {
    const answer = judges.get(bot.discord) ? await postHub(bot, '/hub/questions/may', { from, to, ...(itself && { itself }) }, 'Nothing was sent: try again in a minute') : null
    return answer instanceof Error ? answer : null
  }
  for (const dataDir of bot.peerDataDirs) {
    const answer = await callPeerBot({ dataDir, route: 'send.may', input: { from, to, ...(itself && { itself }) }, timeoutMs: 40_000 })
    if (answer?.ok) return typeof record(answer.data)['no'] === 'string' ? new ConfigError({ reason: String(record(answer.data)['no']) }) : null
  }
  return null
}

export async function shownThere(bot: Bot, { from, to }: { from: string; to: string }): Promise<boolean> {
  if (bot.hubGateway) {
    if (!judges.get(bot.discord)) return true
    const answer = await postHub(bot, '/hub/questions/shown', { from, to })
    return !(answer instanceof Error) && answer['shown'] === true
  }
  for (const dataDir of bot.peerDataDirs) {
    const answer = await callPeerBot({ dataDir, route: 'send.shown', input: { from, to }, timeoutMs: 40_000 })
    if (answer?.ok) return record(answer.data)['shown'] === true
  }
  return bot.peerDataDirs.length === 0
}

const named = (name: unknown) => (typeof name === 'string' ? { title: attribute(name) } : {})

export async function sendByHub(bot: Bot, input: SendInput, itself = false): Promise<Error | RemoteResult | null> {
  const from = input.senderSessionId && bot.store.getState().sessionThreads[input.senderSessionId]
  if (!hubTakesQuestions(bot) || !input.threadId || !from) return null
  if (input.files?.length) return new ConfigError({ reason: 'Files cannot go to a thread of another computer this way yet. Say in the text what is in them' })
  const answer = await askHub(bot, { from, to: input.threadId, text: stripQueueSuffix(input.prompt.trim()).text, answer: false, ...(input.fyi && { fyi: true }), ...(itself && { itself }), session: input.senderSessionId })
  if (answer instanceof Error) return answer
  if (typeof answer['id'] === 'string') return { threadId: input.threadId, sessionId: null, note: 'Your friend\'s side reads it first and sends the answer when it likes. It comes here as a message by itself: do not wait or look for it. Tell the user in one line that you asked, and end your turn.' }
  const messageId = String(answer['message']), machine = String(answer['computer'])
  const sessionId = bot.store.getState().roots[from] ?? null
  if (sessionId) void linkRemote(bot, { sessionId, remote: { threadId: input.threadId, machine, ...named(answer['name']) } })
  let standing = await standingOf(bot, messageId)
  for (let attempt = 0; attempt < 10 && standing?.state === 'committed' && standing.online; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    standing = await standingOf(bot, messageId)
  }
  if (standing?.state === 'accepted') return { threadId: input.threadId, sessionId: null }
  if (standing?.state === 'failed') return new ConfigError({ reason: `${machine} did not take this message: ${standing.reason ?? 'no reason given'}` })
  return bot.features.remoteWaits.keep(bot, messageId, { channelId: input.threadId, requestId: '', machine, taken: false, sessionId, words: input.prompt })
}


const cut = (text: string) => (text.length > MOST_TEXT ? `${text.slice(0, MOST_TEXT)}…` : text)

function answerIn(messages: readonly Message[], prompt: string): { text: string | null; done: boolean } | null {
  const start = messages.findIndex((message) => message.id === prompt)
  if (start < 0) return null
  const rest = messages.slice(start + 1)
  const next = rest.findIndex((message) => message.type === 'user')
  const own = next < 0 ? rest : rest.slice(0, next)
  const last = own.findLast((message) => message.type === 'assistant')
  return { text: finalAnswer(own), done: last?.type === 'assistant' && last.time.completed !== undefined && !last.error && last.finish !== 'tool-calls' }
}

function sinceNotice(messages: readonly Message[]): string | null {
  const notice = messages.findLastIndex((message) => message.type === 'synthetic')
  return notice < 0 ? null : finalAnswer(messages.slice(notice + 1))
}

export function createThreadQuestions() {
  let registered: Bot | null = null
  function load(bot: Bot) {
    if (registered) return
    registered = bot
    for (const { id, value } of actionsWith<Owed & { local?: true }>(bot, OWED)) if (value.local) saveAction(bot, id)
    owed = new Map(actionsWith<Owed>(bot, OWED).map(({ id, value }) => [id.slice(OWED.length), value]))
    for (const id of owed.keys()) unsure.add(id)
  }
  let owed = new Map<string, Owed>()
  const turns = new Map<string, 'own' | 'other'>()
  const beganBy = new Map<string, string>()
  const runsFor = (sessionId: string, id: string) => (beganBy.get(sessionId) ?? id) === id
  const turnOver = (sessionId: string) => { turns.delete(sessionId); beganBy.delete(sessionId) }
  const halts = new Map<string, NodeJS.Timeout>()
  const shown = new Set<string>()
  const chains = new Map<string, Promise<unknown>>()
  const unsure = new Set<string>()
  const bare = new Set<string>()

  const put = (bot: Bot, id: string, entry?: Owed) => {
    saveAction(bot, `${OWED}${id}`, entry)
    if (entry) return void owed.set(id, entry)
    clearTimeout(halts.get(id))
    for (const kept of [owed, shown, halts, unsure, bare]) kept.delete(id)
  }
  const inTurn = (id: string, work: () => Promise<unknown>) => {
    const next = (chains.get(id) ?? Promise.resolve()).then(work).catch((error: Error) => logger.warn(`question ${id}`, error))
    chains.set(id, next)
    void next.then(() => { if (chains.get(id) === next) chains.delete(id) })
    return next
  }
  const viewOf = (bot: Bot, entry: Owed) => bot.store.getState().threads[entry.threadId]

  function report(bot: Bot, id: string, body: Record<string, unknown>, over: boolean) {
    hubSender(bot).submit(`question ${id}`, { ...(!over && { latest: true }), send: async () => {
      const response = await hubJson(bot.token, `${bot.hubGateway}/hub/questions/${id}/state`, body, 'POST')
      if (transient(response.status)) return false
      if (over) put(bot, id)
      else if (!response.ok) await inTurn(id, () => stopped(bot, id))
      return true
    } })
  }

  function end(bot: Bot, id: string, result: End) {
    const entry = owed.get(id)
    if (!entry || entry.end) return
    clearTimeout(halts.get(id))
    put(bot, id, { ...entry, end: result })
    logger.log(`question ${id} in thread ${entry.threadId}: ${result.state}${result.state === 'failed' ? ` (${result.reason})` : ''}`)
    report(bot, id, result, true)
  }

  function goesOn(bot: Bot, id: string) {
    if (shown.has(id)) return
    shown.add(id)
    report(bot, id, { state: 'answering' }, false)
  }

  const openIn = (sessionId: string) => [...owed].filter(([, entry]) => entry.sessionId === sessionId && !entry.end)
  const shells = (view: ThreadView) => Object.keys(view.shells)
  const helpers = (view: ThreadView) => Object.entries(view.children).flatMap(([id, child]) => (child.running && child.background ? [id] : []))
  const forms = (view: ThreadView) => [...Object.keys(view.forms), ...Object.keys(view.permissions), ...view.agentUi.flatMap((prompt) => (prompt.sessionId === view.sessionId ? [prompt.id] : []))]
  const newer = (ids: string[], { older }: Owed) => ids.some((id) => !older.includes(id))

  const settle = (bot: Bot, id: string, view: ThreadView, turn: 'own' | 'other' | 'notice', look = false) => inTurn(id, () => settleNow(bot, id, view, turn, look))
  async function settleNow(bot: Bot, id: string, view: ThreadView, turn: 'own' | 'other' | 'notice', look: boolean) {
    const before = owed.get(id)
    if (!before || before.end || !before.begun) return
    let last = before.last
    if (turn !== 'other') {
      const messages = await lastRunMessages(bot, before.sessionId, (message) => message.id === before.prompt)
      if (messages instanceof Error) throw messages
      last = (turn === 'notice' ? sinceNotice(messages) : null) ?? answerIn(messages, before.prompt)?.text ?? last
    }
    const until = await plannedWake(bot, before.sessionId)
    const entry = owed.get(id)
    if (!entry || entry.end) return
    const working = Boolean(until) || newer(forms(view), entry) || newer(helpers(view), entry)
    if (working || newer(shells(view), entry)) {
      const { idleSince, ...rest } = entry
      const next: Owed = { ...rest, ...(last && { last }), ...(!working && { idleSince: idleSince ?? Date.now() }) }
      if (JSON.stringify(next) !== JSON.stringify(entry)) put(bot, id, next)
      bare.delete(id)
      if (!next.idleSince || Date.now() - next.idleSince < SHELLS_MS) return goesOn(bot, id)
    } else if (look && !bare.has(id)) return void bare.add(id)
    end(bot, id, last ? { state: 'answered', text: cut(last) } : { state: 'failed', reason: 'empty' })
  }

  function delivered(bot: Bot, view: ThreadView, inboxID: string) {
    const item = view.inbox.find((candidate) => candidate.inboxID === inboxID)
    if (!item) return
    const { sessionId } = view, before = turns.get(sessionId), open = openIn(sessionId)
    if (item.delivery === 'queue' && view.turn && before) for (const [id, entry] of open) if (entry.begun) void settle(bot, id, view, before)
    const by = item.question ? 'question' : item.sent ?? 'person'
    const own = by === 'question' || by === 'wake' || by === 'click'
    turns.set(sessionId, own ? 'own' : 'other')
    if (item.question) beganBy.set(sessionId, item.question)
    else beganBy.delete(sessionId)
    for (const [id, entry] of open) {
      if (id === item.question) {
        put(bot, id, { ...entry, prompt: inboxID, begun: true, older: [...shells(view), ...helpers(view), ...forms(view)] })
        goesOn(bot, id)
      } else if (!entry.begun) continue
      else if (by === 'person') void inTurn(id, async () => end(bot, id, { state: 'failed', reason: 'person' }))
      else if (halts.has(id)) void inTurn(id, async () => end(bot, id, { state: 'failed', reason: 'replaced' }))
      else if (own && by !== 'question') void inTurn(id, async () => { const now = owed.get(id); if (now && !now.end) put(bot, id, { ...now, prompt: inboxID }) })
    }
  }

  function halt(id: string, then: () => void) {
    clearTimeout(halts.get(id))
    halts.set(id, setTimeout(() => { halts.delete(id); then() }, FOLLOWS_MS).unref())
  }

  function observe(view: ThreadView, event: ThreadEvent) {
    const bot = registered
    if (!bot || owed.size === 0 || isKimakiEvent(event)) return
    const { sessionId } = view
    if (Reflect.get(event.data, 'sessionID') !== sessionId) return
    switch (event.type) {
      case 'session.inbox.delivered': return delivered(bot, view, event.data.inboxID)
      case 'session.inbox.cancelled': {
        const id = view.inbox.find((item) => item.inboxID === event.data.inboxID)?.question
        const entry = id ? owed.get(id) : undefined
        if (!id || !entry || entry.end || entry.begun) return
        return halt(id, () => {
          if (!owed.get(id)?.begun && !viewOf(bot, entry)?.inbox.some((item) => item.question === id)) end(bot, id, { state: 'failed', reason: 'halted' })
        })
      }
      case 'session.execution.succeeded': {
        const turn = turns.get(sessionId) ?? 'notice'
        turnOver(sessionId)
        for (const [id] of openIn(sessionId)) void settle(bot, id, view, turn)
        return
      }
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        if (event.type === 'session.execution.interrupted' && event.data.reason === 'shutdown') return
        const byPerson = event.type === 'session.execution.interrupted' && event.data.reason !== 'inactivity'
        const mine = turns.get(sessionId) === 'other' ? [] : openIn(sessionId).filter(([id, entry]) => entry.begun && runsFor(sessionId, id))
        turnOver(sessionId)
        for (const [id] of mine) {
          if (byPerson) halt(id, () => end(bot, id, { state: 'failed', reason: 'halted' }))
          else void inTurn(id, async () => end(bot, id, { state: 'failed', reason: 'error' }))
        }
      }
    }
  }

  async function stopped(bot: Bot, id: string) {
    const entry = owed.get(id)
    if (!entry || entry.end) return
    put(bot, id)
    if (!entry.begun) {
      const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: entry.sessionId }))
      const waiting = inbox instanceof Error ? [] : inbox.filter((item) => item.type === 'user' && originOf(item.payload.metadata).question === id)
      for (const item of waiting) await oc(bot, 'session.inbox.cancel', (client) => client.session.inbox.cancel({ sessionID: entry.sessionId, inboxID: item.id }))
      if (waiting.length > 0) return logger.log(`question ${id} was taken back before it began`)
    }
    const view = viewOf(bot, entry)
    if (turns.get(entry.sessionId) !== 'own' || !runsFor(entry.sessionId, id) || !view || !isBusy(view)) return
    logger.log(`question ${id} was taken back: its run in thread ${entry.threadId} is stopped`)
    const result = await stopRun(bot, entry)
    if (result instanceof Error) logger.warn(`the run of question ${id} could not be stopped`, result)
  }

  async function catchUp(bot: Bot, id: string) {
    const entry = owed.get(id)
    if (!entry) return
    if (entry.end) return report(bot, id, entry.end, true)
    const [inbox, active] = await Promise.all([
      oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: entry.sessionId })),
      oc(bot, 'session.active', (client) => client.session.active()),
    ])
    if (inbox instanceof Error) throw inbox
    if (active instanceof Error) throw active
    if (inbox.some((item) => item.type === 'user' && originOf(item.payload.metadata).question === id)) return void unsure.delete(id)
    const mine = (message: Message) => message.id === entry.prompt || (!entry.begun && message.type === 'user' && originOf(message.metadata).question === id)
    const messages = await lastRunMessages(bot, entry.sessionId, mine)
    if (messages instanceof Error) throw messages
    const prompt = messages.find(mine)?.id ?? entry.prompt
    const until = await plannedWake(bot, entry.sessionId)
    const now = owed.get(id)
    if (!now || now.end) return
    unsure.delete(id)
    const found = answerIn(messages, prompt)
    if (!found) return end(bot, id, { state: 'failed', reason: 'restart' })
    if (!now.begun || now.prompt !== prompt) put(bot, id, { ...now, prompt, begun: true })
    const later = messages.slice(messages.findIndex((message) => message.id === prompt) + 1).flatMap((message) => (message.type === 'user' ? [originOf(message.metadata).sent ?? 'person'] : []))
    if (later.includes('person')) return end(bot, id, { state: 'failed', reason: 'person' })
    if (now.sessionId in active) {
      if (later.length > 0) { if (!turns.has(now.sessionId)) turns.set(now.sessionId, 'other') }
      else { turns.set(now.sessionId, 'own'); beganBy.set(now.sessionId, id) }
      return goesOn(bot, id)
    }
    if (!found.done) return end(bot, id, { state: 'failed', reason: 'restart' })
    const view = viewOf(bot, now)
    if (view) return void settle(bot, id, view, later.length > 0 ? 'other' : 'own')
    if (until) return goesOn(bot, id)
    end(bot, id, found.text ? { state: 'answered', text: cut(found.text) } : { state: 'failed', reason: 'empty' })
  }

  async function sync(bot: Bot): Promise<boolean> {
    const had = [...owed]
    const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/questions`).catch(() => null)
    if (!response || transient(response.status)) return false
    if (!response.ok) return true
    const body = record(await response.json().catch(() => null))
    const rows = (list: unknown) => (Array.isArray(list) ? list.map(record).filter((row) => isId(row['id'])) : [])
    const owes = new Map(rows(body['owes']).map((row) => [String(row['id']), row]))
    for (const [id, entry] of had) {
      if (owes.has(id)) { unsure.add(id); void inTurn(id, () => catchUp(bot, id)) }
      else if (entry.end) put(bot, id)
      else void inTurn(id, () => stopped(bot, id))
    }
    const taking = new Set(takenBefore(bot).map(({ messageId }) => messageId))
    for (const [id, row] of owes) if (!owed.has(id) && row['taken'] === true && !taking.has(String(row['message']))) report(bot, id, { state: 'failed', reason: 'restart' }, true)
    return true
  }

  function look(bot: Bot) {
    for (const { id, value } of actionsWith<News>(bot, NEWS)) void tell(bot, id.slice(NEWS.length), value)
    for (const [id, entry] of owed) {
      if (entry.end) continue
      if (unsure.has(id)) { void inTurn(id, () => catchUp(bot, id)); continue }
      const view = viewOf(bot, entry)
      if (view?.turn) bare.delete(id)
      else if (entry.begun && view && !halts.has(id)) void settle(bot, id, view, 'other', true)
    }
  }

  const telling = new Set<string>()
  async function tell(bot: Bot, messageId: string, { threadId, prompt, quiet, at }: News) {
    if (telling.has(messageId)) return
    telling.add(messageId)
    const result = await (async () => {
      const sessionId = bot.store.getState().roots[threadId]
      if (!sessionId) return new ConfigError({ reason: `thread ${threadId} has no session` })
      if (quiet) return layDown(bot, { sessionId, text: prompt })
      const thread = await fetchConversation(bot, threadId)
      if (thread instanceof Error) return thread
      return dispatch(bot, { conversation: thread, route: { kind: 'queue', text: prompt }, author: { id: bot.discord.user!.id, username: 'CLI' }, messageId, sender: { kind: 'agent' } })
    })().catch((error: Error) => error)
    telling.delete(messageId)
    if (!(result instanceof Error) || Date.now() - at > DAY_MS) saveAction(bot, `${NEWS}${messageId}`)
    if (result instanceof Error) logger.warn(`thread ${threadId} was not told an answer yet`, result)
    else if (!quiet) {
      const handed = await handOver(bot, { threadId, after: 0 }).catch((error: Error) => error)
      if (handed instanceof Error) logger.warn(`an answer waits in thread ${threadId}`, handed)
    }
  }

  async function begin(bot: Bot, id: string, { threadId, messageId, words, asker }: { threadId: string; messageId: string; words: string; asker: Record<string, unknown> }): Promise<Error | void> {
    const thread = await fetchConversation(bot, threadId)
    if (thread instanceof Error) return thread
    const sessionId = bot.store.getState().roots[threadId]
    if (!sessionId) return new ConfigError({ reason: 'No agent works in that thread' })
    put(bot, id, { threadId, sessionId, prompt: promptIdForMessage(messageId), begun: false, older: [], at: Date.now() })
    const name = attribute(String(asker['name'] ?? 'another thread'))
    const text = `${harmless(words)}\n\n-# A question from "${name}". Answer in a few sentences, the result first. Your last text is the answer and goes there by itself: do not send it. The user reads this chat too.`
    const started = await dispatch(bot, { conversation: thread, route: { kind: 'queue', text }, author: { id: bot.discord.user!.id, username: 'CLI' }, messageId, sender: { kind: 'agent', fromThread: name, question: id } })
    if (!(started instanceof Error)) return
    logger.warn(`question ${id} could not be started in thread ${threadId}`, started)
    put(bot, id)
    return started
  }

  return {
    observe,
    answering: (threadId: string) => [...owed.values()].some((entry) => entry.threadId === threadId && entry.begun && !entry.end),
    hubSaid(bot: Bot, able: boolean, judging = false) {
      load(bot)
      told.set(bot.discord, able)
      judges.set(bot.discord, judging)
      if (able) hubSender(bot).submit('questions', { latest: true, send: () => sync(bot) })
    },
    async take(bot: Bot, { threadId, messageId, prompt, options, cutOff }: { threadId: string | null; messageId: string; prompt: string | Error; options: Record<string, unknown>; cutOff: boolean }): Promise<boolean> {
      if (!bot.hubGateway) return false
      load(bot)
      if (isId(record(options['answers'])['id'])) {
        if (!threadId || prompt instanceof Error) return true
        const news: News = { threadId, prompt: harmless(prompt), quiet: options['quiet'] === true, at: Date.now() }
        saveAction(bot, `${NEWS}${messageId}`, news)
        await tell(bot, messageId, news)
        return true
      }
      const id = options['question']
      if (!isId(id)) return false
      await inTurn(id, async () => {
        if (owed.has(id)) return
        if (cutOff) return report(bot, id, { state: 'failed', reason: 'restart' }, true)
        const begun = threadId && !(prompt instanceof Error) ? await begin(bot, id, { threadId, messageId, words: prompt, asker: record(options['asker']) }) : new Error('nothing to begin')
        if (begun instanceof Error) report(bot, id, { state: 'failed', reason: 'refused' }, true)
      })
      return true
    },
    start(bot: Bot): () => void {
      load(bot)
      const onRaw = (packet: { t?: string; d?: unknown }) => {
        const id = packet.t === STOP ? record(packet.d)['id'] : null
        if (isId(id)) void inTurn(id, () => stopped(bot, id))
      }
      if (bot.hubGateway) bot.discord.on(Events.Raw, onRaw)
      const timers = [setTimeout(() => look(bot), 5_000), setInterval(() => look(bot), LOOK_MS)]
      for (const timer of timers) timer.unref()
      return () => {
        registered = null
        bot.discord.off(Events.Raw, onRaw)
        for (const timer of [...timers, ...halts.values()]) clearTimeout(timer)
      }
    },
  }
}

export type ThreadQuestions = ReturnType<typeof createThreadQuestions>
