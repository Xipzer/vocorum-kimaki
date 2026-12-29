// Pure fold of OpenCode V2 events into one Discord thread view (spec 27.3).
// reduce() never touches Discord, OpenCode, SQLite or the clock: timestamps
// come from event envelopes. It returns the next view plus the Discord
// effects to run. The event loop is the only caller in production; tests
// replay recorded fixtures through it.
//
// Inside, every handler edits an immer draft and calls emit(); the caller
// still gets a new immutable view. Never emit a draft object: emit plain
// strings or objects built from the event.
//
// A thread shows its root session plus the subagent sessions it spawned:
//
//   root   text, tool lines, banner, footer, retries, errors
//   child  foreground: tool lines labelled "┣ general ⋅ glob ..."
//          background: no tool lines, one "general finished: ..." line
//          never text, banner or footer
//
// busy = root execution running OR any child running (29.2 #3). Typing
// follows busy or a running btw; the footer closes the root answer and counts background work.
//
// A thread also shows its btw sessions (`. btw`): forks of the root that answer
// in the same thread while the root keeps running. Compact on purpose:
//
//   btw    answer text only, each part a Discord reply to the prompt's message,
//          an error line when it fails; no banner, tool lines or footer
//   its subagents and itself: questions and permissions, labelled "btw"

import type { MirroredPrompt } from './queue.ts'
import { jobOurs, keepJob, laidHere, oursNow, runBegins, runBrought, runTakes, shellBegins, shellTyped, typedHere, type Origin } from './run-origin.ts'
import { ButtonStyle } from 'discord.js'
import { castDraft, current, isDraft, produce, type Draft } from 'immer'
import { z } from 'zod'
import type {
  FormInfo,
  JsonValue,
  PermissionRequest,
  SessionInboxInfo,
  SessionMessageInfo,
  V2Event,
} from '@opencode/client'

import type { Verbosity } from './db.ts'
import { shellTime, takesMs, type ShellTime } from './shell-time.ts'
import { thinkingDelta, thinkingEnded, thinkingStarted, type Thinking, type ThinkingEffect } from './thinking-status.ts'
import { failureMessage, isBillingError, newFailure, newWaiting, readResumeMark, resumeKey, settledMessage, waitingMessage, type Failure, type Waiting } from './run-resume.ts'
import {
  asSubtext,
  button,
  contextPercent,
  executeShellRunning,
  formatExecuteError,
  buttonRow,
  formatAgentSwitched,
  formatBanner,
  formatCacheMiss,
  formatCompacted,
  formatError,
  formatModelSwitched,
  formatRetry,
  formatShellEnded,
  formatShellFinished,
  formatShellStarted,
  formatSubagentFinished,
  formatToolFailed,
  formatToolLine,
  isToolVisible,
  textOnly,
  type ModelRef,
  type ToolInput,
  type UiMessage,
} from './format-parts.ts'
import { IDLE_REPLY, splitReplies } from './plugin/coordinator.ts'
import { closePermission, hydratePermissions, showPermission, STATUS, type PendingPermission } from './permissions.ts'
import { closeForm, formatAnswer, hydrateForms, showForm, withAnswer, type PendingForm } from './questions.ts'
import { cancelQueued, deliverQueued, FYI, replacingQueued, enqueueInput, hydrateQueue, promoteQueued, promptFields, queuedItems, replayPeerMedia, type PendingInput } from './queue.ts'

export type RunEnd = { how: 'finished' | 'stopped' | 'failed' | 'waiting'; at: number }

export type RunsOn = { model: ModelRef; tokens?: number | null; percent?: number; at: number }

export type Turn = {
  startedAt: number
  model: ModelRef | null
  agent: string | null
  // Tokens of the last finished step: the context size the model saw.
  tokens: number
  // `kimaki sleep` ran in this turn: the session wakes later, so the footer is silent.
  slept: boolean
  // Discord message every answer text without a <reply-to> tag replies to (a coordinator prompt, queue.ts).
  replyTo: string | null
  answers?: string
  // The current answer posted model text. A coordinator answer without it gets no footer.
  texted: boolean
  promisedButtons?: boolean
  showedButtons?: boolean
}

const BUTTONS_HERE = /\bbuttons? (?:below|above)(?=\s*(?:[.!:;,)]|$|to\b))/i
const STARTS_WITH_BUTTONS = /^\W*(?:the )?buttons? (?:below|above)/i
const CHOOSE = /\b(?:pick|choose|click|press|tap|use|select)\b/i
function promisesButtons(text: string): boolean {
  return text.split(/(?<=[.!?:])\s+|\n+/).some((sentence) => BUTTONS_HERE.test(sentence) && (STARTS_WITH_BUTTONS.test(sentence) || CHOOSE.test(sentence)))
}

// `kimaki buttons` and `kimaki sleep` tell the model if its answer reached Discord:
// text it believes it wrote before the call is sometimes only reasoning (#256).
export function turnTexted(view: ThreadView | undefined): boolean {
  return view?.turn?.texted === true
}

export type Child = {
  agent: string
  description: string
  background: boolean
  running: boolean
}

// Buttons and upload requests from `kimaki buttons` / `kimaki upload-request` (agent-ui.ts).
export type AgentButton = { label: string; color: 'white' | 'blue' | 'green' | 'red' }
export type AgentPrompt = { id: string; sessionId: string; buttons?: AgentButton[]; prompt?: string; maxFiles?: number;  was?: string[] }

// A tool call between session.tool.input.started and its success or failure.
export type ToolCall = {
  sessionId: string
  // session.tool.called has no name: it comes from input.started.
  name: string
  // 'called' after session.tool.called, when its tool line was posted.
  phase: 'input' | 'called'
  // A subagent call whose child session is not linked yet.
  subagent: { agent: string; description: string; background: boolean } | null
  // Code Mode `execute`: an inner shell call is running.
  innerShell: boolean
  shell: { id: string | null; description: string; time?: ShellTime } | null
}

// A btw session of the thread (sessions.ts askBtw).
export type Btw = {
  pending: Readonly<Record<string, { messageId: string | null; echo: string | null; mirror?: MirroredPrompt; away?: true }>>
  // Discord message the current answer replies to: the prompt it runs now.
  replyTo: string | null
  running: boolean
  ours?: boolean
  // Its subagent sessions (any depth): only their questions and permissions show.
  children: readonly string[]
}

export type ThreadView = {
  sessionId: string
  home: string | null
  origin?: Origin
  seenAt: number
  // Project channel of the thread: its verbosity applies.
  channelId: string
  // The view is a coordinator channel itself, not a thread.
  coordinator: boolean
  // Current working directory of the root session (session.moved changes it).
  directory: string
  // True only for sessions this bot created: the first step shows a banner.
  bannerPending: boolean
  // Root execution in progress.
  turn: Turn | null
  // Running tool calls of root and children by "assistantMessageID:toolID".
  tools: Readonly<Record<string, ToolCall>>
  agentUi: readonly AgentPrompt[]
  heldUi?: readonly string[]
  children: Readonly<Record<string, Child>>
  // Background shells: shell ID -> description, until their finish notice. null: no tool call
  // tells it, e.g. a shell an `execute` script started (Code Mode calls get no tool events).
  shells: Readonly<Record<string, string | null>>
  shellTimes?: Readonly<Record<string, ShellTime>>
  // Blank line between text and tool blocks. null: the current answer posted nothing yet (no footer).
  lastKind: 'text' | 'tool' | null
  lastRetryAt: number | null
  // Prompt tokens the provider holds in cache after the last root step, and when that step ended.
  cached: { tokens: number; at: number } | null
  // The root context was compacted: the next root step (or the execution end) posts the new size.
  compacted: boolean
  // Root inbox: user items not delivered yet, in order (queuedItems() for the queue).
  inbox: readonly PendingInput[]
  // Kimaki runs an OpenCode command (kimaki.command): the next root user item
  // without Discord metadata is its expanded prompt, shown as the typed command.
  // `echo` is set when no Discord message shows the command (CLI, routines).
  commandPending: { text: string; username: string; messageId: string | null; echo: string | null; added?: true } | null
  thinking: Thinking | null
  failure: Failure | null
  ended: RunEnd | null
  waiting: Waiting | null
  recentModels: readonly string[]
  runsOn?: RunsOn
  // Questions and permission requests waiting for the user (root and children).
  forms: Readonly<Record<string, PendingForm>>
  permissions: Readonly<Record<string, PendingPermission>>
  // btw sessions answering in this thread, by session ID.
  btws: Readonly<Record<string, Btw>>
}

export type UploadFile = { path: string; name: string; size: number }

export type Effect =
  | { type: 'send'; text: string; notify?: boolean; echo?: boolean; mirror?: MirroredPrompt; from?: string; btw?: string }
  | { type: 'markdown'; text: string; blankLineBefore: boolean; replyTo: string | null; answers?: string; btw?: string }
  | { type: 'typing'; on: boolean }
  | ThinkingEffect
  | { type: 'attachments'; files: readonly UploadFile[]; settle: (result: Error | string[]) => void; signal?: AbortSignal }
  // The executor adds the git branch of `directory` and the defaults of `channelId` when it posts.
  | { type: 'footer'; channelId: string; directory: string; durationMs: number; contextTokens: number; contextLimit: number | null; model: ModelRef; agent: string | null; notify: boolean; backgroundShells: number; backgroundTasks: number }
  | { type: 'show'; key: string; messages: readonly UiMessage[]; replyTo: string | null; notify: boolean; quiet?: boolean; ifLost?: string; echo?: boolean; hubContent?: string; from?: string }
  | { type: 'edit'; key: string; messages: readonly UiMessage[]; reply?: string; replyTo?: string | null; fallback?: string; from?: string; hubContent?: string; hubFallback?: string; remove?: boolean; once?: string; ends?: boolean }
  | { type: 'queue-now'; keys: readonly string[] }
  // Marks the root execution that went idle at `idle` as read in OpenCode, once
  // the lines before it are posted. Bots cannot see Discord read state.
  | { type: 'viewed'; sessionId: string; idle: number }
  | { type: 'stop-run'; sessionId: string; at: number }
  | { type: 'rename'; name: string }

export type Emit = (effect: Effect, ours?: boolean) => void

// What one session of the thread runs and waits on now, read after a (re)connect.
export type SessionSnapshot = {
  sessionId: string
  // Only for the root session.
  inbox: readonly SessionInboxInfo[] | null
  forms: readonly FormInfo[]
  permissions: readonly PermissionRequest[]
  ours?: boolean | null
}

// Internal events produced by the event loop, folded through the same path.
export type KimakiEvent =
  | { type: 'kimaki.agent-ui'; prompt: AgentPrompt }
  | { type: 'kimaki.agent-ui-dismiss'; id: string; result?: string; away?: true; asked?: string }
  // `kimaki sleep` planned a wake of the root session (sleeps.ts).
  | { type: 'kimaki.sleep' }
  // Kimaki is about to run an OpenCode command (prompt.ts). Prompts without
  // Discord metadata are echoed as sent from elsewhere; this one must not be.
  // TODO: pass metadata.discord to session.command once its payload accepts metadata, then drop this event.
  | { type: 'kimaki.command'; text: string; username: string; messageId: string | null; echo: string | null; added?: true }
  | { type: 'kimaki.queue.replacing'; inboxIDs: readonly string[]; status: string }
  | { type: 'kimaki.shell'; command: string; failed?: true }
  // session.command failed, so no prompt follows.
  | { type: 'kimaki.command-failed' }
  // A session found by walking parentID after a bot restart. `parentId`: its parent, the root, a btw or a child.
  | { type: 'kimaki.child'; sessionId: string; agent: string; parentId: string }
  // A btw session answers in this thread from now on (bound before its first prompt).
  | { type: 'kimaki.btw'; sessionId: string }
  // History of a resumed or forked session, oldest first, then a closing note.
  | { type: 'kimaki.replay'; messages: readonly SessionMessageInfo[]; note: string; mirrorFromThread?: string }
  | { type: 'kimaki.snapshot'; at: number; directory: string | null; activeSessionIds: readonly string[]; activeShellIds: readonly string[]; ours?: boolean | null; shellTimes?: Readonly<Record<string, ShellTime>>; jobs?: Readonly<Record<string, boolean>>; sessions: readonly SessionSnapshot[]; model?: ModelRef | null; importedPeer?: string }
  | { type: 'kimaki.origin'; sessionId: string; ours: boolean | null }
  // OpenCode's `experimental.job.updated` (see jobEvent).
  | { type: 'kimaki.job'; job: z.infer<typeof JobUpdated>['data']['info'] }

export type ThreadEvent = V2Event | KimakiEvent

// OpenCode publishes it when a job starts in or moves to the background, and when any job ends.
// TODO: use the SDK event once @opencode/client is bumped past 2.0.29, which does not declare it (2.4 does).
const JobUpdated = z.object({
  data: z.object({
    info: z.object({ kind: z.string(), id: z.string(), sessionID: z.string(), status: z.string(), shellID: z.string().optional() }),
  }),
})
export function jobEvent(event: V2Event): Extract<KimakiEvent, { type: 'kimaki.job' }> | null {
  const type: string = event.type
  if (type !== 'experimental.job.updated') return null
  const parsed = JobUpdated.safeParse(event)
  return parsed.success ? { type: 'kimaki.job', job: parsed.data.data.info } : null
}

export function isKimakiEvent(event: ThreadEvent): event is KimakiEvent {
  return event.type.startsWith('kimaki.')
}

export type Prefs = {
  verbosity: Verbosity
  // "providerID/modelID" -> display name and context window size in tokens.
  models: Readonly<Record<string, { name: string; context: number }>>
  preferredModels?: readonly string[]
  retryNowAfterMs?: number
  billingStopAfterMs?: number
}

const RETRY_NOTICE_INTERVAL_MS = 10_000
const CACHE_MISS_SLACK = 1_024
const CACHE_MISS_MIN_WRITE_SHARE = 0.5
const REPLAY_LIMIT = 30

export function emptyView({
  sessionId,
  channelId,
  directory,
  isNew,
  coordinator,
  home = null,
  btws = [],
  origin,
  asked = [],
}: {
  sessionId: string
  channelId: string
  directory: string
  isNew: boolean
  coordinator: boolean
  home?: string | null
  // btw sessions bound to this thread earlier (store `btws`).
  btws?: readonly string[]
  origin?: Origin
  asked?: readonly AgentPrompt[]
}): ThreadView {
  return {
    sessionId,
    home,
    ...(origin && { origin }),
    seenAt: 0,
    channelId,
    coordinator,
    directory,
    bannerPending: isNew,
    turn: null,
    tools: {},
    agentUi: asked,
    children: {},
    shells: {},
    lastKind: null,
    lastRetryAt: null,
    cached: null,
    compacted: false,
    inbox: [],
    commandPending: null,
    thinking: null,
    failure: null,
    ended: null,
    waiting: null,
    recentModels: [],
    forms: {},
    permissions: {},
    btws: Object.fromEntries(btws.map((id) => [id, newBtw()])),
  }
}

function newTurn(startedAt: number): Turn {
  return { startedAt, model: null, agent: null, tokens: 0, slept: false, replyTo: null, texted: false }
}

export function runningWork(view: ThreadView | undefined): string | null {
  if (!view || !isBusy(view)) return null
  const calls = Object.values(view.tools).map((call) => {
    if (call.subagent) return `subagent ${call.subagent.agent}: ${call.subagent.description}`
    if (call.shell) return `shell: ${call.shell.description}`
    return call.innerShell ? `${call.name} (running a shell command)` : call.name
  })
  const children = Object.values(view.children).filter((child) => child.running && !calls.some((call) => call.includes(child.description))).map((child) => `subagent ${child.agent}: ${child.description}`)
  const all = [...calls, ...children].map((line) => line.replace(/\s+/g, ' ').trim().slice(0, 160))
  return all.length > 0 ? all.slice(0, 4).join('; ') : 'writing its answer, no tool running'
}

const btwOurs = (view: Pick<ThreadView, 'origin'>, btw: Btw | undefined): boolean => !view.origin || btw?.ours === true
const inOwnRun = (view: ThreadView): boolean => !view.origin || (view.turn !== null && oursNow(view))

function newBtw(): Btw {
  return { pending: {}, replyTo: null, running: false, children: [] }
}

// The root session's own run or a subagent of it. A btw does not count: the root's queue and footer ignore it.
export function isBusy(view: ThreadView): boolean {
  return view.turn !== null || Object.values(view.children).some((child) => child.running)
}

function isActive(view: ThreadView): boolean {
  return isBusy(view) || Object.values(view.btws).some((btw) => btw.running)
}

function waitsForUser(view: ThreadView): boolean {
  return Object.keys(view.forms).length > 0 || Object.keys(view.permissions).length > 0
}

function showsActive(view: ThreadView, own: boolean): boolean {
  if (!own) return isActive(view)
  return (isBusy(view) && oursNow(view)) || Object.values(view.btws).some((btw) => btw.running && btwOurs(view, btw))
}

export function originUnknown(view: ThreadView): string[] {
  if (!view.origin) return []
  return [...(isBusy(view) && view.origin.ours === null ? [view.sessionId] : []), ...Object.entries(view.btws).flatMap(([id, btw]) => (btw.running && btw.ours === undefined ? [id] : []))]
}

// Typing stops while the agent waits for the user (spec 6.6).
function isTyping(view: ThreadView, own = false): boolean {
  return showsActive(view, own) && !waitsForUser(view)
}

export function answersHere(view: Pick<ThreadView, 'btws' | 'sessionId'>, sessionId: string | null | undefined): sessionId is string {
  return !!sessionId && (sessionId === view.sessionId || Object.hasOwn(view.btws, sessionId))
}

// The btw a session belongs to: the btw itself or one of its subagents.
export function btwOf(view: Pick<ThreadView, 'btws'>, sessionId: string): string | null {
  if (view.btws[sessionId]) return sessionId
  return Object.entries(view.btws).find(([, btw]) => btw.children.includes(sessionId))?.[0] ?? null
}

// A session and its subagents: what a steer of it may cancel (prompt.ts cancelPendingUi).
export function sessionTree(view: ThreadView, sessionId: string): ReadonlySet<string> {
  const btw = view.btws[sessionId]
  if (btw) return new Set([sessionId, ...btw.children])
  return new Set([view.sessionId, ...Object.keys(view.children)])
}

// Typing of one conversation across all views: a coordinator (a view whose channel
// is its own conversation) also types while a thread of its channel does, so
// background workers show there. Other conversations: isTyping of their view.
export function conversationTyping({ threads, threadId, own = false }: { threads: Readonly<Record<string, ThreadView>>; threadId: string; own?: boolean }): boolean {
  const view = threads[threadId]
  if (!view || waitsForUser(view)) return false
  if (showsActive(view, own)) return true
  if (!view.coordinator) return false
  return workersTyping({ threads, channelId: threadId, own })
}

// A thread of the channel runs and does not wait for the user.
export function workersTyping({ threads, channelId, own = false }: { threads: Readonly<Record<string, ThreadView>>; channelId: string; own?: boolean }): boolean {
  return Object.entries(threads).some(([id, thread]) => id !== channelId && thread.channelId === channelId && isTyping(thread, own))
}

export function eventSessionId(event: V2Event): string | null {
  if (event.type === 'form.created') return event.data.form.sessionID
  // Global events (project.updated, shell.created, ...) have no sessionID.
  const data: { readonly [key: string]: JsonValue | undefined } = event.data
  return typeof data['sessionID'] === 'string' ? data['sessionID'] : null
}

export function reduce({ view, event, prefs }: { view: ThreadView; event: ThreadEvent; prefs: Prefs }): {
  view: ThreadView
  effects: Effect[]
  away: ReadonlySet<Effect>
} {
  if (event.type === 'session.text.delta' || event.type === 'session.step.streamed') return { view, effects: [], away: new Set() }
  const effects: Effect[] = []
  const away = new Set<Effect>()
  const next = produce(view, (draft) => {
    const emit: Emit = (effect, ours = oursNow(draft)) => {
      effects.push(effect)
      if (!ours) away.add(effect)
    }
    if (isKimakiEvent(event)) applyKimaki({ draft, event, prefs, emit })
    else {
      if ('created' in event && typeof event.created === 'number' && event.created > draft.seenAt) draft.seenAt = event.created
      applyOpencode({ draft, event, prefs, emit })
    }
  })
  const typing = isTyping(next)
  // Typing goes first: on before the banner, off before the footer or a prompt.
  if (isTyping(view) !== typing) {
    const effect: Effect = { type: 'typing', on: typing }
    effects.unshift(effect)
    if (typing && !isTyping(next, true)) away.add(effect)
  }
  return { view: next, effects, away }
}

type Context = { draft: Draft<ThreadView>; prefs: Prefs; emit: Emit }

// `kimaki buttons` waits for the shell call it runs in (KIMAKI_TOOL_CALL) to get its
// line. A Code Mode inner call has its own ID that no event carries: the `execute` line
// in the same assistant message, with a shell running inside, stands for it.
// TODO: match the execute call ID once OpenCode's execute.before carries the parent call
// (core/src/codemode/tool.ts only provides it as the `Parent` service).
export function shellCallShown(view: ThreadView, toolCall: string): boolean {
  const tool = view.tools[toolCall]
  if (tool) return tool.phase === 'called' && (tool.name === 'shell' || tool.innerShell)
  const separator = toolCall.indexOf(':')
  if (separator < 0) return false
  const message = toolCall.slice(0, separator + 1)
  return Object.entries(view.tools).some(([key, call]) => key.startsWith(message) && call.phase === 'called' && call.innerShell)
}

function toolKey(data: { assistantMessageID: string; id: string }): string {
  return `${data.assistantMessageID}:${data.id}`
}

function stringInput(input: ToolInput, key: string): string {
  const value = input[key]
  return typeof value === 'string' ? value : ''
}

// Posts a tool-kind line, with a blank line when the previous block was text.
function toolLine({ draft, emit }: Context, text: string) {
  emit({ type: 'send', text: draft.lastKind === 'text' ? `\n${text}` : text })
  draft.lastKind = 'tool'
}

function showCompacted(context: Context, size: { tokens: number | null; percent: number | null }) {
  context.draft.compacted = false
  toolLine(context, formatCompacted(size))
}

// A compaction in an execution with no model step (`/compact`, the idle coordinator compaction) stays silent:
// the user did not ask for anything, so the line is only noise. Auto compaction in a turn shows.
function endCompaction(context: Context) {
  if (context.draft.compacted && context.draft.turn?.model) showCompacted(context, { tokens: null, percent: null })
  context.draft.compacted = false
}

function nowOn({ draft, prefs }: Context, { model, tokens, at }: { model: ModelRef; tokens?: number | null; at: number }) {
  const percent = tokens ? contextPercent({ tokens, limit: modelContextLimit({ model, prefs }) }) : null
  draft.runsOn = { model, at, ...(tokens !== undefined && { tokens }), ...(percent !== null && { percent }) }
}

function modelContextLimit({ model, prefs }: { model: ModelRef | null; prefs: Prefs }): number | null {
  if (!model) return null
  const limit = prefs.models[`${model.providerID}/${model.id}`]?.context
  return limit && limit > 0 ? limit : null
}

// The footer closing the answer of `turn` at `at`.
function emitFooter({ draft, prefs, emit, turn, at, notify }: Context & { turn: Draft<Turn>; at: number; notify: boolean }) {
  // No model step ran (a compaction-only execution): nothing to summarize.
  if (!turn.model) return
  // The answer posted no text or tool line (e.g. an IDLE_REPLY, only hidden tools).
  if (draft.lastKind === null) return
  // A coordinator answer with only tool lines (it started a worker, then answered IDLE): its thread shows the work.
  if (draft.coordinator && !turn.texted) return
  emit({
    type: 'footer',
    channelId: draft.channelId,
    directory: draft.directory,
    durationMs: at - turn.startedAt,
    contextTokens: turn.tokens,
    contextLimit: modelContextLimit({ model: turn.model, prefs }),
    model: { ...turn.model },
    agent: turn.agent,
    notify,
    backgroundShells: Object.keys(draft.shells).length,
    backgroundTasks: Object.values(draft.children).filter((child) => child.running && child.background).length,
  })
}

function applyOpencode({ draft, event, prefs, emit: root }: Context & { event: V2Event }) {
  let emit = root
  // A subagent session is created, then the parent's tool.progress (with
  // metadata.sessionID) links it to the exact call, before any child tool
  // event (29.2 #4). Creation only registers the child; progress sets label and mode.
  if (event.type === 'session.created') {
    const { sessionID, parentID } = event.data
    if (!parentID || draft.children[sessionID]) return
    const btw = btwOf(draft, parentID)
    if (btw) return addBtwChild(draft, { btw, sessionId: sessionID })
    if (parentID !== draft.sessionId && !draft.children[parentID]) return
    draft.children[sessionID] = { agent: event.data.agent ?? 'subagent', description: '', background: false, running: false }
    // A subagent command prompts its child, never the root.
    if (parentID === draft.sessionId) draft.commandPending = null
    return
  }
  if (event.type === 'session.inbox.enqueued' && event.data.item.type === 'user') {
    const pending = draft.agentUi.filter((prompt) => prompt.sessionId === event.data.sessionID)
    const sender = event.data.item.payload.metadata?.['sender']
    const kind = sender && typeof sender === 'object' && !Array.isArray(sender) && typeof sender['kind'] === 'string' ? sender['kind'] : null
    const clicked = event.data.item.payload.text.match(/^User clicked: (.+)$/)?.[1]
    const which = sender && typeof sender === 'object' && !Array.isArray(sender) && typeof sender['buttons'] === 'string' ? sender['buttons'] : null
    const match = !clicked ? undefined : which ?? pending.find((prompt) => prompt.buttons?.some((item) => item.label === clicked))?.id
    const answered = match ? sameQuestion(pending, match) : []
    const ours = typedHere(event.data.item.payload.metadata, draft)
    if (answered.length > 0) dismissAgentPrompts({ draft, emit, ours, ids: answered, result: `clicked "${clicked}"` })
    if (!kind) dismissAgentPrompts({ draft, emit, ours, ids: pending.filter((prompt) => !answered.includes(prompt.id)).map((prompt) => prompt.id) })
  }
  const sessionId = eventSessionId(event)
  if (!sessionId) return
  const btw = btwOf(draft, sessionId)
  const child = draft.children[sessionId]
  if (!btw && sessionId !== draft.sessionId && !child) return
  // Questions and permissions of subagents and btws show in this thread too.
  const label = btw ? 'btw' : (child?.agent ?? null)
  if (btw) emit = (effect, ours = btwOurs(draft, draft.btws[btw])) => root(effect, ours)
  switch (event.type) {
    case 'form.created':
      return showForm({ draft, emit, form: event.data.form, label })
    case 'form.replied':
      return closeForm({ draft, emit: (effect) => emit(effect, !draft.origin), formID: event.data.id, render: (field, text) => withAnswer({ header: text, answer: formatAnswer({ field, value: event.data.answer[field.key] }) }) })
    case 'form.cancelled':
      return closeForm({ draft, emit, formID: event.data.id, render: (_field, text) => `${text}\n✗ _cancelled_` })
    case 'permission.asked':
      return showPermission({ draft, emit, request: event.data, label })
    case 'permission.replied':
      return closePermission({ draft, emit, requestID: event.data.requestID, status: STATUS[event.data.reply] })
  }
  const news = event.type === 'session.inbox.enqueued' && event.data.item.type === 'synthetic' ? event.data.item.payload.metadata ?? {} : {}
  if (news['source'] === FYI && typeof news['echo'] === 'string' && (btw ? btw === sessionId : !child)) {
    emit({ type: 'send', text: news['echo'], echo: true, ...(typeof news['from'] === 'string' && { from: news['from'] }) }, laidHere(news, draft))
    draft.lastKind = null
    return
  }
  // The subagents of a btw show nothing else.
  if (btw) return btw === sessionId ? applyBtw({ draft, emit, event, btwId: btw }) : undefined
  if (event.type === 'session.inbox.enqueued' && event.data.item.type === 'synthetic') {
    const metadata = event.data.item.payload.metadata ?? {}
    const mark = !child ? readResumeMark(metadata) : null
    if (mark) {
      const ours = laidHere(metadata, draft)
      const on = mark.model ? ` on ${prefs.models[mark.model]?.name ?? mark.model}` : ''
      if (draft.failure?.attempt === mark.attempt) {
        emit({ type: 'edit', key: resumeKey(mark.attempt), messages: [settledMessage(draft.failure, `Resumed${on} by ${mark.by}`)] }, ours)
        draft.failure = null
      }
      if (draft.waiting?.attempt === mark.attempt) {
        emit({ type: 'edit', key: resumeKey(mark.attempt), messages: [settledMessage(draft.waiting, mark.model ? `Switched to ${prefs.models[mark.model]?.name ?? mark.model} by ${mark.by}` : `Retried now by ${mark.by}`)] }, ours)
        draft.waiting = null
      }
      runBrought(draft, ours)
      return
    }
    const job = [metadata['shellID'], metadata['childID']].find((id) => typeof id === 'string')
    const ours = typeof job === 'string' ? jobOurs(draft, job) : oursNow(draft)
    if (!child) runBrought(draft, ours)
    return finishShell({ draft, prefs, emit: (effect) => emit(effect, ours), metadata, label, render: !child?.background })
  }
  if (event.type === 'session.step.started' || event.type === 'session.execution.started') {
    for (const [key, call] of Object.entries(draft.tools)) if (call.sessionId === event.data.sessionID) delete draft.tools[key]
  }
  if (child) return applyChild({ draft, prefs, emit, event, child })
  applyRoot({ draft, prefs, emit, event })
}

function closeThinking({ draft, prefs, emit }: Context) {
  if (!draft.thinking) return
  emit(thinkingEnded(draft.thinking, null, prefs.verbosity === 'tools'))
  draft.thinking = null
}

function closeWaiting({ draft, emit }: Context) {
  if (!draft.waiting) return
  emit({ type: 'edit', key: resumeKey(draft.waiting.attempt), messages: [textOnly(draft.waiting.text)] })
  draft.waiting = null
}

function addBtwChild(draft: Draft<ThreadView>, { btw, sessionId }: { btw: string; sessionId: string }) {
  const entry = draft.btws[btw]
  if (entry && !entry.children.includes(sessionId)) entry.children.push(sessionId)
}

// A btw session's own events: its answer text as replies to the prompt it runs, an error when it fails.
function applyBtw({ draft, emit, event, btwId }: Pick<Context, 'draft' | 'emit'> & { event: V2Event; btwId: string }) {
  const btw = draft.btws[btwId]
  if (!btw) return
  switch (event.type) {
    case 'session.inbox.enqueued': {
      const { item, inboxID } = event.data
      if (item.type !== 'user') return
      const { messageId, echo, mirror } = promptFields({ payload: item.payload, channelId: draft.channelId, home: draft.home })
      btw.pending[inboxID] = castDraft({ messageId, echo, ...(mirror && { mirror }), ...(!typedHere(item.payload.metadata, draft) && { away: true as const }) })
      return
    }
    // Each prompt the btw takes gets its own replies. One without a Discord message (CLI) shows its echo instead.
    case 'session.inbox.delivered': {
      const taken = btw.pending[event.data.inboxID]
      if (!taken) return
      const item = isDraft(taken) ? current(taken) : taken
      delete btw.pending[event.data.inboxID]
      if (draft.origin) btw.ours = !item.away
      btw.replyTo = item.messageId ?? item.mirror?.messageId ?? null
      if (!item.messageId && (item.echo || item.mirror)) emit({ type: 'send', text: item.echo ?? '', echo: true, ...(item.mirror && { mirror: item.mirror, btw: btwId }) })
      return
    }
    case 'session.inbox.cancelled':
      delete btw.pending[event.data.inboxID]
      return
    case 'session.execution.started':
      btw.running = true
      return
    case 'session.text.ended':
      // A fork of a coordinator keeps its habits: <reply-to> tags and IDLE are dropped, every part replies to the prompt.
      for (const part of splitReplies(event.data.text)) {
        if (part.text !== IDLE_REPLY) emit({ type: 'markdown', text: part.text, blankLineBefore: false, replyTo: btw.replyTo, btw: btwId })
      }
      return
    case 'session.execution.succeeded':
    case 'session.execution.interrupted':
      btw.running = false
      return
    case 'session.execution.failed':
      btw.running = false
      emit({ type: 'send', text: formatError(`btw failed: ${event.data.error.message}`), notify: true })
      return
  }
}

function applyRoot(context: Context & { event: V2Event }) {
  const { draft, event, prefs, emit } = context
  if (draft.waiting && 'created' in event && event.created >= draft.waiting.until && event.type !== 'session.inbox.enqueued') closeWaiting(context)
  switch (event.type) {
    case 'session.renamed':
      if (event.data.sessionID === draft.sessionId && !draft.coordinator) emit({ type: 'rename', name: event.data.title }, !draft.origin)
      return
    case 'session.moved':
      draft.directory = event.data.location.directory
      emit({ type: 'send', text: asSubtext(`Working directory changed to ${event.data.location.directory}`) }, inOwnRun(draft))
      return
    case 'session.execution.started':
      if (!draft.turn) runBegins(draft)
      draft.turn ??= newTurn(event.created)
      draft.ended = null
      closeWaiting(context)
      if (draft.failure) {
        emit({ type: 'edit', key: resumeKey(draft.failure.attempt), messages: [settledMessage(draft.failure, 'A newer run started')] })
        draft.failure = null
      }
      return
    // A new session's banner already shows its first model and agent.
    case 'session.model.selected': {
      const { model, previous } = event.data
      const same = previous && previous.providerID === model.providerID && previous.id === model.id && previous.variant === model.variant
      if (draft.bannerPending || same) return
      nowOn(context, { model: { providerID: model.providerID, id: model.id, ...(model.variant && { variant: model.variant }) }, tokens: draft.runsOn?.tokens, at: event.created })
      emit({ type: 'send', text: formatModelSwitched({ name: prefs.models[`${model.providerID}/${model.id}`]?.name ?? `${model.providerID}/${model.id}`, variant: model.variant }) }, inOwnRun(draft))
      return
    }
    case 'session.agent.selected': {
      const { agent, previous } = event.data
      if (draft.bannerPending || agent === previous) return
      emit({ type: 'send', text: formatAgentSwitched({ agent, previous }) }, inOwnRun(draft))
      return
    }
    case 'session.step.started': {
      const { providerID, id, variant } = event.data.model
      draft.turn ??= newTurn(event.created)
      draft.turn.model = { providerID, id, ...(variant && { variant }) }
      const on = draft.runsOn
      if (on && (on.model.providerID !== providerID || on.model.id !== id || on.model.variant !== variant)) nowOn(context, { model: { ...draft.turn.model }, tokens: on.tokens, at: event.created })
      const ref = `${providerID}/${id}`
      if (draft.recentModels[0] !== ref) draft.recentModels = [ref, ...draft.recentModels.filter((m) => m !== ref)].slice(0, 8)
      draft.turn.agent = event.data.agent
      if (draft.bannerPending) emit({ type: 'send', text: formatBanner({ model: event.data.model, agent: event.data.agent, coordinator: draft.coordinator }) })
      draft.bannerPending = false
      return
    }
    case 'session.step.ended': {
      if (!draft.turn) return
      const { tokens } = event.data
      draft.turn.tokens = tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
      const stepModel = draft.runsOn?.model ?? draft.turn.model
      if (stepModel) nowOn(context, { model: { ...stepModel }, tokens: draft.turn.tokens, at: event.created })
      if (draft.compacted) {
        const prompt = tokens.input + tokens.cache.read + tokens.cache.write
        showCompacted(context, { tokens: prompt, percent: contextPercent({ tokens: prompt, limit: modelContextLimit({ model: draft.turn.model, prefs }) }) })
      }
      // The prompt only grows, so the cached prefix should too. A drop means the provider
      // re-read it: changed prefix, other model, or cache expired (TTL). The slack absorbs cache block rounding.
      // Only a step that rewrote most of the prompt is a full loss; a smaller rewrite is a partial miss, not worth a line.
      const previous = draft.cached
      const promptTokens = tokens.input + tokens.cache.read + tokens.cache.write
      const rewroteMost = tokens.cache.write >= promptTokens * CACHE_MISS_MIN_WRITE_SHARE
      if (previous && rewroteMost && tokens.cache.read + CACHE_MISS_SLACK < previous.tokens) {
        toolLine(context, formatCacheMiss({ read: tokens.cache.read, expected: previous.tokens, idleMs: event.created - previous.at }))
      }
      draft.cached = { tokens: tokens.cache.read + tokens.cache.write, at: event.created }
      return
    }
    case 'session.reasoning.started': {
      const started = thinkingStarted(`thinking:${event.data.assistantMessageID}:${event.data.ordinal}`)
      draft.thinking = started.thinking
      emit(started.effect)
      return
    }
    case 'session.reasoning.delta': {
      if (draft.thinking?.key !== `thinking:${event.data.assistantMessageID}:${event.data.ordinal}`) return
      const update = thinkingDelta(draft.thinking, event.data.delta)
      if (update) emit(update)
      return
    }
    case 'session.reasoning.ended': {
      if (draft.thinking?.key !== `thinking:${event.data.assistantMessageID}:${event.data.ordinal}`) return
      emit(thinkingEnded(draft.thinking, event.data.text ?? null, prefs.verbosity === 'tools'))
      draft.thinking = null
      return
    }
    case 'session.text.ended': {
      // A coordinator turn with nothing for the user (a note, a started worker) answers IDLE_REPLY: Discord shows nothing.
      let posted = false
      for (const part of splitReplies(event.data.text).filter((candidate) => candidate.text !== IDLE_REPLY)) {
        posted = true
        // A <reply-to> tag picks the message a part answers; every other part replies to the turn's prompt.
        const replyTo = part.replyTo ?? draft.turn?.replyTo ?? null
        // The reply header already sets the text apart from the tool lines above.
        emit({ type: 'markdown', text: part.text, blankLineBefore: draft.lastKind === 'tool' && !replyTo, replyTo, ...(draft.turn?.answers && { answers: draft.turn.answers }) })
        if (draft.turn) draft.turn.texted = true
        if (draft.turn && promisesButtons(part.text)) draft.turn.promisedButtons = true
        draft.lastKind = 'text'
      }
      if (posted) releaseHeldPrompts(context)
      return
    }
    case 'session.retry.scheduled': {
      if (isBillingError(event.data.error) && event.data.at - event.created >= (prefs.billingStopAfterMs ?? 5 * 60_000)) {
        closeWaiting(context)
        closeThinking(context)
        const failure = newFailure({ error: event.data.error, at: event.created, model: draft.turn?.model ?? null })
        if (draft.failure) emit({ type: 'edit', key: resumeKey(draft.failure.attempt), messages: [settledMessage(draft.failure, 'Stopped again on the same error')] })
        draft.failure = failure
        emit({ type: 'show', key: resumeKey(failure.attempt), messages: [failureMessage({ failure, models: prefs.models, first: [...draft.recentModels, ...(prefs.preferredModels ?? [])] })], replyTo: null, notify: true })
        emit({ type: 'stop-run', sessionId: draft.sessionId, at: event.created })
        return
      }
      if (event.data.at - event.created >= (prefs.retryNowAfterMs ?? 60_000)) {
        closeWaiting(context)
        const waiting = newWaiting({ error: event.data.error, at: event.created, until: event.data.at, attempt: event.data.attempt, model: draft.turn?.model ?? null })
        draft.waiting = waiting
        draft.lastRetryAt = event.created
        emit({ type: 'show', key: resumeKey(waiting.attempt), messages: [waitingMessage({ waiting, models: prefs.models, first: [...draft.recentModels, ...(prefs.preferredModels ?? [])] })], replyTo: null, notify: true })
        return
      }
      if (draft.lastRetryAt !== null && event.created - draft.lastRetryAt < RETRY_NOTICE_INTERVAL_MS) return
      draft.lastRetryAt = event.created
      emit({ type: 'send', text: formatRetry({ attempt: event.data.attempt, delayMs: event.data.at - event.created, message: event.data.error.message }) })
      return
    }
    // User `!cmd` (session.shell): shown at every verbosity.
    case 'session.shell.started':
      shellBegins(draft, event.data.shell.id, event.data.shell.command)
      return toolLine({ ...context, emit: (effect) => emit(effect, jobOurs(draft, event.data.shell.id)) }, formatShellStarted(event.data.shell.command))
    case 'session.shell.ended':
      emit({
        type: 'send',
        text: formatShellEnded({
          output: event.data.output.output,
          truncated: event.data.output.truncated,
          status: event.data.shell.status,
          exit: event.data.shell.exit ?? null,
        }),
      }, jobOurs(draft, event.data.shell.id))
      draft.lastKind = 'tool'
      return
    // `/compact` or automatic compaction when the context is full.
    case 'session.compaction.ended':
      // A compacted history has a new prefix: its first miss is expected.
      draft.cached = null
      // Its size is only known when the next step reads it.
      draft.compacted = true
      if (draft.runsOn) nowOn(context, { model: { ...draft.runsOn.model }, tokens: null, at: event.created })
      return
    case 'session.compaction.failed':
      return toolLine(context, formatError(`compaction failed: ${event.data.error.message}`))
    case 'session.execution.succeeded': {
      closeWaiting(context)
      closeThinking(context)
      endCompaction(context)
      releaseHeldPrompts(context)
      if (draft.turn) emitFooter({ ...context, turn: draft.turn, at: event.created, notify: !draft.turn.slept })
      if (draft.turn?.model && draft.lastKind === null && !draft.turn.texted && !draft.turn.slept && !draft.coordinator) {
        emit({ type: 'send', text: asSubtext('The agent ended this turn without a reply.') })
      }
      if (draft.turn?.promisedButtons && !draft.turn.showedButtons) emit({ type: 'send', text: asSubtext('The agent mentioned buttons, but sent none this turn. Reply in text instead.') })
      draft.ended = draft.turn?.model ? { how: draft.agentUi.some((prompt) => prompt.sessionId === draft.sessionId) ? 'waiting' : 'finished', at: event.created } : null
      draft.turn = null
      draft.lastKind = null
      emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created })
      return
    }
    case 'session.execution.failed': {
      closeWaiting(context)
      closeThinking(context)
      endCompaction(context)
      const model = draft.turn?.model ?? null
      releaseHeldPrompts(context)
      draft.turn = null
      draft.ended = { how: 'failed', at: event.created }
      draft.lastKind = null
      const failure = newFailure({ error: event.data.error, at: event.created, model })
      draft.failure = failure
      emit({ type: 'show', key: resumeKey(failure.attempt), messages: [failureMessage({ failure, models: prefs.models, first: [...draft.recentModels, ...(prefs.preferredModels ?? [])] })], replyTo: null, notify: true })
      emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created })
      return
    }
    case 'session.execution.interrupted':
      closeThinking(context)
      endCompaction(context)
      releaseHeldPrompts(context)
      draft.turn = null
      draft.ended = event.data.reason === 'user' ? { how: 'stopped', at: event.created } : event.data.reason === 'inactivity' ? { how: 'failed', at: event.created } : null
      draft.lastKind = null
      // A shutdown does not make the session idle in OpenCode.
      if (event.data.reason !== 'shutdown') emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created })
      return
    case 'session.inbox.enqueued':
      return enqueueInput({ draft, emit, data: event.data, busy: isBusy(draft) })
    case 'session.inbox.delivered': {
      // OpenCode runs queued items in the same execution: close the answer
      // before each one with a silent footer, like V1 did per turn.
      const item = draft.inbox.find((candidate) => candidate.inboxID === event.data.inboxID)
      const queued = item?.delivery === 'queue'
      // Each user prompt the run takes gets its own reply; synthetic items keep the current one.
      // An acked item's "Queued message sent" reply already marks where its answer starts.
      if (item && draft.turn) draft.turn.replyTo = item.acked ? null : item.replyTo
      const given = item?.messageId ?? item?.parts?.findLast((part) => part.messageId)?.messageId
      if (given && draft.turn) draft.turn.answers = given
      if (queued && draft.turn?.model) {
        emitFooter({ ...context, turn: draft.turn, at: event.created, notify: false })
        draft.turn.startedAt = event.created
        draft.turn.slept = false
        draft.turn.texted = false
        draft.lastKind = null
      }
      runTakes(draft, item)
      return deliverQueued({ draft, emit, inboxID: event.data.inboxID })
    }
    case 'session.inbox.cancelled':
      return cancelQueued({ draft, emit, inboxID: event.data.inboxID })
    case 'session.inbox.delivery.changed':
      if (event.data.delivery === 'steer') promoteQueued({ draft, emit, inboxID: event.data.inboxID })
      return
    default:
      return applyTool({ ...context, label: undefined, render: true })
  }
}

function applyChild({
  draft,
  prefs,
  emit: root,
  event,
  child,
}: Context & { event: V2Event; child: Draft<Child> }) {
  const from = child.background ? eventSessionId(event) : null
  const emit: Emit = (effect) => root(effect, from ? jobOurs(draft, from) : oursNow(draft))
  switch (event.type) {
    case 'session.execution.started':
      child.running = true
      return
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.execution.interrupted':
      child.running = false
      if (child.background && event.type === 'session.execution.succeeded') {
        toolLine({ draft, prefs, emit }, formatSubagentFinished({ agent: child.agent, description: child.description }))
      }
      return
  }
  // Background children post no tool lines: they would interleave with later turns.
  applyTool({ draft, prefs, emit, event, label: child.agent, render: !child.background })
}

// Tool events shared by root and children. `label` is set for children.
// `render: false` keeps the bookkeeping and posts nothing.
function applyTool(context: Context & { event: V2Event; label: string | undefined; render: boolean }) {
  const { draft, event, prefs, label, render } = context
  switch (event.type) {
    case 'session.tool.input.started':
      draft.tools[toolKey(event.data)] = { sessionId: event.data.sessionID, name: event.data.name, phase: 'input', subagent: null, innerShell: false, shell: null }
      return
    case 'session.tool.called': {
      const key = toolKey(event.data)
      const name = draft.tools[key]?.name ?? 'tool'
      const input = event.data.input
      const command = stringInput(input, 'command')
      const shell = name === 'shell' ? { id: null, description: stringInput(input, 'description') || command, time: shellTime({ command, takes: takesMs(input['takes']), from: event.created }) } : null
      const tool: ToolCall = { sessionId: event.data.sessionID, name, phase: 'called', subagent: null, innerShell: false, shell }
      if (name === 'subagent') {
        const reused = typeof input['sessionID'] === 'string' ? draft.children[input['sessionID']] : undefined
        const call = { agent: stringInput(input, 'agent'), description: stringInput(input, 'description'), background: input['background'] === true }
        if (typeof input['sessionID'] !== 'string') tool.subagent = { ...call, agent: call.agent || 'subagent' }
        // Reusing a child session: its mode and label follow the new call.
        if (reused) Object.assign(reused, { ...call, agent: call.agent || reused.agent })
      }
      draft.tools[key] = tool
      if (render && isToolVisible({ name, input }, prefs.verbosity)) toolLine(context, formatToolLine({ name, input }, { label }))
      return
    }
    case 'session.tool.progress': {
      const tool = draft.tools[toolKey(event.data)]
      if (tool?.name === 'execute') {
        tool.innerShell = executeShellRunning(event.data.metadata)
        return
      }
      const shellId = event.data.metadata['shellID']
      if (tool?.shell && typeof shellId === 'string') {
        tool.shell.id = shellId
        return
      }
      const childId = event.data.metadata['sessionID']
      if (typeof childId !== 'string' || !tool?.subagent) return
      keepJob(draft, childId)
      draft.children[childId] = { ...tool.subagent, running: draft.children[childId]?.running ?? false }
      tool.subagent = null
      return
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const key = toolKey(event.data)
      const tool = draft.tools[key]
      const name = tool?.name ?? 'tool'
      // OpenCode can detach a call even when its input did not request background mode.
      if (event.type === 'session.tool.success' && event.data.metadata?.['status'] === 'running') {
        const shell = tool?.shell
        if (shell?.id) {
          draft.shells[shell.id] = shell.description
          keepJob(draft, shell.id)
          if (shell.time) (draft.shellTimes ??= {})[shell.id] = shell.time
        }
        const childId = event.data.metadata['sessionID']
        const child = name === 'subagent' && typeof childId === 'string' ? draft.children[childId] : null
        if (child) child.background = true
      }
      if (render && name === 'execute' && event.type === 'session.tool.success') {
        const line = formatExecuteError({ metadata: event.data.metadata, content: event.data.content, label })
        if (line) toolLine(context, line)
      }
      delete draft.tools[key]
      if (event.type === 'session.tool.success' || !render) return
      if (event.data.error.type === 'aborted' || event.data.metadata?.['interrupted'] === true || name === 'question' || name.startsWith('kimaki_')) return
      toolLine(context, formatToolFailed({ name, message: event.data.error.message, label }))
      return
    }
  }
}

// OpenCode tells the agent a background shell ended with a synthetic inbox item.
// Only background jobs carry `jobID`; user `!cmd` shells have their own lines.
function finishShell({
  metadata,
  label,
  render,
  ...context
}: Context & { metadata: Readonly<Record<string, JsonValue>>; label: string | null; render: boolean }) {
  const { shellID, jobID, state, exit } = metadata
  // A <session-finished> note (coordinator.ts) shows nothing: the coordinator reports the outcome.
  if (metadata['source'] !== 'shell' || typeof shellID !== 'string' || typeof jobID !== 'string') return
  // A quick shell can finish before its tool returns the background handoff.
  const pending = Object.values(context.draft.tools).find((tool) => tool.shell?.id === shellID)
  const description = context.draft.shells[shellID] ?? pending?.shell?.description ?? null
  if (pending) pending.shell = null
  delete context.draft.shells[shellID]
  delete context.draft.shellTimes?.[shellID]
  if (!render || context.prefs.verbosity === 'text') return
  toolLine(context, formatShellFinished({
    description,
    state: typeof state === 'string' ? state : null,
    exit: typeof exit === 'number' ? exit : null,
    label: label ?? undefined,
  }))
}

const BUTTON_STYLES = { white: ButtonStyle.Secondary, blue: ButtonStyle.Primary, green: ButtonStyle.Success, red: ButtonStyle.Danger } as const

export function sameQuestion(prompts: readonly AgentPrompt[], id: string): string[] {
  const labels = (prompt: AgentPrompt) => JSON.stringify([prompt.sessionId, prompt.buttons?.map((item) => item.label)])
  const asked = prompts.find((prompt) => prompt.id === id || prompt.was?.includes(id))
  if (!asked?.buttons) return asked ? [id] : []
  return prompts.filter((prompt) => prompt.buttons && labels(prompt) === labels(asked)).map((prompt) => prompt.id)
}

function showAgentPrompt({ draft, emit, prompt }: Pick<Context, 'draft' | 'emit'> & { prompt: AgentPrompt }) {
  draft.agentUi.push(prompt)
  if (draft.turn && prompt.buttons) {
    draft.heldUi = [...(draft.heldUi ?? []), prompt.id]
    return
  }
  postAgentPrompt({ draft, emit, prompt })
}

function postAgentPrompt({ draft, emit, prompt }: Pick<Context, 'draft' | 'emit'> & { prompt: AgentPrompt }) {
  const buttons = prompt.buttons?.map((item, index) => button({ customId: `action_button:${prompt.id}:${index}`, label: item.label, style: BUTTON_STYLES[item.color] }))
    ?? [button({ customId: `file_upload_btn:${prompt.id}`, label: 'Upload files', style: ButtonStyle.Success })]
  emit({ type: 'show', key: `agent:${prompt.id}`, replyTo: null, notify: true, messages: [{ content: prompt.prompt ?? '', components: [buttonRow(buttons)] }] })
  if (!prompt.buttons) return
  const older = sameQuestion(draft.agentUi, prompt.id).filter((id) => id !== prompt.id)
  const was = draft.agentUi.flatMap((other) => (older.includes(other.id) ? [other.id, ...(other.was ?? [])] : []))
  draft.agentUi = draft.agentUi.filter((other) => !older.includes(other.id)).map((other) => (other.id === prompt.id && was.length > 0 ? { ...other, was } : other))
  for (const id of older) emit({ type: 'edit', key: `agent:${id}`, messages: [], remove: true, once: `agent:${prompt.id}` })
}

function releaseHeldPrompts({ draft, emit }: Pick<Context, 'draft' | 'emit'>) {
  const held = draft.heldUi ?? []
  if (held.length === 0) return
  draft.heldUi = []
  for (const [index, id] of held.entries()) {
    const prompt = draft.agentUi.find((candidate) => candidate.id === id)
    if (!prompt) continue
    if (prompt.buttons && sameQuestion(draft.agentUi, id).some((other) => held.indexOf(other) > index)) draft.agentUi = draft.agentUi.filter((other) => other.id !== id)
    else postAgentPrompt({ draft, emit, prompt })
  }
}

function dismissAgentPrompts({ draft, emit, ids, result = 'dismissed', ours, asked }: Pick<Context, 'draft' | 'emit'> & { ids: readonly string[]; result?: string; ours?: boolean; asked?: string }) {
  if (ids.length === 0) return
  const words = new Map(draft.agentUi.map((prompt) => [prompt.id, prompt.prompt]))
  draft.agentUi = draft.agentUi.filter((prompt) => !ids.includes(prompt.id))
  const held = new Set(draft.heldUi ?? [])
  draft.heldUi = (draft.heldUi ?? []).filter((id) => !ids.includes(id))
  for (const id of ids) if (!held.has(id)) emit({ type: 'edit', key: `agent:${id}`, messages: [textOnly([words.get(id) ?? asked, asSubtext(result)].filter(Boolean).join('\n'))] }, ours)
}

function applyKimaki({ draft, event, prefs, emit }: Context & { event: KimakiEvent }) {
  switch (event.type) {
    case 'kimaki.agent-ui':
      if (draft.turn && event.prompt.buttons) draft.turn.showedButtons = true
      return showAgentPrompt({ draft, emit, prompt: event.prompt })
    case 'kimaki.agent-ui-dismiss':
      return dismissAgentPrompts({ draft, emit, ids: [event.id], result: event.result, ...(event.asked && { asked: event.asked }), ...(event.away && { ours: !draft.origin }) })
    case 'kimaki.sleep':
      if (draft.turn) draft.turn.slept = true
      return
    case 'kimaki.command':
      draft.commandPending = { text: event.text, username: event.username, messageId: event.messageId, echo: event.echo, ...(event.added && { added: event.added }) }
      return
    case 'kimaki.origin': {
      const side = draft.btws[event.sessionId]
      if (side) side.ours ??= event.ours ?? undefined
      else if (draft.origin && event.sessionId === draft.sessionId) draft.origin.ours ??= event.ours
      return
    }
    case 'kimaki.shell':
      return shellTyped(draft, event.command, event.failed)
    case 'kimaki.queue.replacing':
      return replacingQueued({ draft, emit }, event)
    case 'kimaki.command-failed':
      draft.commandPending = null
      return
    case 'kimaki.replay':
      for (const effect of replayEffects({ messages: event.messages, prefs, note: event.note, ...(event.mirrorFromThread && draft.home && { peer: { threadId: event.mirrorFromThread, home: draft.home } }) })) emit(effect, true)
      draft.lastKind = null
      return
    case 'kimaki.child': {
      const btw = btwOf(draft, event.parentId)
      if (btw) return addBtwChild(draft, { btw, sessionId: event.sessionId })
      draft.children[event.sessionId] ??= { agent: event.agent, description: '', background: false, running: false }
      return
    }
    case 'kimaki.btw':
      draft.btws[event.sessionId] ??= castDraft(newBtw())
      return
    case 'kimaki.job': {
      // The only start signal for shells of `execute` scripts. Their finish notice removes them (finishShell).
      const { job } = event
      // A btw's shells never show: its finish notice is not rendered either (applyBtw).
      if (btwOf(draft, job.sessionID)) return
      if (job.kind === 'shell' && job.status === 'running' && job.shellID && draft.shells[job.shellID] === undefined) {
        draft.shells[job.shellID] = null
        if (job.sessionID === draft.sessionId) keepJob(draft, job.shellID)
      }
      return
    }
    case 'kimaki.snapshot': {
      // A move while disconnected: no notice, only the new location.
      if (event.directory) draft.directory = event.directory
      // Executions that started or ended while disconnected. Their footer is lost.
      const active = new Set(event.activeSessionIds)
      const stale = draft.seenAt > event.at
      for (const [id, child] of Object.entries(draft.children)) child.running = active.has(id) || (stale && child.running)
      for (const [id, btw] of Object.entries(draft.btws)) btw.running = active.has(id) || (stale && btw.running)
      if (draft.origin && event.ours !== undefined && (!stale || draft.origin.ours === null)) draft.origin.ours = event.ours
      for (const [id, ours] of Object.entries(event.jobs ?? {})) keepJob(draft, id, ours)
      const activeShells = new Set(event.activeShellIds)
      for (const id of Object.keys(draft.shells)) {
        if (activeShells.has(id) || stale) continue
        delete draft.shells[id]
        delete draft.shellTimes?.[id]
      }
      if (!stale) for (const id of activeShells) {
        if (draft.shells[id] === undefined) draft.shells[id] = null
        const time = event.shellTimes?.[id]
        if (time) (draft.shellTimes ??= {})[id] ??= time
      }
      if (!active.has(draft.sessionId)) {
        if (!stale) {
          releaseHeldPrompts({ draft, emit })
          if (draft.turn) draft.ended = null
          draft.turn = null
        }
      } else {
        draft.turn ??= newTurn(event.at)
        draft.ended = null
        if (!draft.turn.model && event.model) draft.turn.model = event.model
      }
      // Nothing runs: tool calls whose end was missed while disconnected are over.
      if (!isBusy(draft) && !stale) draft.tools = {}
      for (const session of event.sessions) {
        const isRoot = session.sessionId === draft.sessionId
        const child = draft.children[session.sessionId]
        const btw = btwOf(draft, session.sessionId)
        const side = btw === session.sessionId ? draft.btws[btw] : undefined
        if (side && session.ours !== undefined && (!stale || side.ours === undefined)) side.ours = session.ours ?? undefined
        if (!isRoot && !child && !btw) continue
        const label = btw ? 'btw' : (child?.agent ?? null)
        if (session.inbox) hydrateQueue({ draft, emit, inbox: session.inbox, importedPeer: isRoot ? event.importedPeer : undefined })
        const asked: Emit = btw ? (effect) => emit(effect, btwOurs(draft, draft.btws[btw])) : emit
        hydrateForms({ draft, emit: asked, sessionId: session.sessionId, forms: session.forms, label })
        hydratePermissions({ draft, emit: asked, sessionId: session.sessionId, requests: session.permissions, label })
      }
      return
    }
  }
}

export function replayEffects({
  messages,
  prefs,
  note,
  peer,
}: {
  messages: readonly SessionMessageInfo[]
  prefs: Prefs
  note: string
  peer?: { threadId: string; home: string }
}): Effect[] {
  type Block = { kind: 'text' | 'tool'; text: string } | { kind: 'media'; effect: NonNullable<ReturnType<typeof replayPeerMedia>> }
  const blocks = messages.flatMap((message): Block[] => {
    if (peer && message.type === 'user') {
      const effect = replayPeerMedia(message, peer)
      return effect ? [{ kind: 'media', effect }] : []
    }
    if (message.type !== 'assistant') return []
    return message.content.flatMap((part): Block[] => {
      if (part.type === 'text') {
        // A replay posts no replies: only the tags go.
        const text = splitReplies(part.text).map((reply) => reply.text).join('\n\n')
        return text ? [{ kind: 'text', text }] : []
      }
      if (part.type !== 'tool' || part.state.status === 'streaming') return []
      const { input, metadata } = part.state
      const call = { name: part.name, input }
      const line = isToolVisible(call, prefs.verbosity) ? formatToolLine(call) : null
      const error = part.name === 'execute' && part.state.status === 'completed' ? formatExecuteError({ metadata, content: part.state.content }) : null
      return [line, error].flatMap((text): Block[] => (text ? [{ kind: 'tool', text }] : []))
    })
  })
  const kept = blocks.slice(-REPLAY_LIMIT)
  const skipped = blocks.length - kept.length
  const effects = kept.map((block, index): Effect => {
    if (block.kind === 'media') return block.effect
    const previous = kept[index - 1]?.kind ?? null
    if (block.kind === 'text') return { type: 'markdown', text: block.text, blankLineBefore: previous === 'tool', replyTo: null }
    return { type: 'send', text: previous === 'text' ? `\n${block.text}` : block.text }
  })
  return [
    ...(skipped > 0 ? [{ type: 'send' as const, text: asSubtext(`Skipped ${skipped} older parts`) }] : []),
    ...effects,
    { type: 'send', text: note },
  ]
}
