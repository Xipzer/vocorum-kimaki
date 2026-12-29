import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Events } from 'discord.js'

import { cliContext, oc, type Bot } from './bot.ts'
import { ConfigError } from './errors.ts'
import { FRIEND_JOB_ID } from './friend-job-id.ts'
import { hubJson, hubReason, hubRequest, transient } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { ROOM_MARK, ROOM_RPC, ROOM_TOOL, type RoomRun } from './plugin/room.ts'
import { defaultModel } from './sessions.ts'

export const FRIEND_ANSWERS_FEATURE = 'friend-answers'
const logger = createLogger('ROOMS')
const MOST = 16_000
const MOST_LINES = 600
const MOST_IN_ALL = 150_000
const MOST_MS = 15 * 60_000

type Running = { job: string; end: AbortController; closed: boolean; heard: number }
const running = new WeakMap<Bot['store'], Map<string, Running>>()
const runsOf = (bot: Bot) => running.get(bot.store) ?? (running.set(bot.store, new Map()), running.get(bot.store)!)

function short(out: string): string {
  const lines = out.split('\n')
  const some = lines.length > MOST_LINES ? [...lines.slice(0, MOST_LINES / 2), `… ${lines.length - MOST_LINES} lines left out …`, ...lines.slice(-MOST_LINES / 2)].join('\n') : out
  return some.length > MOST ? `${some.slice(0, MOST / 2)}\n… ${some.length - MOST} letters left out …\n${some.slice(-MOST / 2)}` : some
}

export async function runInRoom(bot: Bot, { sessionId, command }: { sessionId: string; command: string }): Promise<Error | { note: string }> {
  const run = runsOf(bot).get(sessionId)
  if (!run) return new ConfigError({ reason: 'No room' })
  if (run.heard > MOST_IN_ALL) return { note: 'You have read enough. Answer with what you know.' }
  const url = `${bot.hubGateway}/hub/friends/answers/${run.job}`
  let response = await hubJson(bot.token, `${url}/run`, { command }, 'POST', 40_000).catch(() => null)
  for (let lost = 0; !run.end.signal.aborted; ) {
    const body = (await response?.json().catch(() => null)) as Record<string, unknown> | null | undefined
    if (response?.status === 410) {
      run.closed = true
      run.end.abort()
      break
    }
    if (response?.ok && body && !body['running']) {
      const note = `${short(typeof body['out'] === 'string' ? body['out'] : '')}\n(exit code ${Number(body['code']) || 0})`.trimStart()
      run.heard += note.length
      return { note }
    }
    if (response && !response.ok && !transient(response.status)) return { note: hubReason(body ?? null) ?? 'It was not run.' }
    if (!body || !Number.isSafeInteger(body['n'])) return { note: 'It was not run. Try again.' }
    const n = Number(body['n'])
    do {
      response = await hubRequest(bot.token, `${url}/${n}`, {}, 40_000).catch(() => null)
      if (response && !transient(response.status)) break
      await new Promise((resolve) => setTimeout(resolve, 2000))
    } while (++lost < 20 && !run.end.signal.aborted)
    if (lost >= 20) return { note: 'The room does not answer.' }
  }
  return { note: 'This room is closed.' }
}

type Question = { request: string; job: string; words: string; tool: string; question: string; ms: number }

function questionOf(given: unknown): Question | null {
  const { request, job, words, tool, question, ms } = Object(given) as Record<string, unknown>
  if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request) || typeof job !== 'string' || !FRIEND_JOB_ID.test(job)) return null
  if (![words, tool, question].every((text) => typeof text === 'string' && text.trim() && text.length <= 20_000)) return null
  return { request, job, words, tool, question, ms: Math.min(MOST_MS, Math.max(1000, Number(ms) || 0)) } as Question
}

const folderOf = (bot: Bot) => path.join(bot.dataDir, 'friend-answers')

export async function answerQuestion(bot: Bot, { job, words, tool, question, ms }: Omit<Question, 'request'>): Promise<{ text: string } | { why: string } | null> {
  const directory = folderOf(bot)
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 })
  const run: Running = { job, end: new AbortController(), closed: false, heard: 0 }
  const signal = AbortSignal.any([run.end.signal, AbortSignal.timeout(ms)])
  while (!bot.opencode.endpoint && !signal.aborted) await sleep(250)
  const plugin = await bot.features.waitForPlugin(directory)
  const model = plugin instanceof Error ? plugin : await defaultModel(bot, directory)
  if (model instanceof Error || !model) {
    if (model) logger.warn('a question of a friend found no AI', model)
    return { why: 'No AI was there to answer' }
  }
  const room: RoomRun = { words, tool, question, ...cliContext(bot) }
  const session = await oc(bot, 'session.create', (client) => client.session.create({
    title: 'A question', location: { directory }, model: { providerID: model.providerID, id: model.id }, metadata: { [ROOM_MARK]: room },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: ROOM_TOOL, resource: '*', effect: 'allow' }],
  }))
  if (session instanceof Error) {
    logger.warn('a question of a friend found no session', session)
    return { why: 'No AI was there to answer' }
  }
  const sessionID = session.id
  const tell = (about: RoomRun | null) => oc(bot, 'the room of a question', (client) => client.rpc.call({ rpcID: ROOM_RPC, method: 'set', location: { directory }, input: { sessionID, room: about } }))
  runsOf(bot).set(sessionID, run)
  try {
    const taken = await tell(room)
    if (taken instanceof Error || !Reflect.get(Object(taken.output), 'taken')) {
      logger.warn('the plugin in OpenCode does not know rooms: a question of a friend is not begun', taken instanceof Error ? taken : '')
      return { why: 'No AI was there to answer' }
    }
    const asked = await oc(bot, 'session.prompt', (client) => client.session.prompt({ sessionID, text: question }))
    if (asked instanceof Error) return { why: 'The AI did not take the question' }
    const ended = await oc(bot, 'session.wait', (client) => client.session.wait({ sessionID }, { signal }))
    if (run.closed) return null
    if (signal.aborted) return { why: 'It took too long' }
    const last = ended instanceof Error ? ended : await oc(bot, 'message.list', (client) => client.message.list({ sessionID, type: 'assistant', order: 'desc', limit: 1 }))
    if (last instanceof Error) return { why: 'The AI stopped before it answered' }
    const message = last.data[0]
    const whole = message?.type === 'assistant' && !message.error && message.finish === 'stop'
    const text = whole ? message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n').trim() : ''
    return text ? { text } : { why: 'The AI did not answer' }
  } finally {
    runsOf(bot).delete(sessionID)
    run.end.abort()
    await oc(bot, 'session.interrupt', (client) => client.session.interrupt({ sessionID }))
    const gone = await oc(bot, 'session.remove', (client) => client.session.remove({ sessionID }))
    await tell(null)
    if (gone instanceof Error) logger.warn('the session of a question is still there', gone)
  }
}

async function clean(bot: Bot) {
  await bot.opencode.ready
  if (!fs.existsSync(folderOf(bot))) return
  const old = await oc(bot, 'session.list', (client) => client.session.list({ directory: folderOf(bot), limit: 100 }))
  if (old instanceof Error) return
  for (const { id } of old.data) if (!runsOf(bot).has(id)) await oc(bot, 'session.remove', (client) => client.session.remove({ sessionID: id }))
}

export function startFriendAnswers(bot: Bot): () => void {
  if (!bot.hubGateway) return () => undefined
  void clean(bot)
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'FRIEND_QUESTION') return
    const asked = questionOf(packet.d)
    if (!asked) return
    void (async () => {
      const said = await answerQuestion(bot, asked).catch((error: Error) => { logger.warn('a question of a friend failed', error); return { why: 'The AI could not be started' } })
      for (let tries = 0; said && tries < 5; tries++) {
        const response = await hubJson(bot.token, `${bot.hubGateway}/hub/friends/answers/${asked.request}`, said).catch(() => null)
        if (response && !transient(response.status)) break
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    })()
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => {
    bot.discord.off(Events.Raw, onRaw)
    for (const run of runsOf(bot).values()) run.end.abort()
  }
}
