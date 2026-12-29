import { Events, Routes, type ButtonInteraction } from 'discord.js'
import type { V2Event } from '@opencode/client'

import { isCoordinatorChannel, rootSession, type Bot } from './bot.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { LENT_FEATURE } from './lent-models.ts'
import { noAnswer } from './opencode-server.ts'
import { createLogger } from './logger.ts'
import { firstId } from './merged-prompt.ts'
import { cancelQueuedPrompt } from './prompt.ts'
import { wasTaken } from './late-press.ts'
import { STILL } from './queue-lines.ts'
import { actionsWith, saveAction } from './delivery-store.ts'
import { changeQueue, findSent, resubmission } from './queue-plan.ts'
import { discordMessageId, sentSince, waitingItems, type PendingInput } from './queue.ts'
import { oc } from './bot.ts'
import { syncCopies } from './discord-copy.ts'
import { accountFeatures } from './account-usage.ts'
import { extraFeatures } from './extras.ts'
import { ALIVE_MOST, hubJson, hubSender, transient } from './hub-sender.ts'
import { activityProducer, AGENT_NOW_FEATURE } from './hub-activity.ts'
import { PLAN_FEATURE } from './first-plan.ts'
import { ASKS_FEATURE } from './hub-asks.ts'
import { BACKGROUND_FEATURE } from './thread-background.ts'
import { machineNode, nodeForHello } from './machine-node.ts'
import { fanOutToPeers, replacing } from './mirror.ts'
import { hubSaidSecretAsks, SECRET_ASK_FEATURE } from './secret-asks.ts'
import { FRIEND_JOBS_FEATURE, hubSaidFriendJobs } from './friend-jobs.ts'
import { roomFeatures } from './friend-rooms.ts'
import { FRIEND_ANSWERS_FEATURE } from './friend-answers.ts'
import { terminalFeatures } from './terminal.ts'
import { READS_THREADS_FEATURE } from './thread-reading.ts'
import { BUTTON_FEATURE, hubSignsIn } from './sign-ins.ts'
import { SOON_FEATURE } from './soon.ts'
import { MAY_FEATURE, QUESTIONS_FEATURE } from './thread-questions.ts'
import { readPeerDb } from './peer-db.ts'

const logger = createLogger('QUEUES')
const PRESSED = 'queue-press:'
type Pressed = { action: 'remove' | 'first'; threadId: string; inboxID: string; at?: number }
const PRESS_FOR_MS = 60 * 60_000

export const QUEUE_ACTION_PREFIX = 'queue:'
const FLUSH_MS = 300
const KEPT_MS = 10_000, KEPT_LOOK_MS = 1_000
const SLEEP_POLL_MS = 15_000
const KEEP = 500
const HOUR_MS = 60 * 60_000, DAY_MS = 24 * HOUR_MS

export type QueueFrom = { kind: 'person'; userId: string; name: string } | { kind: 'agent' | 'routine' | 'button'; name: string; thread?: string; machine?: string }
export type QueuePart = { id: string; messageId?: string; from?: QueueFrom; text?: string; queuedAt: number }
export type QueueItem = QueuePart & { undelivered?: string; parts?: QueuePart[]; add?: true }
type Outcome = 'delivered' | 'removed' | 'dropped'
type Left = { id: string; outcome: Outcome; thread?: string; messageId?: string; mergedInto?: string }
const MAX_PARTS = 50
type Sleep = { until: number; reason: string } | null
type Report = { seq: number; items: QueueItem[]; left: Left[]; sleep: Sleep; merge_auto?: boolean }

export function itemIdOf(inboxID: string): string {
  const message = inboxID.match(/^msg_discord_(\d{17,20})(?![0-9a-f-])/)
  return message ? `m${message[1]}` : firstId(inboxID).slice(0, 64)
}

const clip = (s: string, n: number) => {
  const chars = [...s]
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : s
}

export const SLEEP_REASON_MAX = 300
export function sleepOf(row: Record<string, unknown>): Sleep {
  const until = Date.parse(String(row['wake_at']))
  return Number.isFinite(until) ? { until, reason: clip(row['reason'] ? String(row['reason']).trim().split('\n')[0]!.trim() : '', SLEEP_REASON_MAX) } : null
}

function bounded<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > KEEP) map.delete(map.keys().next().value!)
}

export type HubQueues = ReturnType<typeof createHubQueues>

export function createHubQueues({ hubUrl }: { hubUrl: string | null }) {
  let activity: ReturnType<typeof activityProducer> | undefined
  let bot: Bot | null = null
  let on = false
  let lastSeq = 0
  const seq = () => (lastSeq = Math.max(Date.now(), lastSeq + 1))
  const sent = new Map<string, { items: Map<string, QueueItem>; body: string }>()
  const left = new Map<string, Left[]>()
  const firstSeen = new Map<string, number>()
  const outcomes = new Map<string, { outcome: 'delivered' | 'removed'; thread: string | null }>()
  const chosen = new Map<string, string>()
  const merging = new Set<string>()
  const mergedInto = new Map<string, string>()
  const partsOf = new Map<string, QueuePart[]>()
  const forks = new Map<string, Map<string, QueueItem>>()
  const undelivered = new Map<string, Map<string, QueueItem & { messageId: string }>>()
  const moving = new Map<string, number>()
  const kept = new Map<string, number>()
  const timers = new Map<string, NodeJS.Timeout>()
  let sleeps = new Map<string, Sleep>()

  async function call(method: 'POST' | 'PUT', pathname: string, body: unknown) {
    if (!bot || !hubUrl) return null
    return hubJson(bot.token, `${hubUrl}${pathname}`, body, method).catch(() => null)
  }

  function fromOf(p: PendingInput): QueueFrom {
    if (p.mirror) return { kind: 'person', userId: p.mirror.userId, name: clip(p.mirror.username, 80) }
    if (p.echo && /routine/i.test(p.echo)) return { kind: 'routine', name: clip(p.username ?? 'Routine', 80) }
    const here = p.fromSession && bot?.store.getState().sessionThreads[p.fromSession]
    return { kind: 'agent', name: clip(p.username ?? 'Kimaki', 80), ...p.source, ...(here && { thread: here }) }
  }

  function itemOf(p: PendingInput): QueueItem {
    const id = itemIdOf(p.inboxID)
    if (!firstSeen.has(id)) bounded(firstSeen, id, Date.now())
    const messageId = (p.messageId && discordMessageId(p.messageId)) ?? p.mirror?.messageId
    const listed = new Map((partsOf.get(id) ?? []).map((part) => [part.id, part]))
    const parts = (p.parts ?? []).slice(0, MAX_PARTS).map((part): QueuePart => {
      const known = listed.get(itemIdOf(part.id))
      return { id: itemIdOf(part.id), ...(part.messageId && { messageId: part.messageId }), ...(known?.from && { from: known.from }), text: clip(part.text, 160), queuedAt: known?.queuedAt ?? part.at }
    })
    return { id, ...(messageId && { messageId }), from: fromOf(p), text: clip(p.text, 160), queuedAt: firstSeen.get(id)!, ...(parts.length > 0 && { parts }), ...(p.added && p.delivery === 'steer' && { add: true as const }) }
  }
  const into = (id: string, outcome: Outcome) => (outcome === 'delivered' && mergedInto.get(id) ? { mergedInto: mergedInto.get(id)! } : {})

  function listOf(threadId: string): QueueItem[] {
    const view = bot?.store.getState().threads[threadId]
    const items = view ? waitingItems(view).map(itemOf) : []
    const ids = new Set(items.map((i) => i.id))
    for (const extra of [...(forks.get(threadId)?.values() ?? []), ...(undelivered.get(threadId)?.values() ?? [])]) {
      if (!ids.has(extra.id)) { items.push(extra); ids.add(extra.id) }
    }
    return items
  }

  function folding(threadId: string): string[] {
    const listed = new Set(listOf(threadId).map((item) => item.id))
    const open = new Set<string>()
    for (const id of sent.get(threadId)?.items.keys() ?? []) {
      const into = mergedInto.get(id)
      if (!into || listed.has(id)) continue
      if (!listed.has(into) && !outcomes.has(into)) open.add(into)
      else if (!outcomes.has(id)) bounded(outcomes, id, { outcome: 'delivered', thread: threadId })
    }
    return [...open]
  }

  function unsaid(threadId: string): string[] {
    const listed = new Set(listOf(threadId).map((item) => item.id))
    return [...sent.get(threadId)?.items.keys() ?? []].filter((id) => !listed.has(id) && !outcomes.has(id) && !merging.has(id))
  }
  const comes = (id: string) => Date.now() - (kept.get(id) ?? 0) < KEPT_MS

  function reportOf(threadId: string): Report {
    const coming = unsaid(threadId).filter(comes)
    const items = [...listOf(threadId), ...coming.map((id) => sent.get(threadId)!.items.get(id)!)]
    const ids = new Set(items.map((i) => i.id))
    const gone = [...(sent.get(threadId)?.items.values() ?? [])].filter((i) => !ids.has(i.id))
    const out = [...(left.get(threadId) ?? [])]
    for (const item of gone) {
      if (merging.has(item.id) && !outcomes.has(item.id)) continue
      if (out.some((l) => l.id === item.id)) continue
      const outcome = outcomes.get(item.id)?.outcome ?? 'dropped'
      out.push({ id: item.id, outcome, ...into(item.id, outcome), ...(item.messageId && { messageId: item.messageId }) })
    }
    for (const [id, o] of outcomes) {
      if (o.thread !== threadId || ids.has(id) || out.some((l) => l.id === id) || sent.get(threadId)?.items.has(id)) continue
      const messageId = id.startsWith('m') ? id.slice(1) : null
      if (messageId && chosen.get(messageId) === threadId) { out.push({ id, outcome: o.outcome, ...into(id, o.outcome), messageId }); chosen.delete(messageId) }
    }
    const auto = bot?.features.queueMerge.isAuto(bot, threadId) ?? false
    if (out.length) left.set(threadId, out)
    return { seq: 0, items, left: out, sleep: sleeps.get(threadId) ?? null, merge_auto: auto }
  }

  function remember(threadId: string, report: Report, body: string) {
    for (const { messageId, outcome } of report.left) {
      if (!messageId) continue
      chosen.delete(messageId)
      if (outcome === 'dropped') bounded(chosen, messageId, threadId)
    }
    sent.set(threadId, { items: new Map(report.items.map((i) => [i.id, i])), body })
    const pending = left.get(threadId)?.filter(item => !report.left.includes(item))
    if (pending?.length) left.set(threadId, pending)
    else left.delete(threadId)
  }

  const dirty = new Set<string>()
  function flush(threadId: string) {
    timers.delete(threadId)
    if (!on || !bot || moving.has(threadId)) return
    dirty.add(threadId)
    hubSender(bot).submit('queues', { latest: true, send: async () => {
      for (const id of dirty) {
        dirty.delete(id)
        if (!await reportThread(id)) { dirty.add(id); return false }
      }
      return true
    } })
  }

  async function reportThread(threadId: string) {
    if (moving.has(threadId)) return true
    if (folding(threadId).length) return true
    const waits = () => unsaid(threadId).some(comes) && (changed(threadId, KEPT_LOOK_MS), true)
    if (waits()) return true
    if (unsaid(threadId).length) await recheck(threadId)
    if (moving.has(threadId) || folding(threadId).length || waits()) return true
    const report = reportOf(threadId)
    const body = JSON.stringify({ items: report.items, sleep: report.sleep, merge_auto: report.merge_auto ?? false })
    if (report.left.length === 0 && sent.get(threadId)?.body === body) return true
    if (report.left.length === 0 && !sent.has(threadId) && report.items.length === 0 && !report.sleep) return true
    report.seq = seq()
    const response = await call('PUT', `/hub/queues/${threadId}`, report)
    if (!response?.ok) return !!response && !transient(response.status)
    remember(threadId, report, body)
    return true
  }

  function changed(threadId: string, wait = FLUSH_MS) {
    if (!on || timers.has(threadId)) return
    timers.set(threadId, setTimeout(() => void flush(threadId), wait).unref())
  }

  let saidProjects: string | undefined
  async function readSleeps() {
    if (!bot) return
    const thread = Object.fromEntries(Object.entries(bot.store.getState().roots).map(([t, s]) => [s, t]))
    const next = new Map<string, Sleep>()
    for (const dir of [bot.dataDir, ...bot.peerDataDirs]) {
      const read = await readPeerDb(dir, "SELECT session_id, wake_at, reason FROM session_sleeps WHERE status = 'planned'")
      if (read instanceof Error) continue
      for (const row of read ?? []) {
        const t = thread[String(row['session_id'])]
        const sleep = sleepOf(row)
        if (t && sleep) next.set(t, sleep)
      }
    }
    const before = sleeps
    sleeps = next
    for (const t of new Set([...before.keys(), ...next.keys()])) {
      if (JSON.stringify(before.get(t) ?? null) !== JSON.stringify(next.get(t) ?? null)) changed(t)
    }
  }

  function hello() {
    if (!bot) return
    void machineNode()
    bot.outbox?.setSendOnce(undefined)
    hubSender(bot).wake()
    hubSender(bot).submit('hello', { latest: true, most: ALIVE_MOST, send: handshake })
  }

  async function channelsSaid() {
    const rows = await bot!.db.query.channel_directories.findMany({ where: { channel_type: 'text' } }).catch(() => null)
    const projects = rows?.map((row) => row.channel_id).sort()
    return projects && { projects, chats: projects.filter((id) => isCoordinatorChannel(bot!, id)) }
  }

  async function projectsChanged() {
    const now = (await channelsSaid())?.projects.join()
    if (on && now !== undefined && saidProjects !== undefined && now !== saidProjects) hello()
  }

  async function handshake() {
    const node = await nodeForHello()
    const channels = await channelsSaid()
    if (!channels) return false
    const response = await call('POST', '/hub/hello', { features: ['delivery', FRIEND_JOBS_FEATURE, FRIEND_ANSWERS_FEATURE, ...roomFeatures(), 'delivery-add', 'delivery-v1', 'relay-v1', 'live', 'jobs', 'job-cancel', 'job-cancel-hook', 'send-once', 'activity-v1', 'machine-stats', 'machine-log', 'machine-services', 'thread-steps', 'voice-marks', 'new-session-model', 'start-model', 'projects', 'projects-bind', 'projects-coordinator', READS_THREADS_FEATURE, QUESTIONS_FEATURE, MAY_FEATURE, LENT_FEATURE, SECRET_ASK_FEATURE, BACKGROUND_FEATURE, AGENT_NOW_FEATURE, ASKS_FEATURE, PLAN_FEATURE, SOON_FEATURE, ...(bot?.mentions ? ['mention-links-v1'] : []), ...accountFeatures(), ...terminalFeatures(), ...extraFeatures()] , system: process.platform, ...(node && { node }), ...channels })
    if (!response || transient(response.status)) return false
    if (!response.ok) {
      if (response.status !== 404) return false
      bot!.outbox?.setSendOnce(false)
      hubSaidSecretAsks(bot!, false)
      hubSaidFriendJobs(bot!, false)
      bot!.features.threadQuestions.hubSaid(bot!, false)
      return true
    }
    const answer = await response.json().catch(() => null) as { features?: unknown; activityEpoch?:unknown; mentionLinks?:unknown } | null
    if (!answer) return false
    saidProjects = channels.projects.join()
    bot?.mentions?.update(answer.mentionLinks)
    activity?.start(Array.isArray(answer.features) && answer.features.includes('activity-v1') && answer.activityEpoch, Array.isArray(answer.features) && answer.features.includes(BACKGROUND_FEATURE), Array.isArray(answer.features) && answer.features.includes(AGENT_NOW_FEATURE))
    bot!.outbox?.setSendOnce(Array.isArray(answer.features) && answer.features.includes('send-once'))
    on = true
    bot!.features.live.setOn(on && Array.isArray(answer?.features) && answer.features.includes('live'))
    const features = new Set(Array.isArray(answer.features) ? answer.features : [])
    bot!.features.jobs.setHub(features.has('jobs'), features.has('job-cancel'), features.has('job-cancel-hook'))
    hubSaidSecretAsks(bot!, features.has(SECRET_ASK_FEATURE))
    hubSaidFriendJobs(bot!, features.has(FRIEND_JOBS_FEATURE))
    hubSignsIn(bot!, features.has(BUTTON_FEATURE))
    bot!.features.threadQuestions.hubSaid(bot!, features.has(QUESTIONS_FEATURE), features.has(MAY_FEATURE))
    if (features.has(LENT_FEATURE)) void bot!.features.lent.look(bot!)
    void syncCopies(bot!)
    await readSleeps()
    hubSender(bot!).submit('queues', { send: sweep })
    return true
  }

  async function sweep() {
    if (moving.size) return false
    if ([...sent.keys()].some((threadId) => unsaid(threadId).length)) await recheck()
    if (moving.size) return false
    const state = bot!.store.getState()
    const threads = new Set([...Object.keys(state.threads), ...sleeps.keys(), ...forks.keys(), ...undelivered.keys(), ...left.keys()])
    const reports = [...threads].map((thread) => ({ thread, report: reportOf(thread) }))
      .filter(({ report }) => report.items.length > 0 || report.sleep || report.left.length > 0)
    const body = { threads: reports.map(({ thread, report }) => ({ thread, ...report, seq: seq() })) }
    const swept = await call('PUT', '/hub/queues', body)
    if (!swept?.ok) return !!swept && !transient(swept.status)
    const result = await swept.json().catch(()=>null) as {refused?:{thread:string}[]} | null
    const refused = new Set(result?.refused?.map(item=>item.thread))
    const prior = new Map(sent)
    sent.clear()
    for (const { thread, report } of reports) {
      if (refused.has(thread)) {
        const before = prior.get(thread)
        if (before) sent.set(thread,before)
        changed(thread)
        continue
      }
      remember(thread, report, JSON.stringify({ items: report.items, sleep: report.sleep, merge_auto: report.merge_auto ?? false }))
      if (unsaid(thread).length) changed(thread, KEPT_LOOK_MS)
    }
    logger.log(`hub queues: hello accepted, ${reports.length} thread(s) reported`)
    return true
  }

  async function recheck(only?: string) {
    const b = bot
    if (!b || !on) return
    const waiting = new Map<string, Set<string>>()
    const add = (threadId: string, id: string) => waiting.set(threadId, (waiting.get(threadId) ?? new Set()).add(id))
    for (const [messageId, threadId] of chosen) add(threadId, `m${messageId}`)
    for (const [threadId, report] of sent) for (const id of report.items.keys()) add(threadId, id)
    const { roots, threads } = b.store.getState()
    for (const [threadId, ids] of waiting) {
      if (only && threadId !== only) continue
      const sessionID = roots[threadId]
      if (!sessionID) continue
      const listed = new Set(waitingItems(threads[threadId] ?? { inbox: [] }).map((item) => itemIdOf(item.inboxID)))
      const open = [...new Set([...ids].filter((id) => !outcomes.has(id) && !listed.has(id)).concat(folding(threadId)))]
        .flatMap((id) => { const prompt = /^m\d/.test(id) ? `msg_discord_${id.slice(1)}` : id; return prompt.startsWith('msg_') ? [{ id, prompt }] : [] })
      if (open.length === 0) continue
      const came = [...ids].map((id) => sentSince(id.slice(1)) ?? (sent.get(threadId)?.items.get(id)?.queuedAt ?? 0) - HOUR_MS)
      const since = Math.max(Math.min(...came), Date.now() - DAY_MS)
      const at = Date.now()
      const found = await findSent(b, sessionID, open.map(({ prompt }) => prompt), since)
      if (found instanceof Error) continue
      for (const { id, prompt } of open) {
        const by = found.get(prompt)
        if (by?.waits) bounded(kept, id, at)
        if (!by || by.waits) continue
        bounded(outcomes, id, { outcome: 'delivered', thread: threadId })
        if (firstId(by.id) === prompt) mergedInto.delete(id)
        logger.log(`message ${id} in thread ${threadId} was delivered while the stream to OpenCode was down`)
        changed(threadId)
      }
    }
  }

  function observe(event: V2Event) {
    if (event.type === 'server.connected') bot?.features.lent.handAgain(bot)
    if (event.type === 'server.connected') return void recheck().catch((error: Error) => logger.warn('queue recheck after a reconnect', error))
    if (event.type !== 'session.inbox.delivered' && event.type !== 'session.inbox.cancelled' && event.type !== 'session.inbox.delivery.changed') return
    if (event.type === 'session.inbox.delivery.changed' && event.data.delivery !== 'steer') return
    const thread = bot?.store.getState().sessionThreads[event.data.sessionID] ?? null
    const id = itemIdOf(event.data.inboxID)
    if (event.type === 'session.inbox.cancelled' && event.created <= (kept.get(id) ?? 0)) return
    bounded(outcomes, id, { outcome: event.type === 'session.inbox.cancelled' && !merging.has(id) ? 'removed' : 'delivered', thread })
    if (event.type === 'session.inbox.delivered') mergedInto.delete(id)
    if (thread) changed(thread)
  }

  function answer(interaction: ButtonInteraction, outcome?: 'started' | 'gone'): Promise<boolean> {
    return wasTaken(interaction.client.rest.post(Routes.interactionCallback(interaction.id, interaction.token), {
      body: { type: 6, ...(outcome && { data: { outcome } }) }, auth: false,
    }))
  }

  async function moveFirst(b: Bot, threadId: string, id: string) {
    const sessionId = rootSession(b, threadId)
    if (sessionId instanceof Error) return sessionId
    const result = await changeQueue<never>(b, sessionId, async (waiting) => {
      const queued = waiting.filter((item) => item.delivery === 'queue')
      if (queued.findIndex((item) => itemIdOf(item.id) === id) <= 0) return null
      const behind = queued.filter((item) => itemIdOf(item.id) !== id)
      await replacing(b, { threadId, inboxIDs: behind.map((item) => item.id), status: STILL })
      return { replacements: behind.map((item) => ({ old: item.id, next: resubmission(item) })) }
    })
    if (result instanceof Error) return result
  }

  async function whileMoving<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    moving.set(threadId, (moving.get(threadId) ?? 0) + 1)
    try {
      return await task()
    } finally {
      const sessionID = bot?.store.getState().roots[threadId]
      const at = Date.now()
      const held = bot && sessionID ? await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID })) : []
      const ids = held instanceof Error ? waitingItems(bot?.store.getState().threads[threadId] ?? { inbox: [] }).map((item) => item.inboxID) : held.map((item) => item.id)
      for (const id of ids.map(itemIdOf)) {
        if (outcomes.get(id)?.outcome === 'removed') outcomes.delete(id)
        if (!(held instanceof Error)) bounded(kept, id, at)
      }
      const others = moving.get(threadId)! - 1
      if (others > 0) moving.set(threadId, others)
      else moving.delete(threadId)
      changed(threadId)
    }
  }

  async function act(b: Bot, interaction: ButtonInteraction) {
    const [action = '', id = ''] = interaction.customId.slice(QUEUE_ACTION_PREFIX.length).split(/:(.*)/s)
    const threadId = interaction.channelId
    if (action === 'merge') {
      if (!b.store.getState().roots[threadId]) return
      await answer(interaction)
      if (id === 'auto-on' || id === 'auto-off') b.features.queueMerge.setAuto(b, threadId, id === 'auto-on')
      if (id === 'auto-off') return changed(threadId)
      const merged = await b.features.queueMerge.merge(b, threadId)
      if (merged instanceof Error) logger.warn(`merge queue in ${threadId}`, merged)
      return changed(threadId)
    }
    if (!b.store.getState().roots[threadId] && !undelivered.get(threadId)?.has(id)) return
    const view = b.store.getState().threads[threadId]
    const queued = view ? waitingItems(view).find((p) => itemIdOf(p.inboxID) === id) : undefined
    const failed = undelivered.get(threadId)?.get(id)
    const forking = forks.get(threadId)?.has(id)
    const started = forking || outcomes.get(id)?.outcome === 'delivered'
    if (action === 'retry') {
      if (!failed) return answer(interaction, queued || started ? 'started' : 'gone')
      await answer(interaction)
      undelivered.get(threadId)!.delete(id)
      changed(threadId)
      const message = await interaction.channel?.messages.fetch(failed.messageId).catch(() => null)
      if (message) b.features.ingress.redeliver(b, message)
      return
    }
    if (action === 'remove' && failed) {
      await answer(interaction)
      undelivered.get(threadId)!.delete(id)
      left.set(threadId, [...(left.get(threadId) ?? []), { id, outcome: 'removed', messageId: failed.messageId }])
      return changed(threadId)
    }
    if (!queued) return answer(interaction, started ? 'started' : 'gone')
    if (action !== 'remove' && action !== 'first') return void (await answer(interaction))
    const pressed: Pressed = { action, threadId, inboxID: queued.inboxID, at: Date.now() }
    saveAction(b, `${PRESSED}${interaction.id}`, pressed)
    if (await answer(interaction)) press(b, `${PRESSED}${interaction.id}`, pressed)
    else saveAction(b, `${PRESSED}${interaction.id}`)
  }

  function press(b: Bot, key: string, { action, threadId, inboxID, at = Date.now() }: Pressed) {
    let warned = false
    hubSender(b).submit(key, { most: ALIVE_MOST, send: async () => {
      const result = await (action === 'remove' ? cancelQueuedPrompt(b, { threadId, inboxID }) : whileMoving(threadId, () => moveFirst(b, threadId, itemIdOf(inboxID)))).catch((error: Error) => error)
      if (result instanceof Error && !warned) logger.warn(`${action} ${itemIdOf(inboxID)} in ${threadId}`, result)
      warned = result instanceof Error
      if (result instanceof Error && noAnswer(result) && Date.now() - at < PRESS_FOR_MS) return false
      saveAction(b, key)
      return true
    } })
  }

  return {
    start(b: Bot) {
      bot = b
      if (!hubUrl) return () => undefined
      const onReady = () => void hello()
      activity = activityProducer(b,hello)
      b.discord.on(Events.ShardReady, onReady)
      b.discord.on(Events.ShardResume, onReady)
      const reset = () => b.outbox?.setSendOnce(undefined)
      b.discord.on(Events.ShardDisconnect, reset)
      if (b.discord.isReady()) onReady()
      const off = b.opencode.subscribe(observe)
      let views = b.store.getState().threads
      const unsubscribe = b.store.subscribe((state, previous) => {
        if (state.coordinator !== previous.coordinator) hello()
        if (state.threads === views) return
        activity?.changed()
        const before = views
        views = state.threads
        for (const [t, v] of Object.entries(state.threads)) if (before[t]?.inbox !== v.inbox) changed(t)
      })
      const poll = setInterval(() => { if (!on) return; void readSleeps(); void projectsChanged() }, SLEEP_POLL_MS)
      poll.unref()
      return () => {
        on = false
        activity?.stop()
        hubSender(b).stop()
        b.discord.off(Events.ShardReady, onReady)
        b.discord.off(Events.ShardResume, onReady)
        b.discord.off(Events.ShardDisconnect, reset)
        off(); unsubscribe(); clearInterval(poll)
        for (const t of timers.values()) clearTimeout(t)
        timers.clear()
      }
    },
    rehello() {
      if (bot && hubUrl) void hello()
    },
    recover(b: Bot) {
      for (const { id, value } of actionsWith<Pressed>(b, PRESSED)) press(b, id, value)
    },
    whileMoving,
    settingChanged(threadId: string) {
      if (on) changed(threadId)
    },
    merging(ids: readonly string[], merged?: { threadId: string; into: string }) {
      for (const inboxID of ids) merging.add(itemIdOf(inboxID))
      while (merging.size > KEEP) merging.delete(merging.values().next().value!)
      if (!merged) return
      const into = itemIdOf(merged.into)
      const listed = new Map([...(sent.get(merged.threadId)?.items.values() ?? []), ...listOf(merged.threadId)].map((item) => [item.id, item]))
      const parts: QueuePart[] = []
      for (const inboxID of ids) {
        const id = itemIdOf(inboxID)
        bounded(mergedInto, id, into)
        const earlier = partsOf.get(id)
        for (const part of earlier ?? []) bounded(mergedInto, part.id, into)
        const item = listed.get(id)
        if (earlier) parts.push(...earlier)
        else if (item) parts.push({ id, ...(item.messageId && { messageId: item.messageId }), ...(item.from && { from: item.from }), ...(item.text !== undefined && { text: item.text }), queuedAt: item.queuedAt })
      }
      bounded(partsOf, into, parts)
    },
    chose(threadId: string, messageId: string) {
      if (!on) return
      bounded(chosen, messageId, threadId)
    },
    cameBack(threadId: string, messageId: string) {
      outcomes.delete(`m${messageId}`)
      if (on) bounded(chosen, messageId, threadId)
    },
    forking(threadId: string, messageId: string) {
      if (!on) return
      const map = forks.get(threadId) ?? new Map<string, QueueItem>()
      map.set(`m${messageId}`, { id: `m${messageId}`, messageId, queuedAt: Date.now() })
      forks.set(threadId, map)
      changed(threadId, 0)
    },
    forked(threadId: string, messageId: string, thread: string | null) {
      forks.get(threadId)?.delete(`m${messageId}`)
      if (thread) left.set(threadId, [...(left.get(threadId) ?? []), { id: `m${messageId}`, outcome: 'delivered', thread, messageId }])
      changed(threadId, 0)
    },
    undelivered(threadId: string, messageId: string, reason: string) {
      if (!on) return
      const map = undelivered.get(threadId) ?? new Map()
      map.set(`m${messageId}`, { id: `m${messageId}`, messageId, queuedAt: Date.now(), undelivered: clip(reason, 80) })
      undelivered.set(threadId, map)
      forks.get(threadId)?.delete(`m${messageId}`)
      changed(threadId, 0)
    },
    sleepChanged({ mirrored = false }: { mirrored?: boolean } = {}) {
      if (on) void readSleeps()
      if (bot && !mirrored) fanOutToPeers(bot, 'sleep.changed', {})
    },
    act,
  }
}

export const queueActionRoutes: InteractionRoutes = {
  buttons: { [QUEUE_ACTION_PREFIX]: (bot, interaction) => bot.features.queues.act(bot, interaction) },
}
