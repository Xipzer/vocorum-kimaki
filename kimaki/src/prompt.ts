// Input into existing sessions (spec 27.2): prompts, steering, commands,
// shells, queue edits, /abort, /undo and /redo, and `kimaki send`. Callers
// (ingress, slash commands, buttons, CLI, scheduler) get an ack back. Session
// output is never rendered here: it arrives through the event stream.
//
// A new plain message interrupts the run (spec 9.1, corrected in section 20):
//
//   cancel pending questions ─▶ reject pending permissions ─▶ interrupt(resume: false)
//     ─▶ prompt(steer)
//
// Interrupt first, then prompt: the new prompt's wake starts the next
// execution with "input" scope, which runs queued items after it. The other
// order (prompt, then interrupt with resume) parks queued items for good.

import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { notByAgents } from './lent-list.ts'
import crypto from 'node:crypto'
import { Events, MessageFlags, type Message } from 'discord.js'
import * as errore from 'errore'

import { HUB_TEXT_LIMIT,
  fetchConversation,
  modelFlags,
  oc,
  projectChannelOf,
  projectOf,
  rootSession,
  routeText,
  textChannel,
  threadOfSession,
  type Author,
  type Bot,
  type Conversation,
  type ModelChoice,
  type PromptFile,
} from './bot.ts'
import { isPrivate } from './asks.ts'
import { noteThreadPrompt } from './coordinator.ts'
import { ConfigError, DbError, DiscordError, OpenCodeError, OpenCodeUnavailableError } from './errors.ts'
import { formatError, NOTIFY_MESSAGE_FLAGS } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { NO_CAPTION, OPENCODE_MAX_PROMPT_BYTES, byItself, mergeGroups, promptParts } from './merged-prompt.ts'
import type { SendInput } from './lock-routes.ts'
import { discordMessageId, formatEcho, FYI, sentSince, waitingItems, wasAdded } from './queue.ts'
import { MERGED, NEWS, STILL, askedBefore, readAt } from './queue-lines.ts'
import { copyOf, showsRun } from './discord-copy.ts'
import { replacing } from './mirror.ts'
import { cameFrom } from './run-origin.ts'
import { noAnswerError, parseRemoteResult, remoteEnvelope, promptFilePath, REMOTE_TIMEOUT_MS, type RemoteResult } from './remote-send.ts'
import { sendOverHub, standingOf } from './remote-wait.ts'
import { parseTextMessage, stripQueueSuffix, type Route } from './routes.ts'
import { syncPostInstructions } from './post-relay.ts'
import { syncSecretInstructions } from './secrets.ts'
import { syncJobInstructions } from './jobs.ts'
import { whenIdle } from './when-idle.ts'
import { allMessages } from './session-events.ts'
import { linkRemote, linkSessions, recordPromptLinks, sourceLine } from './session-links.ts'
import { syncShowingChanges } from './showing-changes.ts'
import { attribute, harmless } from './thread-chat.ts'
import { mayWrite, sendByHub } from './thread-questions.ts'
import {
  addFollowers,
  agentSelection,
  askBtw,
  conversationProject,
  ensureSessionMarker,
  forkWithPrompt,
  isSessionGone,
  liveProject,
  projectAt,
  recordBtwMessage,
  replaceGoneSession,
  startSession,
  switchAgent,
  switchModel,
  withVariant,
} from './sessions.ts'
import { cancelSleep, plannedWake } from './sleeps.ts'
import type { ScheduledRun } from './system-prompt.ts'
import { attachmentsBlock, stripTurnContext, type PromptAttachment, type TurnContext } from './system-prompt.ts'
import { isBusy, runningWork, sessionTree, type UploadFile } from './thread-reducer.ts'
import { resolveWorkingDirectory } from './worktrees.ts'
import type { VoiceNote } from './voice-note.ts'

const logger = createLogger('PROMPT')


// Who sent a prompt that no person typed in Discord: `kimaki send`, routines,
// remote sends, sleep wakes. Stored in the prompt metadata; at the run end
// coordinator.ts reads it: only a run a coordinator prompted wakes that coordinator.
export type Sender = {
  // The session whose shell ran `kimaki send` (OPENCODE_SESSION_ID).
  sessionId?: string
  // `kimaki send --wait`: until this time (epoch ms) the sender waits for the result itself, so a run that ends before it sends no note.
  waitUntil?: number
  clicked?: true
  buttons?: string
  kind?: 'agent' | 'routine' | 'terminal' | 'wake' | 'click'
  fromThread?: string
  fromThreadId?: string
  script?: true
  question?: string
  source?: { thread: string; machine?: string }
}

// Long enough for almost every prompt, short enough that a pasted log stays readable.
const LOGGED_PROMPT_CHARS = 4000

// Logs every input before anything can fail, so a prompt of a session that
// never started can be copied back from kimaki.log. JSON keeps it on one line.
export function logPrompt({ route, author, target, files = [] }: { route: Route; author: Author; target: string; files?: readonly PromptFile[] }) {
  const text = routeText(route)
  const cut = text.length > LOGGED_PROMPT_CHARS ? `${text.slice(0, LOGGED_PROMPT_CHARS)}... (${text.length - LOGGED_PROMPT_CHARS} more chars)` : text
  const attached = files.length > 0 ? `, files: ${files.map((file) => file.name).join(', ')}` : ''
  logger.log(`${route.kind} from ${author.username} in ${target}${attached}: ${JSON.stringify(cut)}`)
}

// Prompt IDs map a Discord message to its inbox item without stored state (spec 9.2.2).
export function promptIdForMessage(messageId: string): string {
  return `msg_discord_${messageId}`
}

import { keepCleared, saidIn, tellCleared, type Cleared } from './put-back.ts'
import { changeQueue, findSent, queueTurn, resubmission, type Submission } from './queue-plan.ts'
import { forgetUnsettled, unsettled, once } from './delivery-store.ts'
export async function prompt(
  bot: Bot,
  {
    sessionId,
    threadId,
    threadName,
    text,
    author,
    messageId,
    delivery,
    files = [],
    voiceNote,
    skills = [],
    id = promptIdForMessage(messageId),
    echo,
    sender,
    interrupted,
    added,
    said,
  }: {
    sessionId: string
    threadId: string
    threadName: string
    text: string
    author: Author
    // The Discord message (or interaction) this prompt came from.
    messageId: string
    delivery: 'steer' | 'queue'
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    // Skill IDs attached to the prompt (`/<skill>-skill`).
    skills?: readonly string[]
    id?: string
    // Line the thread shows when OpenCode takes the prompt (queue.ts), for
    // inputs that have no Discord message: wakes, scheduled runs.
    echo?: string
    // Unset: a person typed it in Discord.
    sender?: Sender
    interrupted?: string | null
    added?: boolean
    said?: string
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const { attached, attachments } = await splitPromptFiles(files, bot.peerDataDirs.length > 0)
  const dismissedButtons = sender ? [] : [...new Set([...(bot.store.getState().threads[threadId]?.agentUi ?? []), ...askedBefore(bot, threadId)]
    .filter((pending) => pending.sessionId === sessionId && !/^User clicked: /.test(text))
    .flatMap((pending) => pending.buttons ? pending.buttons.map((item) => `button "${item.label}"`.slice(0, 80)) : ['file upload request']))]
    .slice(0, 10)
  const talk = sender ? undefined : bot.features.ingress.spoken(messageId)
  const replied = bot.features.ingress.replied(messageId)
  const discord: TurnContext & { home?: string; private?: true; said?: string } = { userId: author.id, username: author.username, messageId, threadId, threadName, attachments, ...(interrupted && { interrupted }), ...(added && { added }), ...(talk && { talk }), ...(replied && { replied }), ...(dismissedButtons.length > 0 && { dismissedButtons }), ...(bot.home && { home: bot.home }), ...(isPrivate(bot, threadId) && { private: true }), ...(said && { said }) }
  const captionless = !text.trim() && attachments.length > 0 && attached.length === 0
  const next: Submission = {
      sessionID: sessionId,
      id,
      text: captionless ? NO_CAPTION : text,
      files: attached,
      ...(skills.length > 0 && { skills: skills.map((skill) => ({ id: skill })) }),
      delivery,
      metadata: { discord: { ...discord, ...(captionless && {captionless:true}), ...(bot.mentions && {mentionId:bot.mentions.forAgent(author.id)}), ...(voiceNote && { voiceNote }), ...(echo && { echo }) }, ...(sender && { sender }) },
  }
  const result = await oc(bot, 'session.prompt', client => client.session.prompt(next))
  if (result instanceof Error) return result
}

// OpenCode V2 shows the model only png/jpeg/gif/webp images, PDFs and text
// files; it drops other files silently, and one file over 20 MB fails the
// whole prompt (core/src/session/prompt.ts, session/runner/to-llm-message.ts).
// Those go to the model as local paths instead.
const OPENCODE_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const INLINE_MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'])
const PATH_ONLY_EXTENSIONS = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.mp3', '.m4a', '.wav', '.ogg', '.oga', '.opus', '.flac', '.aac', '.caf',
  '.zip', '.gz', '.tgz', '.xz', '.bz2', '.7z', '.rar', '.tar', '.dmg', '.iso', '.exe', '.bin', '.heic', '.heif', '.psd', '.sqlite', '.db',
])

// `attachments` keeps every file in the user's order, so "the second image" resolves.
export async function splitPromptFiles(files: readonly PromptFile[], keepSource = false) {
  const attached: Array<{ uri: string; name: string }> = []
  const attachments: PromptAttachment[] = []
  const sizes: number[] = []
  let carried = 0
  for (const file of files) {
    if (file.missing) {
      attachments.push({ name: file.name, path: '', inline: false, missing: true })
      continue
    }
    const local = promptFilePath(file)
    const stat = await fs.promises.stat(file.small ? fileURLToPath(file.small) : local).catch(() => null)
    const size = stat?.size ?? 0
    const tooBig = size > OPENCODE_MAX_ATTACHMENT_BYTES || PATH_ONLY_EXTENSIONS.has(path.extname(file.name).toLowerCase()) || carried + size > OPENCODE_MAX_PROMPT_BYTES
    if (!tooBig) {
      attached.push({ uri: file.small ?? file.uri, name: file.name })
      sizes.push(size)
      carried += size
    }
    // Text files count as not inline: the extension cannot tell text from binary.
    attachments.push({ name: file.name, path: local, inline: !tooBig && INLINE_MEDIA_EXTENSIONS.has(path.extname(file.name).toLowerCase()), ...(keepSource && file.source) })
  }
  return { attached, attachments, sizes }
}

// Questions and permissions of the thread that wait for the user. `sessionId`: only those of
// that session and its subagents (a steer of the root leaves a btw's questions alone), else all.
export async function cancelPendingUi(bot: Bot, { threadId, sessionId }: { threadId: string; sessionId?: string }): Promise<OpenCodeUnavailableError | OpenCodeError | { settled: number }> {
  if (!bot.opencode.endpoint) return new OpenCodeUnavailableError({ reason: 'not connected' })
  const view = bot.store.getState().threads[threadId]
  if (!view) return { settled: 0 }
  const tree = sessionId ? sessionTree(view, sessionId) : null
  const owned = (item: { sessionId: string }) => !tree || tree.has(item.sessionId)
  const forms = Object.entries(view.forms).filter(([, form]) => owned(form)).map(([formID, form]) =>
    oc(bot, 'session.form.cancel', (client) => client.session.form.cancel({ sessionID: form.sessionId, formID })),
  )
  const permissions = Object.entries(view.permissions).filter(([, request]) => owned(request)).map(([requestID, request]) =>
    oc(bot, 'permission.reply', (client) => client.permission.reply({ sessionID: request.sessionId, requestID, decision: 'reject' })),
  )
  // Settled meanwhile by someone else is fine: log and go on.
  for (const result of await Promise.all([...forms, ...permissions])) {
    if (result instanceof Error) logger.warn(`cancel pending UI in ${threadId}`, result)
  }
  return { settled: forms.length + permissions.length }
}

async function makeWay(bot: Bot, { threadId, sessionId }: { threadId: string; sessionId: string }): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const cancelled = await cancelPendingUi(bot, { threadId, sessionId })
  if (cancelled instanceof Error) return cancelled
  const interrupted = await interrupt(bot, sessionId)
  if (interrupted instanceof Error || !cancelled.settled) return interrupted
  const ended = await oc(bot, 'session.wait', (client) => client.session.wait({ sessionID: sessionId }, { signal: AbortSignal.timeout(END_MS) }))
  if (ended instanceof Error) logger.warn(`the run in ${threadId} has not ended yet`, ended)
}
const END_MS = 10_000

export async function interrupt(bot: Bot, sessionId: string): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const result = await oc(bot, 'session.interrupt', (client) => client.session.interrupt({ sessionID: sessionId, resume: false }))
  if (result instanceof Error) return result
}

export async function stopRun(bot: Bot, { sessionId, threadId }: { sessionId: string; threadId: string }): Promise<Error | void> {
  const interrupted = await interrupt(bot, sessionId)
  if (interrupted instanceof Error) return interrupted
  const waited = await oc(bot, 'session.wait', (client) => client.session.wait({ sessionID: sessionId }))
  if (waited instanceof Error) return waited
  const again = await bot.features.queues.whileMoving(threadId, () => changeQueue<never>(bot, sessionId, async (waiting) => {
    const queued = waiting.filter((item) => item.delivery === 'queue')
    await replacing(bot, { threadId, inboxIDs: queued.map((item) => item.id), status: STILL })
    return queued.length > 0 ? { replacements: queued.map((item) => ({ old: item.id, next: resubmission(item) })) } : null
  }))
  if (again instanceof Error) return again
}

const DAY_MS = 24 * 60 * 60_000
const interruptKey = (sessionId: string, messageId: string) => `interrupt:${sessionId}:${messageId}`

export async function arrived(bot: Bot, { sessionId, messageId, since = sentSince(messageId) ?? Date.now() - DAY_MS }: { sessionId: string; messageId: string; since?: number }): Promise<string | null | Error> {
  const id = promptIdForMessage(messageId), found = await findSent(bot, sessionId, [id], since)
  if (found instanceof Error) return found
  const there = found.get(id)
  if (there) return there.text
  forgetUnsettled(bot, interruptKey(sessionId, messageId))
  return null
}

// A plain message: it replaces whatever the session is doing.
export async function steer(
  bot: Bot,
  input: {
    sessionId: string
    threadId: string
    threadName: string
    text: string
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    skills?: readonly string[]
    echo?: string
    sender?: Sender
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const key = interruptKey(input.sessionId, input.messageId)
  if (unsettled(bot, key)) {
    const there = await arrived(bot, input)
    if (there instanceof Error) return new OpenCodeError({ operation: 'look for a message that came again', cause: there })
  }
  const work = await once(bot, key, async () => {
    const work = runningWork(bot.store.getState().threads[input.threadId])
    const stopped = await makeWay(bot, { threadId: input.threadId, sessionId: input.sessionId })
    if (stopped instanceof Error) return stopped
    return work
  })
  if (work instanceof Error) return work
  return prompt(bot, { ...input, delivery: 'steer', interrupted: work })
}

function add(bot: Bot, input: Parameters<typeof steer>[1]) {
  if (retrying(bot, input.threadId)) return steer(bot, input)
  if (joinsUnseen(bot, input.threadId)) return prompt(bot, { ...input, delivery: 'queue' })
  return prompt(bot, { ...input, delivery: 'steer', added: working(bot, input.threadId) })
}
function joinsUnseen(bot: Bot, threadId: string): boolean {
  return working(bot, threadId) && !showsRun(bot, threadId)
}
function retrying(bot: Bot, threadId: string): boolean {
  return Boolean(bot.store.getState().threads[threadId]?.waiting)
}
function working(bot: Bot, threadId: string): boolean {
  const view = bot.store.getState().threads[threadId]
  return view !== undefined && isBusy(view)
}

export async function mergeQueue(bot: Bot, { threadId }: { threadId: string }): Promise<OpenCodeUnavailableError | OpenCodeError | { merged: number; ids: string[] }> {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  let merging = new Set<string>()
  const ids = await bot.features.queues.whileMoving(threadId, () => changeQueue<never>(bot, sessionId, async (waiting) => {
    const groups = mergeGroups(waiting.filter((item) => item.delivery === 'queue' && !item.payload.skills?.length))
    const first = groups.findIndex((group) => group.length > 1)
    if (first < 0) return null
    const merge = groups.slice(first).map((sources, index) => ({ sources, ...(sources.length > 1 && { id: `msg_merged_${Date.now()}${index || ''}` }) }))
    for (const { id: into, sources } of merge) {
      const inboxIDs = sources.map((item) => item.id)
      if (into) merging = new Set([...merging, ...inboxIDs])
      await replacing(bot, { threadId, inboxIDs, status: into ? MERGED : STILL, ...(into && { merged: { ids: inboxIDs, into } }) })
    }
    return { replacements: merge.flatMap(({ sources }) => sources.map((item) => ({ old: item.id }))), merge }
  }))
  if (ids instanceof Error) return ids
  const merged = ids.filter((id) => merging.has(id))
  return { merged: merged.length, ids: merged }
}

export async function handOver(bot: Bot, { threadId, after }: { threadId: string; after: number }): Promise<OpenCodeUnavailableError | OpenCodeError | { handed: number }> {
  const view = bot.store.getState().threads[threadId], sessionId = view && rootSession(bot, threadId)
  if (!view || !isBusy(view) || view.waiting || !sessionId || bot.features.threadQuestions.answering(threadId)) return { handed: 0 }
  if (sessionId instanceof Error) return sessionId
  let handed = 0
  const done = await bot.features.queues.whileMoving(threadId, () => changeQueue<never>(bot, sessionId, async (waiting) => {
    const queued = waiting.filter((item) => item.delivery === 'queue')
    const parts = new Map(queued.map((item) => [item, item.payload.skills?.length ? [] : promptParts(item)]))
    const agents = queued.filter((item) => parts.get(item)!.some(byItself))
    const mixed = agents.filter((item) => parts.get(item)!.some((part) => !byItself(part)))
    const sent = agents.flatMap((item) => parts.get(item)!.filter(byItself))
    if (!sent.some((part) => Date.now() - part.at >= after)) return null
    handed = sent.length
    const now = Date.now(), into = agents.length === 1 && !agents[0]!.payload.metadata?.['merged'] ? undefined : `msg_merged_${now}`
    const again = mixed.length ? queued.slice(queued.indexOf(mixed[0]!)).filter((item) => !agents.includes(item) || mixed.includes(item)) : []
    const gone = queued.filter((item) => agents.includes(item) || again.includes(item)).map((item) => item.id)
    await replacing(bot, { threadId, inboxIDs: again.filter((item) => !agents.includes(item)).map((item) => item.id), status: STILL })
    const stands = mixed.length === 0
    await replacing(bot, { threadId, inboxIDs: agents.map((item) => item.id), status: stands ? readAt(now) : MERGED, ...(into && { merged: { ids: agents.filter((item) => !mixed.includes(item)).map((item) => item.id), into } }) })
    return { replacements: gone.map((old) => ({ old })), merge: [
      { ...(into && { id: into }), sources: agents, only: 'agents' as const, stands },
      ...again.map((item, index) => (mixed.includes(item) ? { id: `msg_merged_${now}${index + 1}`, sources: [item], only: 'others' as const } : { sources: [item] })),
    ] }
  }))
  if (done instanceof Error) return done
  return { handed: done.length > 0 ? handed : 0 }
}

export async function cancelQueuedPrompt(bot: Bot, { threadId, inboxID }: { threadId: string; inboxID: string }) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  const result = await queueTurn(bot, sessionId, () => oc(bot, 'session.inbox.cancel', (client) => client.session.inbox.cancel({ sessionID: sessionId, inboxID })))
  if (result instanceof Error) return result
}

export async function clearQueue(
  bot: Bot,
  { threadId, position }: { threadId: string; position?: number | null },
): Promise<OpenCodeUnavailableError | OpenCodeError | Cleared> {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  return queueTurn(bot, sessionId, async () => {
    const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: sessionId }))
    if (inbox instanceof Error) return inbox
    // Read before cancelling: the view has the text as the thread showed it (a queued command by its typed name).
    const view = bot.store.getState().threads[threadId]
    const shown = new Map(view ? waitingItems(view).map((item) => [item.inboxID, item]) : [])
    const items = inbox.flatMap((item) => (item.type === 'user' ? [item] : []))
    const targets = position ? items.filter((item) => item.delivery === 'queue').slice(position - 1, position) : items.filter((item) => item.delivery === 'queue' || shown.has(item.id) || wasAdded(item.payload.metadata))
    const back = keepCleared(bot, { threadId, sessionId, items: targets })
    const ours = ({ id, payload }: (typeof targets)[number]) => cameFrom(payload.metadata, { threadId: null, home: bot.home ?? null }) || (shown.has(id) && !shown.get(id)!.away)
    const outcome = (gone: typeof targets): Cleared => {
      const said = copyOf(bot, threadId) === 'all' ? gone : gone.filter(ours)
      const unseen = gone.length - said.length
      return { cleared: said.map((item) => saidIn(item, shown.get(item.id)?.text ?? stripTurnContext(item.payload.text))), ...(unseen > 0 && { unseen }), ...(back && { back }) }
    }
    for (const [i, item] of targets.entries()) {
      const result = await oc(bot, 'session.inbox.cancel', (client) => client.session.inbox.cancel({ sessionID: sessionId, inboxID: item.id }))
      if (result instanceof Error) return clearedSoFar(bot, threadId, outcome(targets.slice(0, i + 1)), result)
    }
    return outcome(targets)
  })
}

async function clearedSoFar<E extends Error>(bot: Bot, threadId: string, result: Cleared, error: E): Promise<E> {
  const told = await tellCleared(bot, { threadId, stopped: false, result })
  if (told instanceof Error) logger.warn(`what was cleared in ${threadId} is not said there`, told)
  return error
}

// /abort: stop the run and the running btws, drop the queue, cancel pending questions and permissions.
export async function abort(bot: Bot, { threadId }: { threadId: string }) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  await cancelSleep(bot, sessionId)
  const cleared = await clearQueue(bot, { threadId })
  if (cleared instanceof Error) return cleared
  const cancelled = await cancelPendingUi(bot, { threadId })
  if (cancelled instanceof Error) return clearedSoFar(bot, threadId, cleared, cancelled)
  const btws = Object.entries(bot.store.getState().threads[threadId]?.btws ?? {}).flatMap(([id, btw]) => (btw.running ? [id] : []))
  for (const id of [sessionId, ...btws]) {
    const interrupted = await interrupt(bot, id)
    if (interrupted instanceof Error) return clearedSoFar(bot, threadId, cleared, interrupted)
  }
  // interrupt does not stop user shells (`!cmd`): they run in the background.
  const killed = await killShells(bot, { sessionId })
  if (killed instanceof Error) return clearedSoFar(bot, threadId, cleared, killed)
  return cleared
}

// `!cmd` (spec 9.2.1): native session.shell, not interrupting and not
// queued. The request returns only when the command ends, so it is never
// awaited; output arrives as session.shell.* events.
export function shell(bot: Bot, { threadId, sessionId, command }: { threadId: string; sessionId: string; command: string }) {
  const client = bot.opencode.endpoint?.client
  if (!client) return new OpenCodeUnavailableError({ reason: 'not connected' })
  bot.eventLoop.dispatch(threadId, { type: 'kimaki.shell', command })
  void client.session
    .shell({ sessionID: sessionId, command })
    .catch((cause) => new OpenCodeError({ operation: 'session.shell', cause }))
    .then((result) => {
      if (!(result instanceof Error)) return
      logger.error(`shell in ${threadId} failed`, result)
      bot.eventLoop.dispatch(threadId, { type: 'kimaki.shell', command, failed: true })
      bot.effects.run(threadId, [{ type: 'send', text: formatError(result.message), notify: true }], new Set())
    })
}

// User shells of a session that still run (for /abort).
async function killShells(bot: Bot, { sessionId }: { sessionId: string }): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  const location = { directory: info.location.directory }
  const shells = await oc(bot, 'shell.list', (client) => client.shell.list({ location }))
  if (shells instanceof Error) return shells
  const running = shells.data.filter((item) => item.status === 'running' && item.metadata['sessionID'] === sessionId)
  for (const item of running) {
    const removed = await oc(bot, 'shell.remove', (client) => client.shell.remove({ id: item.id, location }))
    if (removed instanceof Error) return removed
  }
}

// `/name args`: an OpenCode command when the project has it, else plain text.
async function command(
  bot: Bot,
  input: {
    sessionId: string
    threadId: string
    threadName: string
    directory: string
    route: Extract<Route, { kind: 'command' }>
    author: Author
    messageId: string
    files: readonly PromptFile[]
    echo?: string
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const { route } = input
  const commands = await oc(bot, 'command.list', (client) => client.command.list({ location: { directory: input.directory } }))
  if (commands instanceof Error) return commands
  const typed = `/${route.name}${route.arguments ? ` ${route.arguments}` : ''}`
  if (!commands.data.some((candidate) => candidate.name === route.name)) {
    if (route.queue) return prompt(bot, { ...input, text: typed, delivery: 'queue' })
    if (route.add) return add(bot, { ...input, text: typed })
    return steer(bot, { ...input, text: typed })
  }
  const waits = route.queue || (route.add && joinsUnseen(bot, input.threadId))
  const adding = route.add && !waits && !retrying(bot, input.threadId)
  if (!waits && !adding) {
    const stopped = await makeWay(bot, { threadId: input.threadId, sessionId: input.sessionId })
    if (stopped instanceof Error) return stopped
  }
  const added = adding && working(bot, input.threadId)
  const { attached, attachments } = await splitPromptFiles(input.files)
  const block = attachmentsBlock(attachments)
  bot.eventLoop.dispatch(input.threadId, { type: 'kimaki.command', text: typed, username: input.author.username, messageId: discordMessageId(input.messageId), echo: input.echo ?? null, ...(added && { added }) })
  const result = await oc(bot, 'session.command', (client) =>
    client.session.command({
      sessionID: input.sessionId,
      name: route.name,
      text: block ? `${route.arguments}\n\n${block}`.trim() : route.arguments,
      files: attached,
      delivery: waits ? 'queue' : 'steer',
    }),
  )
  if (result instanceof Error) {
    bot.eventLoop.dispatch(input.threadId, { type: 'kimaki.command-failed' })
    return result
  }
}

// A route for an existing session (every kind that stays in its thread).
export async function runInSession(
  bot: Bot,
  {
    sessionId,
    threadId,
    threadName,
    directory,
    route,
    author,
    messageId,
    files,
    voiceNote,
    echo,
    sender,
    model,
  }: {
    sessionId: string
    threadId: string
    threadName: string
    directory: string
    route: Exclude<Route, { kind: 'btw' | 'fork' | 'new-session' }>
    author: Author
    messageId: string
    files: readonly PromptFile[]
    voiceNote?: VoiceNote
    echo?: string
    sender?: Sender
    model?: ModelChoice | null
  },
) {
  const base = { sessionId, threadId, threadName, author, messageId, files, voiceNote, echo, sender }
  switch (route.kind) {
    case 'shell':
      return shell(bot, { threadId, sessionId, command: route.command })
    case 'command':
      return command(bot, { ...base, directory, route })
    case 'skill':
      return steer(bot, { ...base, text: route.arguments, skills: [route.id] })
    case 'queue':
      // A queued voice message does not switch the agent: that would change the running turn.
      if (route.agent) logger.log(`ignoring agent ${route.agent} of a queued message`)
      return prompt(bot, { ...base, text: route.text, delivery: 'queue' })
    case 'add':
      if (route.agent) logger.log(`ignoring agent ${route.agent} of an added message`)
      return add(bot, { ...base, text: route.text })
    case 'steer': {
      const agent = route.agent
      if (agent) {
        const switched = await switchAgent(bot, { sessionId, directory, agent, model })
        if (switched instanceof Error) return switched
      }
      return steer(bot, { ...base, text: route.text })
    }
  }
}

// One entry point for thread input of every source (spec 9.4).
export async function dispatch(
  bot: Bot,
  {
    conversation,
    route,
    author,
    messageId,
    files = [],
    voiceNote,
    echo,
    sender,
    model,
    parentSessionId,
    btw,
    sleepsOn = false,
  }: {
    conversation: Conversation
    route: Route
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    echo?: string
    sender?: Sender
    model?: ModelChoice | null
    // `kimaki send --parent-session`: only a fork or btw records it, the session itself exists.
    parentSessionId?: string
    // The input continues this btw session (a Discord reply to one of its messages), not the root.
    btw?: string
    sleepsOn?: boolean
  },
) {
  // askBtw, forkWithPrompt and startSession log their own input.
  if (route.kind !== 'btw' && route.kind !== 'fork' && route.kind !== 'new-session') {
    logPrompt({ route, author, target: `${btw ? `btw ${btw} in ` : ''}${conversation.isThread() ? 'thread' : 'coordinator'} ${conversation.id}`, files })
  }
  if (btw && (route.kind === 'shell' || route.kind === 'command')) {
    return new ConfigError({ reason: 'A reply to a btw answer continues that btw with a prompt. Send shell and OpenCode commands without replying: they run in the main session.' })
  }
  const bound = rootSession(bot, conversation.id)
  if (bound instanceof Error) return bound
  await recordPromptLinks(bot, { sessionId: bound, text: routeText(route), senderSessionId: sender?.sessionId })
  // New input for the root supersedes its pending `kimaki sleep`. A btw or a fork runs beside it.
  if (!btw && !sleepsOn && route.kind !== 'btw' && route.kind !== 'fork') await cancelSleep(bot, bound)
  const found = await conversationProject(bot, conversation)
  const replaced = !btw && found instanceof Error && isSessionGone(found) ? await replaceGoneSession(bot, { conversation, sessionId: bound, route, author }) : null
  if (replaced instanceof Error) return replaced
  const root = replaced ?? bound
  const project = replaced ? await conversationProject(bot, conversation) : found
  if (project instanceof Error) return project
  const sessionId = btw ?? root
  if (btw) {
    // Routes it again when a rebind or a cold view lost it; the reply joins its messages.
    bot.eventLoop.bindBtw({ threadId: conversation.id, sessionId: btw })
    // A `. btw` reply asks a new btw, which owns its question message (askBtw).
    const recorded = route.kind !== 'btw' && discordMessageId(messageId) ? await recordBtwMessage(bot, { messageId, sessionId: btw }) : undefined
    if (recorded instanceof Error) return recorded
  }
  const marked = await ensureSessionMarker(bot, {
    sessionId,
    conversation,
    channelId: project.channelId,
    directory: project.directory,
    userId: author.id,
  })
  if (marked instanceof Error) return marked
  await whenIdle(bot, conversation.id, async () => {
    await syncPostInstructions(bot, sessionId)
    await Promise.race([syncSecretInstructions(bot, { sessionId, threadId: conversation.id }), sleep(2_000)])
    await syncJobInstructions(bot, sessionId)
    await syncShowingChanges(bot, sessionId)
  })
  // A person wrote in a worker thread: its coordinator learns about it now, without waking (the run's end wakes it).
  if (!sender && !btw && conversation.isThread() && route.kind !== 'new-session') {
    void noteThreadPrompt(bot, { sessionId, threadId: conversation.id, threadName: conversation.name, text: routeText(route), username: author.username, kind: route.kind })
  }
  switch (route.kind) {
    case 'btw':
      return once(bot, `btw:${conversation.id}:${messageId}`, () => askBtw(bot, { source: conversation, sessionId, text: route.text, author, messageId, files, voiceNote, agent: route.agent, model, parentSessionId, sender, echo }))
    case 'fork':
      return once(bot, `fork:${conversation.id}:${messageId}`, () => forkWithPrompt(bot, { source: conversation, sessionId, text: route.text, author, messageId, files, voiceNote, agent: route.agent, model, parentSessionId, sender }))
    case 'new-session':
      // A fresh conversation in the same channel, with no history.
      return startSession(bot, {
        channelId: project.channelId,
        directory: project.directory,
        route: { kind: 'steer', text: route.text, ...(route.agent && { agent: route.agent }) },
        author,
        messageId,
        startMessageId: null,
        files,
        voiceNote,
        sender,
      })
    default: {
      // The coordinator keeps its agent and model: a worker's `kimaki send --agent <current_agent>` names the worker's agent.
      const coordinator = !conversation.isThread() && !btw
      if (coordinator && route.kind === 'steer' && route.agent) logger.log(`ignoring agent ${route.agent} of a prompt to coordinator ${conversation.id}`)
      return runInSession(bot, {
        sessionId,
        threadId: conversation.id,
        threadName: conversation.name,
        directory: project.directory,
        route: coordinator && route.kind === 'steer' ? { kind: 'steer', text: route.text } : route,
        author,
        messageId,
        files,
        voiceNote,
        echo,
        sender,
        model: coordinator ? null : model,
      })
    }
  }
}

// --- Session history: /undo, /redo.

// Revert needs an idle session: stop the run first, like the OpenCode TUI.
async function idleSession(bot: Bot, threadId: string) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  const view = bot.store.getState().threads[threadId]
  if (view && isBusy(view)) {
    const interrupted = await interrupt(bot, sessionId)
    if (interrupted instanceof Error) return interrupted
    const waited = await oc(bot, 'session.wait', (client) => client.session.wait({ sessionID: sessionId }))
    if (waited instanceof Error) return waited
  }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  // All user messages, oldest first: revert boundaries are user messages.
  const messages = await oc(bot, 'message.list', (client) => allMessages({ client, sessionId, type: 'user' }))
  if (messages instanceof Error) return messages
  return { sessionId, revert: info.revert?.messageID ?? null, messages }
}

// Undo only rewinds the conversation: `files: false` makes OpenCode skip snapshot.restore,
// so the project files stay as they are.
// TODO: let users opt in to reverting files too (setting or /undo option) if they ask for it.
const revertFiles = false

// Hides the last turn. Repeating goes one turn further back.
export async function undo(bot: Bot, { threadId }: { threadId: string }) {
  const session = await idleSession(bot, threadId)
  if (session instanceof Error) return session
  const { messages } = session
  const boundary = session.revert ? messages.findIndex((message) => message.id === session.revert) : messages.length
  const target = messages[boundary - 1]
  if (!target) return { reverted: false }
  const staged = await oc(bot, 'session.revert.stage', (client) =>
    client.session.revert.stage({ sessionID: session.sessionId, messageID: target.id, files: revertFiles }),
  )
  if (staged instanceof Error) return staged
  return { reverted: true }
}

// One turn forward again; past the last turn the revert is cleared.
export async function redo(bot: Bot, { threadId }: { threadId: string }) {
  const session = await idleSession(bot, threadId)
  if (session instanceof Error) return session
  if (!session.revert) return { restored: 'nothing' as const }
  const index = session.messages.findIndex((message) => message.id === session.revert)
  const next = index >= 0 ? session.messages[index + 1] : undefined
  if (!next) {
    const cleared = await oc(bot, 'session.revert.clear', (client) => client.session.revert.clear({ sessionID: session.sessionId }))
    if (cleared instanceof Error) return cleared
    return { restored: 'all' as const }
  }
  const staged = await oc(bot, 'session.revert.stage', (client) =>
    client.session.revert.stage({ sessionID: session.sessionId, messageID: next.id, files: revertFiles }),
  )
  if (staged instanceof Error) return staged
  return { restored: 'step' as const }
}

// --- `kimaki send` and remote sends.

const LONG_MESSAGE = 700

// The target channel belongs to another machine: post an envelope there and
// wait for that machine's bot to answer with the result (remote-send.ts).
async function remoteSend(bot: Bot, input: SendInput) {
  const targetId = input.threadId ?? input.channelId
  if (!targetId) return new ConfigError({ reason: 'Remote sends require --channel or --thread' })
  const target = await bot.discord.channels
    .fetch(targetId)
    .catch((cause) => new DiscordError({ operation: 'fetch remote target', cause }))
  if (target instanceof Error) return target
  if (!target?.isSendable()) return new ConfigError({ reason: 'Remote target is not sendable' })
  const senderThread = input.senderSessionId ? bot.store.getState().sessionThreads[input.senderSessionId] : undefined
  const named = input.senderSessionId && !input.sourceSessionId
    ? { ...input, sourceSessionId: input.senderSessionId, ...(senderThread && { sourceThreadId: senderThread }), sourceMachine: os.hostname() }
    : input
  const envelope = remoteEnvelope(named, bot.hubGateway ? HUB_TEXT_LIMIT : undefined)
  if (envelope instanceof Error) return envelope
  type Result = Error | RemoteResult
  let posted: string | undefined
  let done = false
  const waits = async (messageId: string, onlyIfOff: boolean): Promise<Result | null> => {
    const standing = await standingOf(bot, messageId)
    if (done || standing === null || (onlyIfOff && (standing?.state !== 'committed' || standing.online))) return null
    if (standing?.state === 'failed') return new ConfigError({ reason: `${standing.machine} did not take this message: ${standing.reason ?? 'no reason given'}` })
    return bot.features.remoteWaits.keep(bot, messageId, { channelId: targetId, requestId: envelope.requestId, machine: standing?.machine ?? null, taken: standing?.state === 'accepted', sessionId: input.senderSessionId ?? null, words: input.prompt })
  }
  return new Promise<Result>((resolve) => {
    const finish = (result: Result) => {
      done = true
      clearTimeout(timer)
      bot.discord.off(Events.MessageCreate, receive)
      resolve(result)
    }
    const receive = (message: Message) => {
      if (message.author.id !== bot.discord.user?.id || message.channelId !== targetId) return
      const result = parseRemoteResult({ footer: message.embeds[0]?.footer?.text, requestId: envelope.requestId })
      if (result && !(result instanceof Error) && input.senderSessionId) {
        void linkRemote(bot, { sessionId: input.senderSessionId, remote: { sessionId: result.sessionId, threadId: result.threadId } })
      }
      if (result && !(result instanceof Error) && input.threadId) void message.delete().catch((error: Error) => logger.warn('remove the receipt of a remote send', error))
      if (result) finish(result)
    }
    const timer = setTimeout(() => void (async () => finish((posted && (await waits(posted, false))) || noAnswerError()))(), REMOTE_TIMEOUT_MS)
    bot.discord.on(Events.MessageCreate, receive)
    void target
      .send({ content: envelope.content, embeds: [{ footer: { text: envelope.footer } }], files: envelope.attachments, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications })
      .then(async (message) => {
        posted = message.id
        const off = await waits(message.id, true)
        if (off) finish(off)
      })
      .catch((cause) => finish(new DiscordError({ operation: 'send remote envelope', cause })))
  })
}

// The model a `kimaki send` follow-up switches to: --model, else the model a new --agent brings,
// else the session's own. --variant sets its thinking level; OpenCode keeps it for the session.
async function followUpModel(
  bot: Bot,
  { sessionId, model, variant, agent }: { sessionId: string; model: { providerID: string; id: string } | null; variant: string | null; agent?: string },
): Promise<Error | ModelChoice | null> {
  if (!variant) return model && { ...model, variant: null }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  const directory = info.location.directory
  const selected = !model && agent ? await agentSelection(bot, { directory, agent }) : null
  if (selected instanceof Error) return selected
  // Naming the session's current agent keeps its model, like switchAgent.
  const agentModel = selected && selected.agent !== info.agent ? selected.model : null
  return withVariant(bot, { directory, model: model ?? agentModel ?? info.model ?? null, agent: selected?.agent ?? info.agent ?? null, variant })
}

export function layDown(bot: Bot, { sessionId, text, from, sender, echo }: { sessionId: string; text: string; from?: string; sender?: string; echo?: string }) {
  return oc(bot, 'session.synthetic', (client) => client.session.synthetic({
    sessionID: sessionId, text: `<relay>News${from ? ` from the agent of thread "${attribute(from)}"` : ''}, no answer needed:\n\n${harmless(text)}</relay>`,
    description: 'News of another agent', metadata: { source: FYI, ...(echo && { echo }), ...(sender && { from: sender }), ...(bot.home && { home: bot.home }) }, resume: false,
  }))
}

export async function send(
  bot: Bot,
  input: SendInput,
  { localOnly = false, task, shownIn, messageId: given, clicked, buttons, username, person = false, back = false, onThreadCreated }: { onThreadCreated?: (threadId: string) => void;  localOnly?: boolean; task?: ScheduledRun; shownIn?: string; messageId?: string; clicked?: boolean; buttons?: string; username?: string; person?: boolean; back?: boolean } = {},
) {
  if (input.worktree !== undefined && (input.cwd || input.threadId || input.sessionId || input.notifyOnly)) {
    return new ConfigError({ reason: '--worktree requires a new session without --cwd or --notify-only.' })
  }
  if (input.baseBranch && input.worktree === undefined) return new ConfigError({ reason: '--base-branch requires --worktree.' })
  if (input.permissions?.length && (input.threadId || input.sessionId || input.notifyOnly)) {
    return new ConfigError({ reason: '--permission applies only to new sessions. Start a new session without --thread, --session, or --notify-only' })
  }
  const userIds = (input.user ?? []).map((user) => user.replace(/[<@!>]/g, ''))
  const author = { id: userIds[0] ?? bot.discord.user!.id, username: task ? `routine #${task.id}` : (username ?? 'CLI') }
  // Every --user joins the thread; startSession adds them to a new session itself.
  // Not awaited: the prompt does not wait for Discord round trips.
  const addMembers = (thread: Conversation, ids: readonly string[]) => {
    // A coordinator channel has no thread members to add.
    if (!thread.isThread()) return
    for (const id of ids) void thread.members.add(id).catch((error: Error) => logger.warn(`add thread member ${id}`, error))
  }
  const messageId = shownIn ?? given ?? crypto.randomUUID()
  if ((clicked || person) && userIds[0]) bot.features.askers.heard(messageId, userIds[0])
  // Also set without a session (routines, a terminal): it marks the prompt as not typed by a person.
  const kind: Sender['kind'] = clicked ? 'click' : task ? 'routine' : input.senderSessionId || input.sourceSessionId ? 'agent' : 'terminal'
  const fromThreadId = input.senderSessionId ? bot.store.getState().sessionThreads[input.senderSessionId] : input.sourceThreadId
  const fromChannel = fromThreadId ? bot.discord.channels.cache.get(fromThreadId) : undefined
  const fromThread = fromChannel && 'name' in fromChannel && typeof fromChannel.name === 'string' ? fromChannel.name : undefined
  const sender: Sender | undefined = person ? undefined : {
    ...(input.senderSessionId && { sessionId: input.senderSessionId }), ...(input.wait !== undefined && { waitUntil: Date.now() + input.wait * 1000 }), ...(clicked && { clicked: true as const }), ...(buttons && { buttons }),
    kind, ...(kind === 'terminal' && input.script && { script: true as const }), ...(kind === 'agent' && fromThread && { fromThread }), ...(kind === 'agent' && input.senderSessionId && fromThreadId && { fromThreadId }),
    ...(kind === 'agent' && !input.senderSessionId && input.sourceThreadId && { source: { thread: input.sourceThreadId, ...(input.sourceMachine && { machine: input.sourceMachine }) } }),
  }
  const route: Route | null = input.fyi ? { kind: 'steer', text: stripQueueSuffix(input.prompt.trim()).text } : parseTextMessage({ content: input.prompt })
  if (!route || (input.fyi && 'text' in route && !route.text)) return new ConfigError({ reason: 'Prompt is empty' })
  if (input.agent && (route.kind === 'steer' || route.kind === 'btw' || route.kind === 'fork')) route.agent = input.agent
  const source = input.sourceSessionId || input.sourceThreadId
    ? { sessionId: input.sourceSessionId ?? null, threadId: input.sourceThreadId ?? null, machine: input.sourceMachine ?? null }
    : null
  if (source && 'text' in route) route.text = `${route.text}\n\n${sourceLine(source)}`

  const flags = modelFlags(input)
  if (flags instanceof Error) return flags
  const lent = kind === 'agent' || kind === 'routine' ? notByAgents(flags.model) : null
  if (lent) return lent
  const levelled = async <T>(choose: (variant: string | null) => Promise<T | Error>) => {
    const chosen = await choose(flags.variant)
    if (!(chosen instanceof ConfigError) || !task || !flags.variant) return chosen
    logger.warn(`routine ${task.id}`, chosen)
    return choose(null)
  }

  if (input.sessionId || input.threadId) {
    // `--session <btw session>` continues that btw, like a Discord reply to its answer.
    const btw = input.sessionId && bot.store.getState().btws[input.sessionId] ? input.sessionId : undefined
    const threadId = input.threadId ?? (btw ? bot.store.getState().btws[btw] : threadOfSession(bot, input.sessionId!))
    if (!threadId) return new ConfigError({ reason: 'No local thread for this session. Use --thread on its owning machine.' })
    const agents = kind === 'agent' && fromThreadId && !btw && 'text' in route && route.kind !== 'btw' && route.kind !== 'fork' ? { from: fromThreadId, to: threadId, text: route.text } : null
    if (agents && input.senderSessionId && !back) {
      const held = await bot.features.wayBack.before(bot, { ...agents, sessionId: input.senderSessionId, target: bot.store.getState().roots[threadId] })
      if (held) return held
    }
    const gone = <T extends object>(result: T, here?: { prompt: string; sessionId: string; wake: number | null }) => {
      const passed = agents && bot.features.wayBack.passed(bot, { ...agents, ...here, asker: input.senderSessionId ?? input.sourceSessionId, quiet: input.fyi === true, waits: input.wait !== undefined && Reflect.get(result, 'sessionId') !== null })
      if (passed?.answers && here) void handOver(bot, { threadId: agents!.to, after: 0 }).then((handed) => { if (handed instanceof Error) logger.warn(`an answer waits in thread ${agents!.to}`, handed) })
      const own = Reflect.get(result, 'note'), note = [typeof own === 'string' ? own : passed && passed.asks && 'Its answer comes here as a message by itself: go on, or end your turn.', agents && !back && agents.text.length > LONG_MESSAGE && `${agents.text.length.toLocaleString('en')} characters, and all of them stay in its context: next time about 500, the rest in a file.`].filter(Boolean).join(' ')
      return input.senderSessionId && note ? { ...result, note } : result
    }
    const thread = await fetchConversation(bot, threadId)
    if (thread instanceof Error) {
      const sent = localOnly ? null : (await sendByHub(bot, input, back)) ?? (await sendOverHub(bot, input, { anywhere: true }))
      return !sent ? thread : sent instanceof Error ? sent : gone(sent)
    }
    const no = input.senderSessionId ? await mayWrite(bot, { sessionId: input.senderSessionId, to: thread.id, itself: back }) : null
    if (no) return no
    const sessionId = bot.store.getState().roots[thread.id]
    if (!sessionId) {
      const channelId = projectChannelOf(thread)
      const project = channelId ? await projectOf(bot, channelId) : null
      if (project instanceof Error) return project
      if (project || localOnly) return new ConfigError({ reason: 'No local session for this thread' })
      const sent = (await sendOverHub(bot, input)) ?? (await remoteSend(bot, input))
      return sent instanceof Error ? sent : gone(sent)
    }
    if (agents && (await bot.features.wayBack.known(bot, { ...agents, text: input.prompt, sessionId, fromSession: input.senderSessionId ?? input.sourceSessionId }))) return gone({ threadId, sessionId })
    addMembers(thread, userIds)
    if (thread.isThread() && userIds.length > 0) {
      const followed = await addFollowers(bot, { sessionId, userIds })
      if (followed instanceof Error) logger.warn(`followers of ${sessionId}`, followed)
    }
    if (input.fyi && 'text' in route) {
      if (input.files?.length) return new ConfigError({ reason: '--fyi takes words only. Say in the text where the files are' })
      const target = btw ?? sessionId
      if (source) await linkRemote(bot, { sessionId: target, remote: source })
      else if (input.senderSessionId) await linkSessions(bot, { a: target, b: input.senderSessionId, source: 'send' })
      const echo = shownIn ? undefined : `${formatEcho({ username: author.username, text: route.text })}\n-# ${NEWS}`
      const laid = await layDown(bot, { sessionId: target, text: route.text, from: fromThread, sender: input.senderSessionId, echo })
      return laid instanceof Error ? laid : gone({ threadId, sessionId: target })
    }
    // The coordinator keeps its model; /model in its channel changes it. A fork or btw of it is not the coordinator.
    const fork = route.kind === 'btw' || route.kind === 'fork'
    const applies = thread.isThread() || fork || Boolean(btw)
    if ((flags.model || flags.variant) && !applies) logger.log(`ignoring --model/--variant of a prompt to coordinator ${thread.id}`)
    const agent = route.kind === 'steer' || route.kind === 'btw' || route.kind === 'fork' ? route.agent : undefined
    const target = btw ?? sessionId
    const model = applies ? await levelled((variant) => followUpModel(bot, { sessionId: target, model: flags.model, variant, agent })) : null
    if (model instanceof Error) return model
    // A fork or btw switches itself (sessions.ts): the source keeps its model.
    if (model && !fork) {
      const switched = await switchModel(bot, { sessionId: target, model })
      if (switched instanceof Error) return switched
    }
    const view = bot.store.getState().threads[thread.id]
    if (kind === 'agent' && !input.interrupt && route.kind === 'steer' && view && isBusy(view)) {
      logger.log(`relay to busy thread ${thread.id} queued instead of interrupting`)
      route.kind = 'queue'
    }
    const echo = shownIn ? undefined : formatEcho({ username: author.username, text: routeText(route) })
    if (source) await linkRemote(bot, { sessionId: target, remote: source })
    const wake = agents && bot.features.wayBack.isQuestion(agents) ? await plannedWake(bot, target) : null
    const result = await dispatch(bot, { conversation: thread, route, author, messageId, files: input.files, echo, sender, parentSessionId: input.parentSessionId, model, btw, sleepsOn: wake !== null })
    if (result instanceof Error) return result
    return gone(result ?? { threadId, sessionId: target }, { prompt: promptIdForMessage(messageId), sessionId: target, wake })
  }

  const row = !input.channelId
    ? await projectAt(bot, input.project!)
    : await bot.db.query.channel_directories
        .findFirst({ where: { channel_id: input.channelId } })
        .catch((cause) => new DbError({ operation: 'resolve send project', cause }))
  if (row instanceof Error) return row
  if (!row) return input.channelId && !localOnly ? (await sendOverHub(bot, input)) ?? remoteSend(bot, input) : new ConfigError({ reason: 'No local project channel for this target' })
  const project = input.channelId ? await liveProject(bot, row) : row
  if (project instanceof Error) return project

  if (input.notifyOnly) {
    const channel = await textChannel(bot, project.channel_id)
    if (channel instanceof Error) return channel
    const thread = await channel.threads
      .create({ name: (input.name ?? input.prompt).replace(/\s+/g, ' ').slice(0, 100), autoArchiveDuration: 1440 })
      .catch((cause) => new DiscordError({ operation: 'create notification thread', cause }))
    if (thread instanceof Error) return thread
    onThreadCreated?.(thread.id)
    const shown = await thread
      .send({
        content: input.prompt,
        files: input.files?.map((file) => ({ attachment: promptFilePath(file), name: file.name })),
        allowedMentions: { parse: [] },
        flags: NOTIFY_MESSAGE_FLAGS,
      })
      .catch((cause) => new DiscordError({ operation: 'post notification', cause }))
    if (shown instanceof Error) return shown
    addMembers(thread, userIds)
    return { threadId: thread.id, sessionId: null }
  }

  const directory = await resolveWorkingDirectory({ projectDirectory: project.directory, candidate: input.cwd ?? project.directory })
  if (directory instanceof Error) return directory
  const permissions: Array<{ action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }> = []
  for (const rule of input.permissions ?? []) {
    const parts = rule.split(':')
    const action = parts.shift()
    const effect = parts.pop()
    if (!action || (effect !== 'allow' && effect !== 'deny' && effect !== 'ask')) return new ConfigError({ reason: 'Use --permission tool[:pattern]:allow|deny|ask' })
    permissions.push({ action, resource: parts.join(':') || '*', effect })
  }
  const first = route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill'
    ? route
    : { kind: 'steer' as const, text: route.text, agent: input.agent }
  // --cwd reuses that checkout; a scheduled run gets a fresh worktree name per run.
  const worktree = input.cwd
    ? false
    : task && input.worktree
      ? `${input.worktree.slice(0, 40)}-${crypto.randomBytes(4).toString('hex')}`
      : input.worktree
  const level = flags.model && flags.variant ? await levelled(async (variant) => variant && flags.model ? withVariant(bot, { directory, model: flags.model, agent: null, variant }) : null) : undefined
  if (level instanceof Error) return level
  const checked = level === undefined ? flags.variant : level?.variant ?? null
  const started = await startSession(bot, {
    channelId: project.channel_id,
    directory,
    route: first,
    author,
    members: userIds.slice(1),
    messageId,
    startMessageId: null,
    onThreadCreated,
    threadName: input.name,
    files: input.files,
    permissions,
    parentSessionId: input.parentSessionId,
    sender,
    task,
    worktree,
    baseBranch: input.baseBranch,
    ...(flags.model && { model: { ...flags.model, variant: null } }),
    ...(checked && { variant: checked }),
  })
  if (source && !(started instanceof Error) && started.sessionId) await linkRemote(bot, { sessionId: started.sessionId, remote: source })
  return started
}

// `kimaki upload-to-discord`: posts local files into the session's thread (or the voice channel chat),
// after the output already queued there. Answers once Discord has them.
export async function upload(bot: Bot, { id, files }: { id: string; files: Array<{ path: string; name: string }> }, signal?: AbortSignal) {
  const { sessionThreads, roots } = bot.store.getState()
  const sessionThread = sessionThreads[id] ?? (roots[id] ? id : undefined)
  // Voice calls have no session: they upload into the text chat of the voice channel.
  const voice = sessionThread ? null : await projectOf(bot, id)
  if (voice instanceof Error) return voice
  const threadId = sessionThread ?? (voice?.channel_type === 'voice' ? id : undefined)
  if (!threadId) return new ConfigError({ reason: 'No local session thread or Kimaki voice channel for this upload' })
  if (files.length === 0) return new ConfigError({ reason: 'Upload needs at least one file' })
  const sized: UploadFile[] = []
  for (const file of files) {
    const stat = await fs.promises.stat(file.path).catch(() => null)
    if (!stat?.isFile()) return new ConfigError({ reason: `File not found: ${file.path}` })
    sized.push({ ...file, size: stat.size })
  }
  const urls = await new Promise<Error | string[]>((settle) => bot.effects.run(threadId, [{ type: 'attachments', files: sized, settle, ...(signal && { signal }) }]))
  if (urls instanceof Error) return urls
  // Discord keeps attachments in upload order. The URLs let a coordinator repost the files.
  return { uploaded: files.map((file, index) => ({ name: file.name, url: urls[index] ?? null })) }
}
