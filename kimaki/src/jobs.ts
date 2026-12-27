import { readState, saveState } from './fork-state.ts'
import path from 'node:path'
import { MessageFlags } from 'discord.js'

import { fetchConversation, oc, type Bot } from './bot.ts'
import { showsRun } from './discord-copy.ts'
import { ConfigError } from './errors.ts'
import { createLogger } from './logger.ts'
import { hubJson, hubSender, transient } from './hub-sender.ts'
import { cancellationFeed } from './job-cancellations.ts'
import { fanOutToPeers } from './mirror.ts'
import { send } from './prompt.ts'

const logger = createLogger('JOBS')

export const JOB_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const EDIT_EVERY_MS = 10_000
const DEFAULT_STALE_S = 120
const KEEP_ENDED_MS = 24 * 3_600_000
const BAR_CELLS = 10

export type JobState = 'running' | 'stalled' | 'done' | 'failed'
export type Job = {
  id: string
  sessionId: string
  label: string
  value: number | null
  max: number | null
  unit: string | null
  detail: string | null
  state: JobState
  reason: string | null
  startedAt: number
  updatedAt: number
  endedAt: number | null
  staleAfterS: number
  waiting?: true
  expired?: true
  pendingClose?: true
  runId?: string
  cancel?: { id: string; state: 'requested' | 'cancelled' | 'failed'; error?: string; pending?: true }
  threadId: string
  messageId: string | null
}

export type JobInput = {
  id: string
  sessionId: string
  label?: string
  value?: number
  max?: number
  unit?: string
  detail?: string
  staleAfterS?: number
  waiting?: boolean
  mirrored?: boolean
  runId?: string
}

export type RunOperation =
  | { op: 'start'; label: string; value?: number; max?: number; unit?: string }
  | { op: 'pulse'; value?: number; max?: number; unit?: string; detail?: string }
  | { op: 'watch' }
  | { op: 'refuse'; cancelId: string; error: string }
  | { op: 'close'; failed?: string; cancelId?: string; wake?: boolean }
export type RunReply = { runId: string; cancelId?: string }

const number = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(Math.abs(n) < 10 ? 2 : 1).replace(/\.?0+$/, ''))

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

export function progressLine(job: Pick<Job, 'value' | 'max' | 'unit'>): string {
  const unit = job.unit ? ` ${job.unit}` : ''
  if (job.value === null) return ''
  if (job.max === null || job.max <= 0) return `${number(job.value)}${unit}`
  const ratio = Math.min(1, Math.max(0, job.value / job.max))
  const filled = Math.round(ratio * BAR_CELLS)
  return `${number(job.value)} of ${number(job.max)}${unit} · ${Math.floor(ratio * 100)}% ${'▰'.repeat(filled)}${'▱'.repeat(BAR_CELLS - filled)}`
}

export function cardText(job: Job): string {
  const title = `**${job.label.replace(/\s+/g, ' ').trim()}**`
  if (job.cancel?.state === 'cancelled') return `✗ ${title} · cancelled`
  if (job.state === 'done') return `✓ ${title} · done`
  if (job.state === 'failed') {
    const reason = job.reason?.replace(/\s+/g, ' ').trim().slice(0, 120)
    return `✗ ${title} · failed${reason ? `: ${reason}` : ''}`
  }
  const parts = [`**${job.label}**`, progressLine(job), job.detail ?? ''].filter(Boolean)
  const stamp = Math.round(job.updatedAt / 1000)
  if (job.state === 'running') return `${parts.join(' · ')} · updated <t:${stamp}:R>`
  return `⚠ ${parts.join(' · ')} · stalled, last update <t:${stamp}:t> (<t:${stamp}:R>)`
}

export function hubBody(job: Job) {
  return {
    ...(job.runId && { run_id: job.runId, cancellable: job.endedAt === null && job.cancel?.state !== 'failed' }),
    ...(job.cancel?.pending && { cancel_id: job.cancel.id, cancel_result: job.cancel.state, cancel_error: job.cancel.error }),
    label: job.label, state: job.state, value: job.value, max: job.max !== null && job.max > 0 ? job.max : null, unit: job.unit, detail: job.detail,
    error: job.reason, stale_after_s: Math.round(job.staleAfterS), ...(job.messageId && { message_id: job.messageId }), at: job.endedAt ?? job.updatedAt,
    ...(job.waiting && job.endedAt === null && { waiting: true }),
  }
}

type Card = { job: Job; lastEditAt: number; editTimer: ReturnType<typeof setTimeout> | null; staleTimer: ReturnType<typeof setTimeout> | null; writing: Promise<void>; shown: string | null }

const envNumber = (name: string, fallback: number) => (/^\d+(\.\d+)?$/.test(process.env[name] ?? '') ? Number(process.env[name]) : fallback)

export function createJobs({ editEveryMs = envNumber('KIMAKI_JOB_EDIT_EVERY_MS', EDIT_EVERY_MS), minStaleS = envNumber('KIMAKI_JOB_MIN_STALE_S', 30), now = Date.now }: { editEveryMs?: number; minStaleS?: number; now?: () => number } = {}) {
  const cards = new Map<string, Card>()
  const feed = cancellationFeed()
  let bot: Bot | null = null
  let hubJobs = false
  let hubCancel = false
  const key = (sessionId: string, id: string) => `${sessionId}:${id}`
  const file = () => path.join(bot!.dataDir, 'jobs.json')

  function save() {
    if (!bot) return
    const kept = [...cards.values()].map((card) => card.job).filter((job) => job.endedAt === null || job.pendingClose || now() - job.endedAt < KEEP_ENDED_MS)
    saveState(file(), kept)
  }

  async function write(card: Card): Promise<void> {
    const b = bot
    if (!b) return
    const { job } = card
    const content = cardText(job)
    if (content === card.shown) return
    if (!showsRun(b, job.threadId, job.messageId ? true : undefined)) return
    const thread = await fetchConversation(b, job.threadId)
    if (thread instanceof Error) return void logger.warn(`job ${job.id}: thread ${job.threadId}`, thread)
    card.lastEditAt = now()
    if (job.messageId) {
      const edited = await thread.messages.edit(job.messageId, { content, allowedMentions: { parse: [] } }).catch((error: Error) => error)
      if (!(edited instanceof Error)) return void (card.shown = content)
      if ('code' in edited && edited.code === 10008) job.messageId = null
      else return void logger.warn(`job ${job.id}: edit failed`, edited)
    }
    const posted = await thread.send({ content, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications }).catch((error: Error) => error)
    if (posted instanceof Error) return void logger.warn(`job ${job.id}: post failed`, posted)
    job.messageId = posted.id
    card.shown = content
    save()
  }

  function publish(job: Job, method: 'PUT' | 'DELETE' = 'PUT') {
    const b = bot
    if (!b?.hubGateway || !hubJobs) return
    const route = `/hub/jobs/${job.threadId}/${encodeURIComponent(job.id)}`
    const body = method === 'PUT' ? hubBody(job) : undefined
    const answer = job.cancel
    hubSender(b).submit(route, { latest: method === 'PUT' && !(job.runId && (job.pendingClose || answer?.pending)), send: async () => {
      const response = await hubJson(b.token, `${b.hubGateway}${route}`, body, method)
      if (response.ok && body?.run_id && (body.cancel_id || body.state === 'failed' || body.state === 'done')) {
        const ack = await response.json() as { job?: { run_id?: string; state?: string; cancel?: { id: string; state: string } } }
        if (ack.job?.run_id !== body.run_id || ack.job.state !== body.state || (body.cancel_id && (ack.job.cancel?.id !== body.cancel_id || ack.job.cancel.state !== body.cancel_result))) return false
        if (answer?.pending && job.cancel === answer && body.cancel_id === answer.id) {
          delete answer.pending
          save()
        }
      }
      if (response.ok && job.pendingClose && body?.at === job.endedAt && body.state === job.state && body.run_id === job.runId) {
        delete job.pendingClose
        save()
      }
      return !transient(response.status)
    } })
  }

  function render(card: Card, { atOnce = false }: { atOnce?: boolean } = {}) {
    if (card.editTimer) {
      if (!atOnce) return
      clearTimeout(card.editTimer)
      card.editTimer = null
    }
    const wait = atOnce ? 0 : Math.max(0, card.lastEditAt + editEveryMs - now())
    const run = () => {
      card.editTimer = null
      card.writing = card.writing.then(() => write(card)).catch((error: Error) => logger.warn(`job ${card.job.id}`, error))
    }
    if (wait === 0) run()
    else card.editTimer = setTimeout(run, wait)
  }

  function changed(card: Card, { atOnce = false }: { atOnce?: boolean } = {}) {
    render(card, { atOnce })
    if (card.job.messageId) publish(card.job)
    else card.writing = card.writing.then(() => publish(card.job))
  }

  const publicReason = (failed?: string) => failed?.replace(/\s+/g, ' ').trim().slice(0, 200) || null
  function finish(card: Card, failed?: string) {
    const { job } = card
    job.state = failed === undefined ? 'done' : 'failed'
    job.reason = publicReason(failed)
    job.endedAt = job.runId ? Math.max(now(), job.updatedAt + 1) : now()
    if (bot?.hubGateway) job.pendingClose = true
    if (job.state === 'done' && job.max !== null && (job.value === null || job.value < job.max)) job.value = job.max
    if (card.staleTimer) clearTimeout(card.staleTimer)
    card.staleTimer = null
    save()
    changed(card, { atOnce: true })
    return job.endedAt
  }

  function arm(card: Card) {
    if (card.staleTimer) clearTimeout(card.staleTimer)
    card.staleTimer = null
    const { job } = card
    if (job.endedAt !== null) return
    const left = job.updatedAt + job.staleAfterS * 1000 - now()
    if (left > 0 && job.state !== 'stalled') {
      card.staleTimer = setTimeout(() => arm(card), left)
      return
    }
    if (job.runId) {
      if (job.state !== 'stalled') {
        job.state = 'stalled'
        save()
        changed(card, { atOnce: true })
      }
      return
    }
    job.expired = true
    finish(card, `stale: no update for ${job.staleAfterS}s`)
    logger.log(`job ${job.id} in thread ${job.threadId} ended as stale`)
  }

  function threadOf(b: Bot, sessionId: string): string | undefined {
    return b.store.getState().sessionThreads[sessionId]
  }

  return {
    start(b: Bot): () => void {
      bot = b
      try {
        for (const job of readState(file()) as Job[]) {
          const card: Card = { job, lastEditAt: 0, editTimer: null, staleTimer: null, writing: Promise.resolve(), shown: null }
          cards.set(key(job.sessionId, job.id), card)
        }
      } catch {
      }
      for (const card of cards.values()) arm(card)
      return () => {
        feed.stop()
        for (const card of cards.values()) {
          if (card.editTimer) clearTimeout(card.editTimer)
          if (card.staleTimer) clearTimeout(card.staleTimer)
        }
        bot = null
      }
    },

    set(b: Bot, input: JobInput): ConfigError | { id: string; state: JobState; threadId: string } {
      if (!JOB_ID.test(input.id)) return new ConfigError({ reason: 'A job id is 1 to 32 of a-z, 0-9 and -' })
      const threadId = threadOf(b, input.sessionId)
      if (!threadId) return new ConfigError({ reason: 'No thread for this session here' })
      const k = key(input.sessionId, input.id)
      let card = cards.get(k)
      const fresh = !card || (card.job.endedAt !== null && !card.job.expired)
      if (card && (card.job.runId || input.runId)) {
        if (!fresh && (card.job.runId !== input.runId || threadId !== card.job.threadId)) return new ConfigError({ reason: 'Another run owns this job' })
        if (fresh && (!input.runId || card.job.runId === input.runId || card.job.pendingClose)) return new ConfigError({ reason: 'Use a fresh run after the last result is delivered' })
      }
      if (fresh) {
        if (!input.label?.trim()) return new ConfigError({ reason: 'The first kimaki job set of a job needs --label' })
        const start = input.runId ? Math.max(now(), (card?.job.endedAt ?? -1) + 1) : now()
        const job: Job = {
          id: input.id, sessionId: input.sessionId, label: input.label.trim().slice(0, 80), value: null, max: null, unit: null, detail: null,
          state: 'running', reason: null, startedAt: start, updatedAt: start, endedAt: null, staleAfterS: DEFAULT_STALE_S, threadId, messageId: null,
          ...(input.runId && { runId: input.runId }),
        }
        if (card && !input.runId && card.job.threadId === threadId) {
          Object.assign(card.job, job, { messageId: card.job.messageId })
        } else {
          card = { job, lastEditAt: 0, editTimer: null, staleTimer: null, writing: Promise.resolve(), shown: null }
        }
        cards.set(k, card)
      }
      const { job } = card!
      const resumed = job.expired === true
      delete job.expired
      delete job.pendingClose
      job.endedAt = null
      job.reason = null
      if (input.label?.trim()) job.label = input.label.trim().slice(0, 80)
      if (input.value !== undefined) job.value = input.value
      if (input.max !== undefined) job.max = input.max
      if (input.unit !== undefined) job.unit = input.unit.trim().slice(0, 12) || null
      if (input.detail !== undefined) job.detail = input.detail.replace(/\s+/g, ' ').trim().slice(0, 120) || null
      if (input.staleAfterS !== undefined) job.staleAfterS = Math.min(3600, Math.max(minStaleS, input.staleAfterS))
      if (input.waiting) job.waiting = true
      else delete job.waiting
      job.updatedAt = job.runId ? Math.max(now(), job.updatedAt + (fresh ? 0 : 1)) : now()
      job.state = 'running'
      job.threadId = threadId
      arm(card!)
      save()
      changed(card!, { atOnce: fresh || resumed })
      if (!input.mirrored) fanOutToPeers(b, 'job.set', { ...input, mirrored: true })
      return { id: job.id, state: job.state, threadId }
    },

    async done(b: Bot, input: { id: string; sessionId: string; failed?: string; wake?: boolean; mirrored?: boolean; runId?: string; cancelId?: string }): Promise<ConfigError | { id: string; state: JobState }> {
      const card = cards.get(key(input.sessionId, input.id))
      if (!card || card.job.endedAt !== null) return input.mirrored ? { id: input.id, state: 'done' } : new ConfigError({ reason: `No running job "${input.id}" in this thread` })
      const { job } = card
      if (job.runId !== input.runId) return new ConfigError({ reason: 'Wrong job run' })
      if (input.cancelId && input.failed !== undefined) return new ConfigError({ reason: 'Conflicting job outcomes' })
      if (input.cancelId && !input.mirrored && (job.cancel?.id !== input.cancelId || job.cancel.state !== 'requested')) return new ConfigError({ reason: 'No such request' })
      if (input.cancelId) job.cancel = { id: input.cancelId, state: 'cancelled', pending: true }
      else delete job.cancel
      const endedAt = finish(card, input.cancelId ? 'Cancelled' : input.failed)
      if (input.mirrored) return { id: job.id, state: job.state }
      fanOutToPeers(b, 'job.done', { ...input, wake: false, mirrored: true })
      const wake = input.wake && !input.cancelId
      logger.log(`job ${job.id} in thread ${job.threadId} ${input.cancelId ? 'cancelled' : job.state}${wake ? ', waking the session' : ''}`)
      if (wake) {
        const line = job.state === 'done' ? `finished in ${duration(endedAt - job.startedAt)}` : `failed after ${duration(endedAt - job.startedAt)}${job.reason ? `: ${job.reason}` : ''}`
        const woken = await send(b, { threadId: job.threadId, prompt: `Your job "${job.label}" (${job.id}) ${line}. Carry on from there.\nqueue`, script: true }, { username: 'job' })
        if (woken instanceof Error) logger.warn(`job ${job.id}: wake failed`, woken)
      }
      return { id: job.id, state: job.state }
    },

    async run(b: Bot, identity: { sessionId: string; id: string; runId: string }, action: RunOperation, signal: AbortSignal): Promise<RunReply | Error> {
      const { sessionId, id, runId } = identity
      const k = key(sessionId, id)
      const card = cards.get(k)
      const job = card?.job
      const wrong = () => new ConfigError({ reason: 'Job attempt no longer active here' })
      if (b !== bot || !b.hubGateway) return wrong()
      if (action.op === 'start') {
        if (!hubCancel) return new ConfigError({ reason: 'Cooperative job cancellation unavailable' })
        if (job?.runId === runId) return job.endedAt === null && threadOf(b, sessionId) === job.threadId ? { runId } : wrong()
        const result = this.set(b, { ...identity, ...action })
        return result instanceof Error ? result : { runId }
      }
      if (!card || !job || job.runId !== runId || threadOf(b, sessionId) !== job.threadId) return wrong()
      if (action.op === 'close') {
        if (action.cancelId && action.failed !== undefined) return wrong()
        if (job.endedAt !== null) {
          const failure = action.cancelId ? 'Cancelled' : action.failed
          return job.cancel?.id === action.cancelId && job.reason === publicReason(failure) &&
            job.state === (failure === undefined ? 'done' : 'failed') ? { runId } : wrong()
        }
        const result = await this.done(b, { ...identity, ...action })
        return result instanceof Error ? result : { runId }
      }
      if (job.endedAt !== null) return wrong()
      if (action.op === 'pulse') {
        const result = this.set(b, { ...identity, ...action })
        return result instanceof Error ? result : { runId }
      }
      if (action.op === 'refuse') {
        if (job.cancel?.id !== action.cancelId) return wrong()
        if (job.cancel.state === 'failed') return job.cancel.error === action.error ? { runId } : wrong()
        job.cancel = { id: action.cancelId, state: 'failed', error: action.error, pending: true }
        job.updatedAt = Math.max(now(), job.updatedAt + 1)
        save()
        publish(job)
        return { runId }
      }
      if (!job.cancel) {
        if (!hubCancel) return new ConfigError({ reason: 'Job cancellation connection unavailable' })
        const pending = await feed.wait(b, signal, j => j?.id === id && j.run_id === runId && j.thread_id === job.threadId && j.cancel?.state === 'requested' && !!j.cancel.id)
        if (signal.aborted || b !== bot || cards.get(k) !== card || job.endedAt !== null || threadOf(b, sessionId) !== job.threadId) return wrong()
        const found = pending.find(j => j?.id === id && j.run_id === runId && j.thread_id === job.threadId && j.cancel?.state === 'requested')
        if (!job.cancel && typeof found?.cancel?.id === 'string' && found.cancel.id) {
          job.cancel = { id: found.cancel.id, state: 'requested' }
          save()
        }
      }
      return { runId, ...(job.cancel?.state === 'requested' && { cancelId: job.cancel.id }) }
    },

    async remove(b: Bot, input: { id: string; sessionId: string; mirrored?: boolean }): Promise<ConfigError | { id: string; removed: boolean }> {
      const k = key(input.sessionId, input.id)
      const card = cards.get(k)
      if (!card) return input.mirrored ? { id: input.id, removed: false } : new ConfigError({ reason: `No job "${input.id}" in this thread` })
      if (card.job.runId) return new ConfigError({ reason: 'This card belongs to a worker' })
      if (card.editTimer) clearTimeout(card.editTimer)
      if (card.staleTimer) clearTimeout(card.staleTimer)
      cards.delete(k)
      save()
      await card.writing
      const { job } = card
      if (job.messageId) {
        const thread = await fetchConversation(b, job.threadId)
        if (!(thread instanceof Error)) await thread.messages.delete(job.messageId).catch((error: Error) => logger.warn(`job ${job.id}: delete failed`, error))
      }
      publish(job, 'DELETE')
      if (!input.mirrored) fanOutToPeers(b, 'job.remove', { ...input, mirrored: true })
      return { id: job.id, removed: true }
    },

    setHub(on: boolean, cancel = false, hook = false) {
      const was = hubJobs
      hubJobs = on
      hubCancel = on && cancel
      if (hubCancel && hook && bot) feed.connect(bot)
      else feed.stop()
      if (on && !was) for (const { job } of cards.values()) if (job.endedAt === null || job.pendingClose) publish(job)
    },

    list(sessionId?: string): Job[] {
      return [...cards.values()].map((card) => card.job).filter((job) => !sessionId || job.sessionId === sessionId)
    },

    async settled(): Promise<void> {
      await Promise.all([...cards.values()].map((card) => card.writing))
    },
  }
}

export type Jobs = ReturnType<typeof createJobs>

export const JOB_INSTRUCTION_KEY = 'kimaki-jobs'
export const JOB_INSTRUCTIONS = [
  'Live job card: for a job that will run longer than about 2 minutes and says how far it is (a download, a copy, a',
  'training run, a test run), show its progress without a model turn, so the person never has to ask for status. Start the',
  "job through its card: `kimaki job run --id <name> --label '<what>' --match '<regex>' [--max <n>] [--unit <unit>] -- <command>`.",
  'Each printed line that matches moves the card at once: group 1 is the value, group 2 the total; without a number',
  'the matching lines are counted. The card closes when the command ends, with its real outcome, and Cancel in the app stops the',
  'command: no loop, no trap, no `job done`. `--wake` prompts you at the end. In a systemd unit add `--session <session id>`.',
  'Only for work that already runs elsewhere, or that prints nothing to read: a loop (every 15 to 30 s) that calls',
  "`kimaki job set --id <name> --label '<what>' --value <n> --max <n> --unit <unit>`, and `kimaki job done --id <name>`",
  "(`--failed '<why>'` if unfinished) in the cleanup that stops the work. After 120s without updates that card closes as stale.",
].join('\n')

const told = new WeakMap<object, Set<string>>()
export async function syncJobInstructions(bot: Bot, sessionId: string): Promise<void> {
  const seen = told.get(bot) ?? new Set<string>()
  told.set(bot, seen)
  if (seen.has(sessionId)) return
  seen.add(sessionId)
  const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
  if (listed instanceof Error) return void seen.delete(sessionId)
  if (listed.some((entry) => typeof entry.value === 'string' && entry.value.includes(JOB_INSTRUCTIONS))) return
  const put = await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: JOB_INSTRUCTION_KEY, value: JOB_INSTRUCTIONS }))
  if (put instanceof Error) {
    seen.delete(sessionId)
    logger.warn(`job instructions of ${sessionId}`, put)
  }
}
