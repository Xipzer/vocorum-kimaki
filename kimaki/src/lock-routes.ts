// The bot API behind the lock port: one typed route per CLI or agent call.
// `kimaki <cmd>` ─▶ callBot(name, input) ─▶ POST /kimaki/<name> ─▶ runLockRoute
//   ─▶ zod input schema ─▶ run(bot, input, signal) ─▶ JSON { data } or { error }
// The CLI imports only types from here, so it never loads bot code for the table.

import crypto from 'node:crypto'
import fs from 'node:fs'
import inspector from 'node:inspector/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import v8 from 'node:v8'
import * as errore from 'errore'
import * as orm from 'drizzle-orm'
import { Duration, Option, Schema } from 'effect'
import { z } from 'zod'

import { notByAgents } from './lent-list.ts'
import { filesSent, parseButton, takeBackButtons, WAITS_NO_MORE } from './agent-ui.ts'
import { claimHere } from './mirror-choice.ts'
import { fetchConversation, isCoordinatorChannel, modelFlags, oc, parseModel, projectOf, type Bot, type ModelChoice } from './bot.ts'
import { credential, loginCli } from './commands/login-commands.ts'
import { threadReaders } from './coordinator.ts'
import { sessionModel, setChannelAgent, setChannelModel, setGlobalModel, setVerbosity } from './commands/preference-commands.ts'
import { channelWorktrees, manageWorktree, newWorktree, setAutoWorktrees } from './commands/worktree-commands.ts'
import { ConfigError, DbError, DiscordError, FilesystemError, OpenCodeUnavailableError } from './errors.ts'
import { firstTitles, putThreadMeta, sendFirstTitles } from './hub-threads.ts'
import { hubRoles, listAgents, saveRole } from './agents-directory.ts'
import { callBot, RESTART_EXIT_CODE } from './lock-server.ts'
import { promptParts } from './merged-prompt.ts'
import { putBack, tellCleared, type Cleared } from './put-back.ts'
import { abort, cancelQueuedPrompt, clearQueue, handOver, interrupt, send, shell, upload } from './prompt.ts'
import { createTask, deleteTask, editTask, runTaskNow } from './scheduler.ts'
import * as schema from './schema.ts'
import { hubTakesQuestions, mayWrite, shownThere } from './thread-questions.ts'
import { findThreads, pointedNote, readThread } from './thread-reading.ts'
import { fanOutToPeers, followPeerPrompt, markReplaced, mirrorChannel, sendToPeers, tellPeers } from './mirror.ts'
import { createLogger } from './logger.ts'
import { mirrorDiscordMessage } from './discord-follow.ts'
import { filesAgain } from './ingress.ts'
import { linkRemote, linkSessions, listLinks, resolveLinkTarget, unlinkSessions } from './session-links.ts'
import { channelForDirectory, channelForSession, fork, resume, sessionCwd } from './sessions.ts'
import { createSleep, sleepLength } from './sleeps.ts'
import { btwOf, conversationTyping, isBusy, sameQuestion, turnTexted, workersTyping } from './thread-reducer.ts'
import { whenIdle } from './when-idle.ts'
import { worktreeName } from './worktrees.ts'
import { claimPost, post, relayOn, setRelay } from './post-relay.ts'
import { unansweredThreads } from './unanswered.ts'
import { mirrorPresences } from './discord-presence.ts'
import { askSecrets, showAsked } from './secret-asks.ts'
import { FRIEND_JOB_ID } from './friend-job-id.ts'
import { callFriend } from './friend-jobs.ts'
import { runInRoom } from './friend-answers.ts'
import { HUB_SECRET_NAME } from './secret-name.ts'
import { hubAsksForSecrets, secretAccess, SECRET_NAME, staleSecretNames, useSecrets } from './secrets.ts'
import { applyCopySettings, copyOf, knownCopies, parseCopySettings, readCopySettings, runOurs, sendCopies } from './discord-copy.ts'
import { asWritten } from './apostrophes.ts'
import { ASK_STATES, isPrivate } from './asks.ts'
import { forget } from './thread-gone.ts'
import { JOB_ID, type RunReply } from './jobs.ts'
import { rememberSecret } from './secret-mask.ts'
import { itemInput } from './workspace-items.ts'

type LockRoute<S extends z.ZodType, R> = {
  input: S
  run: (bot: Bot, input: z.output<S>, signal: AbortSignal) => Promise<Error | R>
}

// Keeps input and run correlated, and gives the dispatcher one untyped entry point.
function route<S extends z.ZodType, R>(definition: LockRoute<S, R>) {
  return {
    ...definition,
    handle: async (bot: Bot, raw: unknown, signal: AbortSignal): Promise<Error | { data: unknown }> => {
      const input = parseInput(definition.input, raw)
      if (input instanceof Error) return input
      const result = await definition.run(bot, input, signal)
      if (result instanceof Error) return result
      return { data: result }
    },
  }
}

// The first issue is the user-facing reason: every schema below sets its own messages.
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): ConfigError | z.output<S> {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  return new ConfigError({ reason: parsed.error.issues[0]?.message ?? 'Invalid input' })
}

const text = (key: string) => {
  const message = `${key} must be a non-empty string`
  return z.string({ error: message }).refine((value) => value.trim() !== '', { error: message })
}

const words = (key: string) => text(key).transform(asWritten)

// Typed as string for the CLI, which passes user text through; the bot checks the value.
const oneOf = <const T extends readonly [string, ...string[]]>(values: T, error: string) =>
  z.string({ error }).pipe(z.enum(values, { error }))

const routineId = z.number({ error: 'Routine ID must be a positive integer' })
  .refine((id) => Number.isSafeInteger(id) && id >= 1, { error: 'Routine ID must be a positive integer' })

// --- `kimaki send` (also remote envelopes in ingress.ts).

const sendFields = {
  channelId: text('channelId').optional(),
  threadId: text('threadId').optional(),
  sessionId: text('sessionId').optional(),
  project: text('project').optional(),
  name: text('name').optional(),
  agent: text('agent').optional(),
  // `provider/model` or `provider/model#variant`; `variant` alone keeps the model the session would use.
  model: text('model').optional(),
  variant: text('variant').optional(),
  // One ID or several (`--user` is repeatable); every user is added to the thread, the first is the author.
  user: z.union([text('user').transform((id) => [id]), z.array(text('user'), { error: 'user must be a string or a list of strings' })]).optional(),
  cwd: text('cwd').optional(),
  parentSessionId: text('parentSessionId').optional(),
  baseBranch: text('baseBranch').optional(),
  // '' asks for an automatic name.
  worktree: z.string({ error: 'worktree must be a name or an empty string for an automatic name' }).optional(),
  notifyOnly: z.boolean({ error: 'notifyOnly must be boolean' }).optional(),
  // Seconds the CLI waits for the run (`--wait [seconds]`): a run that ends within them sends no coordinator note.
  wait: z.number({ error: 'wait must be a number of seconds' }).positive({ error: 'wait must be a positive number of seconds' }).optional(),
  // OPENCODE_SESSION_ID of the shell that ran `kimaki send`: a coordinator wakes when the runs it prompted end.
  senderSessionId: text('senderSessionId').optional(),
  script: z.boolean({ error: 'script must be boolean' }).optional(),
  interrupt: z.boolean({ error: 'interrupt must be boolean' }).optional(),
  fyi: z.boolean({ error: 'fyi must be boolean' }).optional(),
  sourceSessionId: text('sourceSessionId').optional(),
  sourceThreadId: text('sourceThreadId').optional(),
  sourceMachine: text('sourceMachine').optional(),
  permissions: z.array(z.string(), { error: 'Permission rules must be strings' }).optional(),
  prompt: words('prompt'),
  files: z.array(z.object({ uri: z.string(), name: z.string() }), { error: 'files must contain uri and name strings' }).optional(),
}

type SendFields = z.output<z.ZodObject<typeof sendFields>>

function checkSend(input: SendFields, ctx: z.RefinementCtx) {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (input.worktree) {
    const valid = worktreeName(input.worktree)
    if (valid instanceof Error) return fail(valid.message)
  }
  const newSessionOnly = input.cwd !== undefined || input.threadId !== undefined || input.sessionId !== undefined || input.notifyOnly === true
  if (input.worktree !== undefined && newSessionOnly) {
    return fail('--worktree requires a new session; do not combine it with --cwd, --thread, --session or --notify-only')
  }
  if (input.baseBranch !== undefined && input.worktree === undefined) return fail('--base-branch requires --worktree')
  const targets = [input.channelId, input.threadId, input.sessionId, input.project].filter((value) => value !== undefined)
  if (input.fyi && !input.threadId && !input.sessionId) return fail('--fyi goes to an existing thread: use --thread or --session')
  if (input.fyi && input.wait !== undefined) return fail('--fyi starts no run, so there is nothing to --wait for')
  if (targets.length !== 1) return fail('Use exactly one of --channel, --thread, --session, --project')
}

export const sendInput = z.object(sendFields, { error: 'Expected a send object' }).superRefine(checkSend)

export type SendInput = z.output<typeof sendInput>

const sendRoute = z.object({
  ...sendFields,
  sendAt: z.string({ error: '--send-at must be a string' }).optional(),
  preRun: z.string({ error: '--pre-run must be a command' }).trim().min(1, { error: '--pre-run must be a command' }).optional(),
  allowConcurrency: z.boolean({ error: '--allow-concurrency must be boolean' }).optional(),
}, { error: 'Expected a send object' }).superRefine((input, ctx) => {
  checkSend(input, ctx)
  if (input.fyi && input.sendAt !== undefined) ctx.addIssue({ code: 'custom', message: '--fyi is news of now: it cannot be used with --send-at' })
  if (input.sendAt === undefined && (input.preRun !== undefined || input.allowConcurrency !== undefined)) {
    ctx.addIssue({ code: 'custom', message: '--pre-run and --allow-concurrency need --send-at' })
  }
})

// --- `kimaki channel|worktree …`: a project channel, from --channel or the directory.

const channelTarget = {
  channelId: text('channelId').optional(),
  directory: text('directory').optional(),
}

async function projectChannel(bot: Bot, input: { channelId?: string; directory?: string }) {
  const channelId = input.channelId ?? await channelForDirectory(bot, path.resolve(input.directory ?? process.cwd()))
  if (channelId instanceof Error) return channelId
  const project = await projectOf(bot, channelId)
  if (project instanceof Error) return project
  if (!project) return new ConfigError({ reason: 'No local project channel. Pass --channel.' })
  return project.channel_id
}

async function clearChannel(bot: Bot, { channelId, table }: { channelId: string; table: 'agent' | 'model' }) {
  const target = table === 'agent' ? schema.channel_agents : schema.channel_models
  const result = await bot.db.delete(target).where(orm.eq(target.channel_id, channelId))
    .catch((cause) => new DbError({ operation: `clear ${table}`, cause }))
  if (result instanceof Error) return result
  return { cleared: true }
}

async function clearGlobalModel(bot: Bot) {
  const result = await bot.db.delete(schema.global_models).where(orm.eq(schema.global_models.app_id, bot.appId))
    .catch((cause) => new DbError({ operation: 'clear global model', cause }))
  if (result instanceof Error) return result
  return { cleared: true }
}

// `kimaki channel model provider/model[#variant] [--variant name]`.
function savedModel(input: { model?: string; variant?: string }): ConfigError | ModelChoice {
  const flags = modelFlags(input)
  if (flags instanceof Error) return flags
  if (!flags.model) return new ConfigError({ reason: 'Use provider/model' })
  return notByAgents(flags.model) ?? { ...flags.model, variant: flags.variant }
}

const invalidChannelValue = 'Invalid channel action or value'

const worktreeOperation = z.object({
  ...channelTarget,
  text: text('text'),
  targetBranch: text('targetBranch').optional(),
  strategy: oneOf(['rebase', 'squash'], 'Use --strategy rebase or squash.').default('rebase'),
}, { error: 'Expected action arguments' })

function worktreeRoute(operation: 'remove' | 'merge') {
  return route({
    input: worktreeOperation,
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      return manageWorktree(bot, { channelId, directory: input.text, operation, strategy: input.strategy, targetBranch: input.targetBranch })
    },
  })
}

// --- `kimaki session|queue …`: a local session, from a session or thread ID (src/cli/shared.ts parseTarget).

const sessionTarget = {
  sessionId: text('sessionId').optional(),
  threadId: text('threadId').optional(),
}

// `sessionId` is the thread's root. `btw`: the input named a btw session of that thread
// (an agent in a btw calls `kimaki` with its own session ID); actions on it must not touch the root.
function localSession(bot: Bot, input: { sessionId?: string; threadId?: string }) {
  const { sessionThreads, roots, btws } = bot.store.getState()
  const threadId = input.threadId ?? (input.sessionId ? sessionThreads[input.sessionId] : undefined)
  const sessionId = threadId ? roots[threadId] : undefined
  if (!threadId || !sessionId) return new ConfigError({ reason: 'No local session. Pass a session ID, thread ID or thread URL.' })
  if (!bot.opencode.endpoint) return new OpenCodeUnavailableError({ reason: 'not connected' })
  const btw = input.sessionId && btws[input.sessionId] === threadId ? input.sessionId : null
  return { threadId, sessionId, btw }
}

async function archiveThread(bot: Bot, threadId: string) {
  const thread = await fetchConversation(bot, threadId)
  if (thread instanceof Error) return thread
  if (!thread.isThread()) return new ConfigError({ reason: 'A coordinator channel cannot be archived' })
  const archive = () => thread.setArchived(true).catch((cause) => new DiscordError({ operation: 'archive thread', cause }))
  if (conversationTyping({ threads: bot.store.getState().threads, threadId })) {
    void whenIdle(bot, threadId, async () => {
      await sleep(0)
      await bot.effects.posted(threadId)
      const archived = await archive()
      if (archived instanceof Error) createLogger('CLI').warn(`archive ${threadId} after its run`, archived)
    })
    return { archived: 'when its run ends' }
  }
  const archived = await archive()
  if (archived instanceof Error) return archived
  return { archived: true }
}

// A prompt for the session the target names: a btw continues as a btw, else the thread's root.
function sendTo(bot: Bot, target: { threadId: string; btw: string | null }, prompt: string) {
  return send(bot, target.btw ? { sessionId: target.btw, prompt } : { threadId: target.threadId, prompt })
}

const BTW_ROOT_ACTION = 'This acts on the main session of the thread, not on a btw session. Run it with the thread ID.'

function fromBtw(bot: Bot, sessionId: string | undefined): ConfigError | null {
  const { btws, sessionThreads, threads } = bot.store.getState()
  const view = sessionId ? threads[sessionThreads[sessionId] ?? ''] : undefined
  if (!sessionId || !(btws[sessionId] || (view && btwOf(view, sessionId)))) return null
  return new ConfigError({ reason: 'A side question (`. btw`) cannot wait for something: it would come back to the main session of the thread. Answer with what you know, and say what the main session should do.' })
}

// A session ID as is (it can be a subagent), else the root session of the thread.
function sessionOf(bot: Bot, input: { sessionId?: string; threadId?: string }) {
  if (input.sessionId) return input.sessionId
  const root = input.threadId ? bot.store.getState().roots[input.threadId] : undefined
  if (!root) return new ConfigError({ reason: 'No local session. Use --session or run inside an OpenCode session.' })
  return root
}

const sessionInput = <T extends z.ZodRawShape>(shape: T) => z.object({ ...sessionTarget, ...shape }, { error: 'Expected action arguments' })

const sessionText = sessionInput({ text: text('text') })

const UPLOAD_PATIENCE_MS = Number(process.env['KIMAKI_UPLOAD_PATIENCE_MS']) || 20_000

async function cleared(bot: Bot, threadId: string, stopped: boolean, result: Error | Cleared) {
  if (result instanceof Error) return result
  const told = await tellCleared(bot, { threadId, stopped, result })
  if (told instanceof Error) createLogger('QUEUE').warn(`what was cleared in ${threadId} is not said there`, told)
  const { back, ...rest } = result
  return { ...rest, ...(back && { putBack: `kimaki session queue back ${back}` }) }
}

const cliAuthor = (bot: Bot) => ({ id: bot.discord.user!.id, username: 'CLI' })

// --- Agent UI (`kimaki buttons`, `kimaki upload-request`).

const agentUiFields = {
  ...sessionTarget,
  fromShell: z.boolean().optional(),
  toolCall: z.string().optional(),
}

const buttonSpec = z.string().transform((value, ctx) => {
  const parsed = parseButton(value)
  if (parsed instanceof Error) {
    ctx.addIssue({ code: 'custom', message: parsed.message })
    return z.NEVER
  }
  return parsed
})

// --- Process control: `kimaki restart`, `kimaki profile cpu|heap`.

// Snapshots can hold the bot token: owner-only files.
async function profileFile({ dataDir, name }: { dataDir: string; name: string }): Promise<FilesystemError | string> {
  const directory = path.join(dataDir, 'profiles')
  const created = await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 })
    .catch((cause) => new FilesystemError({ operation: `mkdir ${directory}`, cause }))
  if (created instanceof Error) return created
  return path.join(directory, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
}

// One CPU profile at a time: the inspector has one profiler per process.
const cpuProfile: { running: boolean } = { running: false }

// Profiles for `durationMs`, or until the CLI disconnects, then writes a .cpuprofile.
async function profileCpu({ dataDir, durationMs, signal }: { dataDir: string; durationMs: number; signal: AbortSignal }) {
  if (cpuProfile.running) return new ConfigError({ reason: 'A CPU profile is already running. Wait for it to finish.' })
  cpuProfile.running = true
  const session = new inspector.Session()
  session.connect()
  const result = await (async () => {
    await session.post('Profiler.enable')
    await session.post('Profiler.start')
    await sleep(durationMs, undefined, { signal }).catch(() => undefined)
    const { profile } = await session.post('Profiler.stop')
    const file = await profileFile({ dataDir, name: 'cpu' })
    if (file instanceof Error) return file
    const target = `${file}.cpuprofile`
    return fs.promises.writeFile(target, JSON.stringify(profile), { mode: 0o600 })
      .then(() => ({ path: target }), (cause: Error) => new FilesystemError({ operation: `write ${target}`, cause }))
  })().catch((cause: Error) => new FilesystemError({ operation: 'cpu profile', cause }))
  session.disconnect()
  cpuProfile.running = false
  return result
}

async function snapshotHeap({ dataDir }: { dataDir: string }) {
  const file = await profileFile({ dataDir, name: 'heap' })
  if (file instanceof Error) return file
  // Blocks the event loop for seconds on a large heap; that is the cost of a snapshot.
  const written = errore.try(() => v8.writeHeapSnapshot(`${file}.heapsnapshot`), (cause) => new FilesystemError({ operation: 'write heap snapshot', cause }))
  if (written instanceof Error) return written
  const chmod = await fs.promises.chmod(written, 0o600).catch((cause) => new FilesystemError({ operation: `chmod ${written}`, cause }))
  if (chmod instanceof Error) return chmod
  return { path: written }
}

// The coordinator or a thread of its channel runs, from the thread views.
function coordinatorBusy(bot: Bot, sessionId: string): boolean {
  const { sessionThreads, roots, threads } = bot.store.getState()
  // A coordinator's conversation is its channel. A replaced one (/reset-coordinator), one of a
  // channel with coordinator mode off, or a thread session is never busy.
  const channelId = sessionThreads[sessionId]
  if (!channelId || roots[channelId] !== sessionId || !isCoordinatorChannel(bot, channelId)) return false
  const view = threads[channelId]
  // An idle coordinator has no view after a bot restart; its threads do.
  if (!view) return workersTyping({ threads, channelId })
  return view.coordinator && conversationTyping({ threads, threadId: channelId })
}

// A background subagent can still be working after its root leaves session.active.
function sessionRunning(bot: Bot, sessionId: string): boolean {
  const { sessionThreads, roots, threads } = bot.store.getState()
  const threadId = sessionThreads[sessionId]
  const view = threadId && roots[threadId] === sessionId ? threads[threadId] : undefined
  return !!view && isBusy(view)
}

// OpenCode's own `warming` defaults (core/src/plugin/warming.ts).
const OPENCODE_WARMING_INTERVAL_MS = 4 * 60_000
const OPENCODE_WARMING_DURATION_MS = 30 * 60_000
// The schema of OpenCode's config: "30 minutes", "90 seconds".
const decodeDuration = Schema.decodeUnknownOption(Schema.DurationFromString)

// How long OpenCode's own `warming` keeps a session of this directory warm after its last
// real request. null when the user's config turns it off.
async function openCodeWarmingMs(bot: Bot, directory: string): Promise<number | null> {
  const entries = await oc(bot, 'config.get', (client) => client.config.get({ location: { directory } }))
  if (entries instanceof Error) return null
  // The latest document wins, like Config.latest in OpenCode.
  const warming = entries.flatMap((entry) => (entry.type === 'document' && entry.info.warming !== undefined ? [entry.info.warming] : [])).at(-1)
  if (!warming) return null
  const settings = warming === true ? {} : warming
  const millis = (value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback
    const duration = decodeDuration(value)
    return Option.isSome(duration) ? Duration.toMillis(duration.value) : Number.NaN
  }
  const interval = millis(settings.interval, OPENCODE_WARMING_INTERVAL_MS)
  const duration = millis(settings.duration, OPENCODE_WARMING_DURATION_MS)
  // OpenCode turns warming off for these.
  const valid = (value: number) => Number.isFinite(value) && value > 0
  return valid(interval) && valid(duration) ? duration : null
}

const loginField = z.string({ error: 'Login fields must be non-empty strings' }).min(1, { error: 'Login fields must be non-empty strings' }).optional()

export const lockRoutes = {
  workspace: route({ input: itemInput, run: (bot, input) => bot.features.items.change(bot, input) }),
  'workspace.copy': route({ input: itemInput, run: (bot, input) => bot.features.items.copy(bot, input) }),
  'workspace.list': route({ input: z.object({}).strict(), run: (bot) => bot.features.items.list(bot) }),
  send: route({
    input: sendRoute,
    run: async (bot, { sendAt, preRun, allowConcurrency, ...input }) => {
      if (sendAt === undefined) return send(bot, input)
      return createTask(bot, { send: input, options: { sendAt, preRun: preRun ?? null, allowConcurrency: allowConcurrency === true } })
    },
  }),
  'send.reaches': route({
    input: z.strictObject({ id: text('id') }),
    run: async (bot, { id }) => {
      const channel = bot.hubGateway ? await bot.discord.channels.fetch(id).catch(() => null) : null
      return { reaches: channel?.isSendable() === true, writes: hubTakesQuestions(bot) }
    },
  }),
  'send.may': route({
    input: z.strictObject({ from: text('from'), to: text('to'), itself: z.boolean().optional() }),
    run: async (bot, input) => { const no = await mayWrite(bot, input); return { no: no?.message ?? null } },
  }),
  'send.shown': route({ input: z.strictObject({ from: text('from'), to: text('to') }), run: async (bot, input) => ({ shown: await shownThere(bot, input) }) }),
  'thread.chat': route({
    input: z.object({ id: text('id').regex(/^\d{17,20}$/, { error: 'id must be a thread ID' }), sessionId: text('sessionId').optional(), from: text('from').optional(), message: z.string().regex(/^\d{17,20}$/, { error: '--message takes the ID of a message' }).optional(), before: z.string().regex(/^\d{17,20}$/, { error: '--before takes the ID of a message' }).optional(), limit: z.number().int().min(0).max(100).optional(), forwarded: z.boolean().optional(), timeoutMs: z.number().optional() }),
    run: (bot, input) => readThread(bot, input),
  }),
  'thread.files': route({
    input: z.object({ threadId: text('threadId'), messageId: z.string().regex(/^\d{1,20}$/, { error: 'messageId must be a message ID' }) }),
    run: async (bot, input) => {
      const files = await filesAgain(bot, input)
      return files instanceof Error ? files : { files }
    },
  }),
  'thread.find': route({
    input: z.object({ words: text('words'), sessionId: text('sessionId').optional(), from: text('from').optional(), forwarded: z.boolean().optional() }),
    run: (bot, input) => findThreads(bot, input),
  }),
  'thread.pointed': route({
    input: z.object({ sessionId: text('sessionId'), text: z.string(), metadata: z.record(z.string(), z.unknown()) }),
    run: async (bot, input) => ({ note: await pointedNote(bot, input) }),
  }),
  upload: route({
    input: z.object({
      id: z.string({ error: 'Upload needs a session and files' }).min(1, { error: 'Upload needs a session and files' }),
      files: z.array(z.object({ path: z.string(), name: z.string() }, { error: 'Invalid upload file' }), { error: 'Upload needs a session and files' }),
      mirrored: z.boolean().optional(),
    }, { error: 'Upload needs a session and files' }),
    run: async (bot, { mirrored, ...input }, signal) => {
      const cancel = new AbortController()
      const gone = () => cancel.abort()
      if (!mirrored) signal.addEventListener('abort', gone, { once: true })
      const sessionId = bot.store.getState().roots[bot.store.getState().sessionThreads[input.id] ?? input.id] ?? (input.id.startsWith('ses_') ? input.id : null)
      const local = upload(bot, input, cancel.signal)
      const other = !mirrored && sessionId && bot.peerDataDirs.length > 0 ? sendToPeers(bot, 'upload', { id: sessionId, files: input.files, mirrored: true }) : Promise.resolve(false)
      const slow = Symbol('slow')
      const result = await Promise.race([local, other.then((took) => (took ? sleep(UPLOAD_PATIENCE_MS, slow, { ref: false }) : new Promise<never>(() => undefined)))])
      const elsewhere = (why: string) => ({ uploaded: input.files.map((file) => ({ name: file.name, url: null })), note: `The files are in the other chat of this session. ${why} Do not upload them again.` })
      if (result === slow) {
        signal.removeEventListener('abort', gone)
        return elsewhere('This chat has not taken them yet (its service is slow or unreachable) and shows them when it answers.')
      }
      if (result instanceof DiscordError && (await other)) return elsewhere(`This chat did not take them: ${result.message}.`)
      return result
    },
  }),
  status: route({
    input: z.object({}),
    run: async (bot) => {
      const endpoint = bot.opencode.endpoint
      return {
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        dataDir: bot.dataDir,
        machine: bot.machine,
        mode: bot.token.includes(':') ? 'gateway' as const : 'self_hosted' as const,
        analytics: bot.analytics.enabled,
        opencode: { connected: bot.opencode.connected, url: endpoint?.url ?? null, version: endpoint?.version ?? null },
        guilds: [...bot.discord.guilds.cache.values()].map((guild) => ({ id: guild.id, name: guild.name })),
      }
    },
  }),
  // The plugin keeps a session's prompt cache warm while its coordinator channel is busy
  // or it sleeps (plugin/coordinator.ts).
  'session.warmup': route({
    // directory: the plugin's location, whose config OpenCode's own warming reads.
    input: z.object({ sessionId: text('sessionId'), directory: z.string().optional() }),
    run: async (bot, { sessionId, directory }, signal) => {
      if (process.env['KIMAKI_KEEP_WARM'] === '0') return { off: true }
      const [sleepMs, warmingMs] = await Promise.all([sleepLength(bot, sessionId), directory ? openCodeWarmingMs(bot, directory) : null])
      if (sleepMs instanceof Error) return sleepMs
      const { sessionThreads, roots } = bot.store.getState()
      const channelId = sessionThreads[sessionId]
      const finishing = !!channelId && roots[channelId] === sessionId && bot.features.coordinatorNotes.isFinishing(channelId)
      const busy = finishing || coordinatorBusy(bot, sessionId)
      const running = finishing || sessionRunning(bot, sessionId)
      if (running) return { busy, sleepMs, running, warmingMs }
      // After the note is handed off, OpenCode reports the wake as active before the
      // bot gets execution.started. Check after reading `finishing` to cover that gap.
      const active = await oc(bot, 'session.active', (client) => client.session.active({ signal }))
      if (active instanceof Error) return active
      return { busy, sleepMs, running: Object.hasOwn(active, sessionId), warmingMs }
    },
  }),
  restart: route({
    input: z.object({}),
    run: async (bot) => {
      if (!bot.supervised) {
        return new ConfigError({ reason: 'This bot was not started by the `kimaki` command, so nothing would start it again. Stop it and start it yourself.' })
      }
      // After the response: the SIGTERM handler stops the bot and exits with this code.
      process.exitCode = RESTART_EXIT_CODE
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100)
      return { restarting: true, pid: process.pid }
    },
  }),
  'profile.cpu': route({
    input: z.object({ durationMs: z.number({ error: 'durationMs must be a number' }).int().min(100).max(600_000, { error: 'A CPU profile can run at most 10 minutes' }) }),
    run: async (bot, input, signal) => profileCpu({ dataDir: bot.dataDir, durationMs: input.durationMs, signal }),
  }),
  'profile.heap': route({
    input: z.object({}),
    run: async (bot) => snapshotHeap({ dataDir: bot.dataDir }),
  }),
  sleep: route({
    input: z.object({
      ...sessionTarget,
      duration: z.string({ error: 'Sleep fields must be strings' }).optional(),
      until: z.string({ error: 'Sleep fields must be strings' }).optional(),
      reason: z.string({ error: 'Sleep fields must be strings' }).optional(),
    }, { error: 'Expected a sleep object' }),
    run: async (bot, { threadId, ...input }) => {
      const sessionId = sessionOf(bot, { ...input, threadId })
      if (sessionId instanceof Error) return sessionId
      return fromBtw(bot, sessionId) ?? createSleep(bot, { ...input, sessionId })
    },
  }),
  // Routines keep the `task.*` route names so older CLIs and bots still talk to each other.
  'task.edit': route({
    input: z.object({
      id: routineId,
      prompt: z.string({ error: 'prompt must be a string' }).trim().transform(asWritten).optional(),
      sendAt: z.string({ error: 'sendAt must be a string' }).trim().optional(),
      agent: z.string({ error: 'agent must be a string' }).trim().optional(),
      model: z.string({ error: 'model must be a string' }).trim().optional(),
      variant: z.string({ error: 'variant must be a string' }).trim().optional(),
      preRun: z.string({ error: 'preRun must be a string' }).trim().optional(),
      user: z.string({ error: 'user must be a string' }).trim().optional(),
      allowConcurrency: z.boolean({ error: 'allowConcurrency must be boolean' }).optional(),
    }, { error: 'Expected a routine edit object' }).superRefine((edit, ctx) => {
      if (Object.entries(edit).every(([key, value]) => key === 'id' || value === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'Pass at least one of --prompt, --send-at, --agent, --model, --variant, --pre-run, --allow-concurrency, --user' })
        return
      }
      if (edit.prompt === '') ctx.addIssue({ code: 'custom', message: '--prompt cannot be empty' })
    }),
    run: async (bot, input) => editTask(bot, input),
  }),
  'task.delete': route({
    input: z.object({ id: routineId }, { error: 'Routine ID must be a positive integer' }),
    run: async (bot, { id }) => deleteTask(bot, id),
  }),
  'task.run': route({
    input: z.object({ id: routineId }, { error: 'Routine ID must be a positive integer' }),
    run: async (bot, { id }) => runTaskNow(bot, id),
  }),
  buttons: route({
    input: z.object({
      ...agentUiFields,
      buttons: z.array(buttonSpec, { error: 'Use 1 to 3 --button flags' })
        .max(3, { error: 'Use 1 to 3 --button flags' }),
      takeBack: z.boolean().optional(),
      mirrored: z.boolean().optional(),
      id: z.string().regex(/^[0-9a-f]{16}$/, { error: 'id must be a prompt id' }).optional(),
    }, { error: 'Expected agent UI input' }).refine((input) => input.takeBack || input.buttons.length > 0, { error: 'Use 1 to 3 --button flags' }),
    run: async (bot, { buttons, takeBack, threadId, mirrored, id: given, ...input }, signal) => {
      const sessionId = sessionOf(bot, { ...input, threadId })
      if (sessionId instanceof Error) return sessionId
      const takenBack = takeBack ? await takeBackButtons(bot, { sessionId, mirrored }) : 0
      if (takenBack instanceof Error) return takenBack
      if (buttons.length === 0) return { takenBack }
      const id = given ?? crypto.randomBytes(8).toString('hex')
      const peers = mirrored ? Promise.resolve([]) : tellPeers(bot, 'buttons', { sessionId, id, buttons: buttons.map((b) => `${b.label}:${b.color}`), mirrored: true }, 15_000)
      const thread = bot.store.getState().sessionThreads[sessionId]
      const elsewhere = thread && !mirrored && bot.peerDataDirs.length > 0 ? bot.eventLoop.listenedView(thread) : undefined
      if (elsewhere) {
        const missed = await peers
        if (missed.length > 0) return new ConfigError({ reason: `The thread was deleted in this chat, and the other chat did not take the buttons: ${missed.join('; ')}. Ask in your text instead.` })
        return { texted: turnTexted(elsewhere), held: Boolean(elsewhere.turn), ...(takeBack && { takenBack }) }
      }
      const open = Object.values(bot.store.getState().threads).flatMap((view) => view.agentUi)
      const again = sameQuestion([...open, { id, sessionId, buttons }], id).length > 1
      const shown = await bot.features.agentUi.request({ ...input, ...(mirrored && { fromShell: false }), sessionId, id, content: { buttons }, signal })
      if (shown instanceof Error) return shown
      const missed = await peers
      const view = thread ? bot.store.getState().threads[thread] : undefined
      return { texted: turnTexted(view), held: Boolean(view?.turn), ...(takeBack && { takenBack }), ...(again && { again }), ...(missed.length > 0 && { mirror: missed.join('; ') }) }
    },
  }),
  post: route({
    input: z.object({
      threadId: text('threadId'),
      text: z.string({ error: 'text must be a string' }).default(''),
      buttons: z.array(z.union([buttonSpec, z.object({ label: z.string().min(1).max(80), color: z.enum(['white', 'blue', 'green', 'red']) })]), { error: 'buttons must be a list' })
        .max(5, { error: 'Use at most 5 --button flags' }).default([]),
      files: z.array(z.object({ uri: z.string(), name: z.string() }), { error: 'files must contain uri and name strings' }).default([]),
      originSessionId: text('originSessionId').optional(),
      originThreadId: text('originThreadId').optional(),
      mirrored: z.boolean().optional(),
      postId: z.string().regex(/^[0-9a-f]{12}$/).optional(),
      targetSessionId: text('targetSessionId').optional(),
    }, { error: 'Expected a post object' }),
    run: async (bot, input) => post(bot, input),
  }),
  'secret.use': route({
    input: z.object({
      names: z.array(z.string().regex(SECRET_NAME, { error: 'Secret names are letters, digits and _' })).min(1, { error: 'Name at least one secret' }).max(20),
      threadId: text('threadId').optional(),
      sessionId: text('sessionId').optional(),
      forwarded: z.boolean().optional(),
    }),
    run: async (bot, { names, threadId, sessionId, forwarded }) => {
      const thread = threadId ?? (sessionId ? bot.store.getState().sessionThreads[sessionId] : undefined)
      if (!thread) return new ConfigError({ reason: 'Run it from an agent shell (its thread decides which secrets it may use)' })
      return useSecrets(bot, { names, threadId: thread, forwarded, sessionId })
    },
  }),
  'secret.names': route({
    input: z.object({ threadId: text('threadId').optional(), sessionId: text('sessionId').optional(), forwarded: z.boolean().optional() }),
    run: async (bot, { threadId, sessionId, forwarded }) => {
      const thread = threadId ?? (sessionId ? bot.store.getState().sessionThreads[sessionId] : undefined)
      if (!thread) return new ConfigError({ reason: 'Run it from an agent shell (its thread decides which secrets it may use)' })
      const { names, ask } = await secretAccess(bot, thread, { forwarded, sessionId })
      return { names, ...((!bot.hubGateway || hubAsksForSecrets(bot) !== undefined) && { ask }) }
    },
  }),
  'secret.ask': route({
    input: z.object({
      names: z.array(z.string().regex(HUB_SECRET_NAME, { error: 'Secret names are capital letters, digits and _, starting with a letter (like GITHUB_TOKEN)' })).min(1, { error: 'Name at least one key' }).max(12, { error: 'Ask for at most 12 keys at a time' }),
      why: z.string().trim().max(500).optional(),
      renew: z.boolean().optional(),
      threadId: text('threadId').optional(),
      sessionId: text('sessionId').optional(),
      forwarded: z.boolean().optional(),
    }),
    run: async (bot, { threadId, ...input }) => {
      const thread = threadId ?? (input.sessionId ? bot.store.getState().sessionThreads[input.sessionId] : undefined)
      if (!thread) return new ConfigError({ reason: 'Run it from an agent shell (the card opens in its thread)' })
      return fromBtw(bot, input.sessionId) ?? askSecrets(bot, { ...input, threadId: thread })
    },
  }),
  'friend.call': route({
    input: z.object({
      call: z.discriminatedUnion('do', [
        z.object({ do: z.literal('list') }),
        z.object({ do: z.enum(['ask', 'question']), friend: text('friend'), folder: text('folder'), words: z.string().trim().min(1).max(2000, { error: 'At most 2,000 letters' }) }),
        z.object({ do: z.enum(['show', 'end']), job: z.string().regex(FRIEND_JOB_ID) }),
        z.object({ do: z.literal('run'), job: z.string().regex(FRIEND_JOB_ID), command: z.string().min(1).max(100_000), key: z.string().min(8).max(100) }),
        z.object({ do: z.literal('wait'), job: z.string().regex(FRIEND_JOB_ID), n: z.number().int().positive() }),
      ]),
      threadId: text('threadId').optional(),
      sessionId: text('sessionId').optional(),
      forwarded: z.boolean().optional(),
    }),
    run: async (bot, { call, threadId, ...input }) => {
      const thread = threadId ?? (input.sessionId ? bot.store.getState().sessionThreads[input.sessionId] : undefined)
      if (!thread) return new ConfigError({ reason: 'Run it from an agent shell' })
      const side = call.do === 'ask' || call.do === 'question' ? fromBtw(bot, input.sessionId) : null
      return side ?? callFriend(bot, { call, ...input, threadId: thread })
    },
  }),
  'friend.room': route({
    input: z.object({ sessionId: text('sessionId'), command: z.string().min(1).max(20_000) }),
    run: async (bot, input) => runInRoom(bot, input),
  }),
  'secret.asked': route({
    input: z.object({ sessionId: text('sessionId'), names: z.array(z.string().regex(HUB_SECRET_NAME)).min(1).max(12), why: z.string().optional(), url: z.string().optional() }),
    run: async (bot, input) => showAsked(bot, input),
  }),
  'sleep.changed': route({
    input: z.object({}),
    run: async (bot) => {
      bot.features.queues.sleepChanged({ mirrored: true })
      return { read: true }
    },
  }),
  'secret.stale': route({
    input: z.object({ sessionId: text('sessionId') }),
    run: async (bot, { sessionId }) => {
      const thread = bot.store.getState().sessionThreads[sessionId]
      if (thread) staleSecretNames(thread)
      return { stale: thread !== undefined }
    },
  }),
  'secret.remember': route({
    input: z.object({ values: z.record(z.string(), z.string()) }),
    run: async (_bot, { values }) => {
      for (const [name, value] of Object.entries(values)) rememberSecret(name, value)
      return { remembered: Object.keys(values).length }
    },
  }),
  'copy.settings': route({
    input: z.object({ settings: z.unknown() }),
    run: async (bot, { settings }) => {
      const parsed = parseCopySettings(settings)
      return parsed ? applyCopySettings(bot, parsed) : new ConfigError({ reason: 'Expected { hub, channels }' })
    },
  }),
  'copy.pairs': route({
    input: z.object({ copies: z.array(z.object({ copy: z.string().regex(/^\d{1,20}$/), thread: z.string().regex(/^\d{1,20}$/), server: z.string().regex(/^\d{1,20}$/).optional() })).max(5000) }),
    run: async (bot, { copies }) => ({ added: await sendCopies(bot, copies) }),
  }),
  'copy.pairs.read': route({
    input: z.object({}).passthrough(),
    run: async (bot) => knownCopies(bot),
  }),
  'copy.read': route({
    input: z.object({}).passthrough(),
    run: async (bot) => readCopySettings(bot),
  }),
  'job.run': route({
    input: z.strictObject({
      sessionId: text('sessionId'), id: z.string().regex(JOB_ID), runId: z.uuid(), forwarded: z.boolean().optional(),
      action: z.discriminatedUnion('op', [
        z.strictObject({ op: z.literal('start'), label: z.string().trim().min(1).max(80), value: z.number().optional(), max: z.number().positive().optional(), unit: z.string().max(12).optional() }),
        z.strictObject({ op: z.literal('pulse'), value: z.number().optional(), max: z.number().positive().optional(), unit: z.string().max(12).optional(), detail: z.string().max(120).optional() }),
        z.strictObject({ op: z.literal('watch') }),
        z.strictObject({ op: z.literal('refuse'), cancelId: z.uuid(), error: z.string().trim().min(1).max(200) }),
        z.strictObject({ op: z.literal('close'), cancelId: z.uuid().optional(), failed: z.string().max(200).optional(), wake: z.boolean().optional() }),
      ]),
    }),
    run: async (bot, { action, forwarded, ...identity }, signal): Promise<RunReply | Error> => {
      if (bot.hubGateway) return bot.features.jobs.run(bot, identity, action, signal)
      if (forwarded || bot.peerDataDirs.length !== 1) return new ConfigError({ reason: 'Choose the data directory of the hub bot' })
      const answer = await callBot({ dataDir: bot.peerDataDirs[0]!, route: 'job.run', input: { ...identity, action, forwarded: true }, signal: action.op === 'watch' ? signal : AbortSignal.any([signal, AbortSignal.timeout(22_000)]) })
      return answer instanceof Error ? answer : answer.data
    },
  }),
  'job.set': route({
    input: z.object({
      id: z.string().regex(JOB_ID, { error: 'A job id is 1 to 32 of a-z, 0-9 and -' }),
      ...sessionTarget,
      label: z.string().max(200).optional(),
      value: z.number({ error: '--value must be a number' }).finite().optional(),
      max: z.number({ error: '--max must be a number' }).finite().optional(),
      unit: z.string().max(40).optional(),
      detail: z.string().max(500).optional(),
      staleAfterS: z.number().finite().optional(),
      waiting: z.boolean().optional(),
      runId: z.uuid().optional(),
      mirrored: z.boolean().optional(),
    }, { error: 'Expected a job object' }),
    run: async (bot, { threadId, sessionId: given, ...input }) => {
      const sessionId = sessionOf(bot, { sessionId: given, threadId })
      if (sessionId instanceof Error) return input.mirrored ? { id: input.id, state: 'running' as const, threadId: '' } : sessionId
      if (input.runId && (!input.mirrored || bot.hubGateway)) return new ConfigError({ reason: 'Use the job runner' })
      const result = bot.features.jobs.set(bot, { ...input, sessionId })
      return result instanceof Error && input.mirrored ? { id: input.id, state: 'running' as const, threadId: '' } : result
    },
  }),
  'job.done': route({
    input: z.object({
      id: z.string().regex(JOB_ID, { error: 'A job id is 1 to 32 of a-z, 0-9 and -' }),
      ...sessionTarget,
      failed: z.string().max(500).optional(),
      wake: z.boolean().optional(),
      runId: z.uuid().optional(),
      cancelId: z.uuid().optional(),
      mirrored: z.boolean().optional(),
    }, { error: 'Expected a job object' }),
    run: async (bot, { threadId, sessionId: given, ...input }) => {
      const sessionId = sessionOf(bot, { sessionId: given, threadId })
      if (sessionId instanceof Error) return input.mirrored ? { id: input.id, state: 'done' as const } : sessionId
      if ((input.runId || input.cancelId) && (!input.mirrored || bot.hubGateway || !input.runId)) return new ConfigError({ reason: 'Use the job runner' })
      return bot.features.jobs.done(bot, { ...input, sessionId })
    },
  }),
  'job.remove': route({
    input: z.object({ id: z.string().regex(JOB_ID, { error: 'A job id is 1 to 32 of a-z, 0-9 and -' }), ...sessionTarget, mirrored: z.boolean().optional() }, { error: 'Expected a job object' }),
    run: async (bot, { threadId, sessionId: given, ...input }) => {
      const sessionId = sessionOf(bot, { sessionId: given, threadId })
      if (sessionId instanceof Error) return input.mirrored ? { id: input.id, removed: false } : sessionId
      return bot.features.jobs.remove(bot, { ...input, sessionId })
    },
  }),
  'job.list': route({
    input: z.object({ ...sessionTarget }),
    run: async (bot, { threadId, sessionId: given }) => {
      const sessionId = given || threadId ? sessionOf(bot, { sessionId: given, threadId }) : undefined
      if (sessionId instanceof Error) return sessionId
      return { jobs: bot.features.jobs.list(sessionId).map(({ id, label, value, max, unit, detail, state, updatedAt, threadId: thread }) => ({ id, label, value, max, unit, detail, state, updatedAt, threadId: thread })) }
    },
  }),
  'session.forget': route({ input: z.object({ sessionIds: z.array(text('sessionId')).max(500) }), run: (bot, { sessionIds }) => forget(bot, sessionIds) }),
  'ask.arrive': route({
    input: z.object({ sessionId: text('sessionId'), text: z.string(), metadata: z.record(z.string(), z.unknown()) }),
    run: async (bot, { sessionId, text: said, metadata }) => {
      const threadId = bot.store.getState().sessionThreads[sessionId]
      const { roots, btws, threads } = bot.store.getState()
      if (!threadId || (roots[threadId] !== sessionId && btws[sessionId] !== threadId)) return { note: null }
      return bot.features.asks.arrive({ sessionId, text: said, metadata, view: threads[threadId], private: isPrivate(bot, threadId) })
    },
  }),
  'ask.list': route({
    input: sessionInput({ everySession: z.boolean().optional(), closed: z.boolean().optional() }),
    run: async (bot, { everySession, closed, ...target }) => {
      const sessionId = everySession ? undefined : sessionOf(bot, target)
      if (sessionId instanceof Error) return sessionId
      return bot.features.asks.list({ sessionId, all: closed === true })
    },
  }),
  'ask.split': route({
    input: sessionInput({ n: z.number().int(), asks: z.array(words('ask')).min(1, { error: 'Pass each ask as its own text' }).max(12, { error: 'At most 12 asks' }) }),
    run: async (bot, { n, asks, ...target }) => {
      const sessionId = sessionOf(bot, target)
      return sessionId instanceof Error ? sessionId : bot.features.asks.split({ sessionId, n, texts: asks })
    },
  }),
  'ask.set': route({
    input: sessionInput({ n: z.number().int(), state: oneOf(ASK_STATES, `The state is one of: ${ASK_STATES.join(', ')}`), note: z.string().trim().max(500).transform(asWritten).optional() }),
    run: async (bot, { n, state, note, ...target }) => {
      const sessionId = sessionOf(bot, target)
      return sessionId instanceof Error ? sessionId : bot.features.asks.set({ sessionId, n, state, note })
    },
  }),
  'briefing.answers': route({
    input: z.object({
      sessionId: text('sessionId'),
      item: z.string().regex(/^[a-z0-9-]{1,32}$/),
      at: z.number(),
      body: z.object({ v: z.number().int().positive(), briefing: text('briefing'), picks: z.record(z.string(), z.unknown()), answers: z.array(z.unknown()), text: text('text'), user_id: z.string().regex(/^\d{1,20}$/) }),
    }),
    run: async (bot, { sessionId, item, at, body }) => {
      const thread = bot.store.getState().sessionThreads[sessionId]
      if (!bot.hubGateway || !thread || bot.store.getState().roots[thread] !== sessionId) return { status: 404 }
      const published = bot.features.items.publishedAt(bot, `${thread}/${item}`)
      if (published === 'now') return { status: 425 }
      if (published !== null && published > at) return { status: 409 }
      const { hubJson } = await import('./hub-sender.ts')
      const response = await hubJson(bot.token, `${bot.hubGateway}/hub/workspace/${thread}/items/${item}/answers`, { ...body, user_id: bot.mentions?.forHub(body.user_id) ?? body.user_id })
      return { status: response.status }
    },
  }),
  'choice.claim': route({
    input: z.object({ kind: text('kind'), id: text('id'), label: z.string({ error: 'label must be a string' }), sessionId: z.string().optional(), user: z.string().optional(), paths: z.array(z.string()).min(1).max(10).optional() }),
    run: async (bot, input) => claimHere(bot, { ...input, away: true }),
  }),
  'post.claim': route({
    input: z.object({ postId: text('postId'), label: text('label'), user: text('user') }),
    run: async (bot, input) => claimPost(bot, input),
  }),
  unanswered: route({
    input: z.object({ hours: z.number().positive().max(24 * 30).optional() }, { error: 'Expected { hours }' }),
    run: async (bot, { hours = 24 }) => ({ threads: await unansweredThreads(bot, { since: Date.now() - hours * 3_600_000 }) }),
  }),
  'post.relay': route({
    input: z.object({ on: z.boolean().optional() }, { error: 'Expected { on }' }),
    run: async (bot, { on }) => (on === undefined ? { on: relayOn(bot.dataDir) } : setRelay(bot.dataDir, on)),
  }),
  'mirror.presences': route({
    input: z.object({
      guild_id: z.string().regex(/^\d{1,20}$/),
      presences: z.array(z.object({ user_id: z.string().regex(/^\d{1,20}$/), status: z.enum(['online', 'idle', 'dnd', 'offline']) })).max(25_000),
      whole: z.boolean(),
    }),
    run: async (bot, input) => mirrorPresences(bot, input),
  }),
  'mirror.channel': route({
    input: z.object({ channel: z.record(z.string(), z.unknown()) }),
    run: async (bot, input) => mirrorChannel(bot, input.channel),
  }),
  'mirror.message': route({
    input: z.object({
      message: z.record(z.string(), z.unknown()).optional(),
      edited: z.record(z.string(), z.unknown()).optional(),
      deleted: z.object({ id: text('id'), channel_id: text('channel_id') }).optional(),
    }).refine((input) => [input.message, input.edited, input.deleted].filter(Boolean).length === 1, { error: 'Pass one of message, edited and deleted' }),
    run: async (bot, input) => mirrorDiscordMessage(bot, input),
  }),
  'mirror.echo': route({
    input: z.object({ messageId: text('messageId'), text: z.string().nullable() }),
    run: async (bot, input) => {
      bot.features.asks.changed(input.messageId, input.text)
      return followPeerPrompt(bot, input)
    },
  }),
  'queue.replacing': route({
    input: z.object({ sessionId: text('sessionId'), inboxIDs: z.array(z.string()), status: z.string(), merged: z.object({ ids: z.array(z.string()), into: z.string() }).optional() }),
    run: async (bot, { sessionId, ...change }) => {
      const threadId = bot.store.getState().sessionThreads[sessionId]
      if (threadId) markReplaced(bot, { threadId, ...change })
      return { marked: threadId !== undefined }
    },
  }),
  // Labels of buttons each session showed and the user did not click yet (`kimaki session wait`).
  'session.buttons': route({
    input: z.object({ sessionIds: z.array(text('sessionId'), { error: 'sessionIds must be an array' }) }),
    run: async (bot, { sessionIds }) => {
      const prompts = Object.values(bot.store.getState().threads).flatMap((view) => view.agentUi)
      return Object.fromEntries(sessionIds.map((sessionId) => [
        sessionId,
        prompts.flatMap((prompt) => prompt.sessionId === sessionId ? (prompt.buttons ?? []).map((item) => item.label) : []),
      ]))
    },
  }),
  'upload-request': route({
    input: z.object({
      ...agentUiFields,
      prompt: z.string({ error: 'Use --prompt and --max-files 1 to 10' }).min(1, { error: 'Use --prompt and --max-files 1 to 10' }).max(2000, { error: 'Use --prompt and --max-files 1 to 10' }),
      maxFiles: z.number({ error: 'Use --prompt and --max-files 1 to 10' }).int({ error: 'Use --prompt and --max-files 1 to 10' })
        .min(1, { error: 'Use --prompt and --max-files 1 to 10' }).max(10, { error: 'Use --prompt and --max-files 1 to 10' }).default(5),
      mirrored: z.boolean().optional(),
      id: z.string().regex(/^[0-9a-f]{16}$/, { error: 'id must be a prompt id' }).optional(),
    }, { error: 'Expected agent UI input' }),
    run: async (bot, { prompt, maxFiles, threadId, mirrored, id: given, ...input }, signal) => {
      const sessionId = sessionOf(bot, { ...input, threadId })
      if (sessionId instanceof Error) return sessionId
      const id = given ?? crypto.randomBytes(8).toString('hex')
      const content = { prompt, maxFiles }
      if (mirrored) {
        void bot.features.agentUi.request({ sessionId, id, mirrored, content, signal: new AbortController().signal })
        return { shown: true as const }
      }
      const told = tellPeers(bot, 'upload-request', { sessionId, id, prompt, maxFiles, mirrored: true }, 15_000)
      const result = await bot.features.agentUi.request({ ...input, sessionId, id, content, signal })
      void told.then(() => fanOutToPeers(bot, 'choice.claim', { kind: 'upload', id, sessionId, label: 'paths' in result ? filesSent(result.paths.length) : WAITS_NO_MORE }))
      return result
    },
  }),
  login: route({
    input: z.object({
      provider: z.string({ error: 'Provider is required' }).min(1, { error: 'Provider is required' }),
      key: loginField,
      method: loginField,
      attempt: loginField,
      code: loginField,
      operation: loginField,
    }, { error: 'Expected login object' }),
    run: async (bot, input) => loginCli(bot, input),
  }),
  credential: route({
    input: z.object({
      id: z.string({ error: 'Invalid credential action' }).min(1, { error: 'Invalid credential action' }),
      operation: oneOf(['activate', 'remove', 'label'], 'Invalid credential action'),
      label: z.string({ error: 'Invalid credential action' }).optional(),
    }, { error: 'Expected login object' }),
    run: async (bot, input) => credential(bot, input),
  }),

  'channel.worktrees': route({
    input: z.object({ ...channelTarget, text: oneOf(['on', 'off'], invalidChannelValue) }, { error: 'Expected action arguments' }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      return setAutoWorktrees(bot, { channelId, enabled: input.text === 'on' })
    },
  }),
  'channel.agent': route({
    input: z.object({ ...channelTarget, agent: text('agent').optional(), clear: z.boolean().optional() }, { error: 'Expected action arguments' })
      .refine((input) => input.clear === true || input.agent !== undefined, { error: invalidChannelValue }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      if (input.clear || !input.agent) return clearChannel(bot, { channelId, table: 'agent' })
      const agent = input.agent
      const saved = await setChannelAgent(bot, { channelId, agent })
      if (saved instanceof Error) return saved
      return { agent }
    },
  }),
  'channel.model': route({
    input: z.object({ ...channelTarget, model: text('model').optional(), variant: text('variant').optional(), clear: z.boolean().optional() }, { error: 'Expected action arguments' })
      .refine((input) => input.clear === true || input.model !== undefined, { error: invalidChannelValue }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      if (input.clear || !input.model) return clearChannel(bot, { channelId, table: 'model' })
      const model = savedModel(input)
      if (model instanceof Error) return model
      const saved = await setChannelModel(bot, { channelId, model })
      if (saved instanceof Error) return saved
      return { model }
    },
  }),
  'global.model': route({
    input: z.object({ model: text('model').optional(), variant: text('variant').optional(), clear: z.boolean().optional() }, { error: 'Expected action arguments' })
      .refine((input) => input.clear === true || input.model !== undefined, { error: invalidChannelValue }),
    run: async (bot, input) => {
      if (input.clear || !input.model) return clearGlobalModel(bot)
      const model = savedModel(input)
      if (model instanceof Error) return model
      const saved = await setGlobalModel(bot, { model })
      if (saved instanceof Error) return saved
      return { model }
    },
  }),
  'channel.verbosity': route({
    input: z.object({ ...channelTarget, text: oneOf(['text', 'tools'], invalidChannelValue) }, { error: 'Expected action arguments' }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      const saved = await setVerbosity(bot, { channelId, verbosity: input.text })
      if (saved instanceof Error) return saved
      return { verbosity: input.text }
    },
  }),
  'worktree.list': route({
    input: z.object(channelTarget, { error: 'Expected action arguments' }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      return channelWorktrees(bot, { channelId })
    },
  }),
  'worktree.create': route({
    input: z.object({ ...channelTarget, name: text('name').optional(), baseBranch: text('baseBranch').optional() }, { error: 'Expected action arguments' }),
    run: async (bot, input) => {
      const channelId = await projectChannel(bot, input)
      if (channelId instanceof Error) return channelId
      return newWorktree(bot, { channelId, name: input.name, baseBranch: input.baseBranch, author: cliAuthor(bot) })
    },
  }),
  'worktree.remove': worktreeRoute('remove'),
  'worktree.merge': worktreeRoute('merge'),

  'session.resume': route({
    input: z.object({ sessionId: text('sessionId'), channelId: text('channelId').optional() }, { error: 'Expected action arguments' }),
    run: async (bot, input) => {
      const channelId = input.channelId ?? await channelForSession(bot, input.sessionId)
      if (channelId instanceof Error) return channelId
      return resume(bot, { channelId, sessionId: input.sessionId, author: cliAuthor(bot) })
    },
  }),
  'session.cwd': route({
    input: sessionInput({ directory: text('directory').optional() }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (target.btw && input.directory) return new ConfigError({ reason: BTW_ROOT_ACTION })
      const thread = await fetchConversation(bot, target.threadId)
      if (thread instanceof Error) return thread
      return sessionCwd(bot, { conversation: thread, directory: input.directory })
    },
  }),
  'session.wrote': route({
    input: z.object({ sessionId: text('sessionId'), to: text('to'), asker: text('asker').optional(), text: z.string(), quiet: z.boolean().optional(), mirrored: z.boolean().optional() }),
    run: async (bot, { mirrored, ...said }) => {
      bot.features.wayBack.wroteElsewhere(bot, said)
      if (!mirrored) await tellPeers(bot, 'session.wrote', { ...said, mirrored: true }, 3_000)
      return {}
    },
  }),
  'session.links': route({
    input: sessionInput({
      add: text('add').optional(),
      remove: text('remove').optional(),
      remoteThreadId: text('remoteThreadId').optional(),
      remoteMachine: text('remoteMachine').optional(),
      remoteTitle: text('remoteTitle').optional(),
    }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (input.add && (input.remoteThreadId || input.remoteMachine)) {
        const add = input.add.startsWith('ses_') ? input.add : null
        await linkRemote(bot, { sessionId: target.sessionId, remote: { sessionId: add, threadId: input.remoteThreadId ?? null, machine: input.remoteMachine ?? null, title: input.remoteTitle ?? null } })
        input = { ...input, add: undefined }
      }
      for (const [id, op] of [[input.add, 'add'], [input.remove, 'remove']] as const) {
        if (!id) continue
        const other = id.startsWith('thread:') ? id : await resolveLinkTarget(bot, id)
        if (!other) return new ConfigError({ reason: `Not a session ID or known Kimaki thread: ${id}` })
        const changed = op === 'add'
          ? await linkSessions(bot, { a: target.sessionId, b: other, source: 'manual' })
          : await unlinkSessions(bot, { a: target.sessionId, b: other })
        if (changed instanceof Error) return changed
      }
      const links = await listLinks(bot, target.sessionId)
      if (links instanceof Error) return links
      return { sessionId: target.sessionId, links: links.map((link) => ({ ...link, lastContactAt: link.lastContactAt.toISOString() })) }
    },
  }),
  'session.model': route({
    input: sessionInput({ model: text('model').optional(), variant: text('variant').optional() }),
    run: async (bot, input) => {
      const sessionId = sessionOf(bot, input)
      if (sessionId instanceof Error) return sessionId
      return sessionModel(bot, sessionId, input.model, input.variant)
    },
  }),
  'session.title': route({
    input: sessionText,
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const title = input.text
      const renamed = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: target.btw ?? target.sessionId, title }))
      if (renamed instanceof Error) return renamed
      // A btw shares the thread of its root: the thread keeps the root's name.
      if (target.btw) return { title }
      const thread = await fetchConversation(bot, target.threadId)
      if (thread instanceof Error) return thread
      // A coordinator channel keeps its project name.
      if (!thread.isThread()) return { title }
      if (copyOf(bot, thread.id) === 'own' && !runOurs(bot, thread.id)) return { title }
      const updated = await thread.setName(title.slice(0, 100)).catch((cause) => new DiscordError({ operation: 'rename thread', cause }))
      if (updated instanceof Error) return updated
      return { title }
    },
  }),
  'session.role': route({
    input: sessionInput({ text: text('text').optional(), clear: z.boolean().optional() }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (!input.clear && !input.text?.trim()) return new ConfigError({ reason: 'Give a role line, or --clear' })
      const role = input.clear ? null : input.text!.replace(/\s+/g, ' ').trim()
      saveRole(bot.dataDir, target.sessionId, role)
      if (!bot.hubGateway) return { threadId: target.threadId, roleLine: role }
      const result = await putThreadMeta(bot, target.threadId, { role_line: role })
      if (result instanceof Error) return result
      return { threadId: target.threadId, roleLine: (result as { role_line?: string | null } | null)?.role_line ?? null }
    },
  }),
  'agents.roles': route({ input: z.object({}).strict(), run: async (bot) => ({ roles: await hubRoles(bot) }) }),
  'agents.list': route({
    input: z.object({ all: z.boolean().optional() }).strict(),
    run: async (bot, input) => {
      const agents = await listAgents(bot, { all: input.all === true })
      return agents instanceof Error ? agents : { agents }
    },
  }),
  'hub.titles': route({
    input: z.object({ send: z.boolean().optional() }).strict(),
    run: async (bot, input) => {
      const found = await firstTitles(bot)
      if (found instanceof Error) return found
      const sent = input.send ? await sendFirstTitles(bot, found.titles) : null
      if (sent instanceof Error) return sent
      return { threads: found.titles.length, skipped: found.skipped, ...(sent ? { added: sent.added } : { dryRun: true, sample: found.titles.slice(0, 10) }) }
    },
  }),
  'session.archive': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const answer = await archiveThread(bot, target.threadId)
      if (!(answer instanceof Error)) fanOutToPeers(bot, 'session.archived', { sessionId: target.sessionId })
      return answer
    },
  }),
  'session.archived': route({
    input: z.object({ sessionId: text('sessionId') }),
    run: async (bot, { sessionId }) => {
      const threadId = bot.store.getState().sessionThreads[sessionId]
      return threadId ? archiveThread(bot, threadId) : { archived: false }
    },
  }),
  // Followers of a thread still in it (`kimaki session wait` output, coordinator.ts).
  'thread.readers': route({
    input: z.object({ threadId: text('threadId'), followers: z.array(text('followers'), { error: 'followers must be an array' }) }),
    run: async (bot, input) => threadReaders(bot, input),
  }),
  // `kimaki thread remove-user`: the user leaves the thread's sidebar, and its answers reach them
  // through the coordinator (`threadReaders` sees they left).
  'thread.remove-user': route({
    input: sessionInput({ userId: text('userId').transform((id) => id.replace(/[<@!>]/g, '')) }),
    run: async (bot, { userId, ...input }) => {
      const threadId = input.threadId ?? (input.sessionId ? bot.store.getState().sessionThreads[input.sessionId] : undefined)
      if (!threadId) return new ConfigError({ reason: 'No local session. Pass a thread ID, thread URL or session ID.' })
      const thread = await fetchConversation(bot, threadId)
      if (thread instanceof Error) return thread
      if (!thread.isThread()) return new ConfigError({ reason: 'Only threads have members to remove' })
      const removed = await thread.members.remove(userId).catch((cause) => new DiscordError({ operation: `remove ${userId} from thread ${threadId}`, cause }))
      if (removed instanceof Error) return removed
      return { threadId, userId, removed: true }
    },
  }),
  'session.abort': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (target.btw) {
        const interrupted = await interrupt(bot, target.btw)
        if (interrupted instanceof Error) return interrupted
        return { cleared: [] }
      }
      return cleared(bot, target.threadId, true, await abort(bot, { threadId: target.threadId }))
    },
  }),
  'session.compact': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      // Queued, so an agent compacting its own session finishes its turn first.
      const sessionID = input.sessionId ?? target.sessionId
      const compaction = await oc(bot, 'session.compact', (client) => client.session.compact({ sessionID, delivery: 'queue' }))
      if (compaction instanceof Error) return compaction
      return { sessionId: sessionID, queued: true }
    },
  }),
  'session.fork': route({
    input: sessionInput({ before: text('before').optional(), name: text('name').optional() }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const thread = await fetchConversation(bot, target.threadId)
      if (thread instanceof Error) return thread
      // A child session ID forks that child, not the root.
      return fork(bot, { source: thread, sessionId: input.sessionId ?? target.sessionId, before: input.before, name: input.name, author: cliAuthor(bot) })
    },
  }),
  'session.command': route({
    input: sessionInput({ text: text('text'), queue: z.boolean().optional() }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      return sendTo(bot, target, `/${input.text}${input.queue ? ' . queue' : ''}`)
    },
  }),
  'session.shell': route({
    input: sessionText,
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (target.btw) return new ConfigError({ reason: BTW_ROOT_ACTION })
      const started = shell(bot, { ...target, command: input.text })
      if (started instanceof Error) return started
      return { started: true }
    },
  }),
  'session.btw': route({
    input: sessionText,
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      return sendTo(bot, target, `${input.text}. btw`)
    },
  }),
  'queue.add': route({
    input: sessionText,
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      return sendTo(bot, target, `${input.text}. queue`)
    },
  }),
  'queue.list': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: target.sessionId }))
      if (inbox instanceof Error) return inbox
      return inbox.filter((item) => item.delivery === 'queue')
    },
  }),
  'queue.remove': route({
    input: sessionInput({ inboxId: text('inboxId') }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const removed = await cancelQueuedPrompt(bot, { threadId: target.threadId, inboxID: input.inboxId })
      if (removed instanceof Error) return removed
      return { removed: true }
    },
  }),
  'queue.read': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      const result = await handOver(bot, { threadId: target.threadId, after: 0 })
      if (result instanceof Error) return result
      const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: target.sessionId }))
      if (inbox instanceof Error) return inbox
      return { ...result, waiting: inbox.flatMap((item) => (item.type === 'user' && item.delivery === 'queue' ? promptParts(item) : [])).length }
    },
  }),
  'queue.merge': route({
    input: sessionInput({ auto: z.boolean().optional() }),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      if (input.auto !== undefined) bot.features.queueMerge.setAuto(bot, target.threadId, input.auto)
      if (input.auto === false) return { merged: 0, auto: false }
      const result = await bot.features.queueMerge.merge(bot, target.threadId)
      if (result instanceof Error) return result
      return { merged: result.merged, auto: bot.features.queueMerge.isAuto(bot, target.threadId) }
    },
  }),
  'queue.clear': route({
    input: sessionInput({}),
    run: async (bot, input) => {
      const target = localSession(bot, input)
      if (target instanceof Error) return target
      return cleared(bot, target.threadId, false, await clearQueue(bot, { threadId: target.threadId }))
    },
  }),
  'queue.back': route({
    input: z.object({ id: text('id') }),
    run: async (bot, input) => {
      const sent = await putBack(bot, input.id)
      if (sent instanceof Error) return sent
      return sent > 0 ? { sent } : new ConfigError({ reason: 'Nothing is kept under this id: it was sent again already, or a day has passed' })
    },
  }),
}

export type LockRoutes = typeof lockRoutes
export type LockRouteName = keyof LockRoutes
export type LockRouteInput<N extends LockRouteName> = z.input<LockRoutes[N]['input']>
// What the bot answers; it crossed JSON, so Dates and undefined values do not survive.
export type LockRouteOutput<N extends LockRouteName> = Exclude<Awaited<ReturnType<LockRoutes[N]['run']>>, Error>

function isLockRouteName(name: string): name is LockRouteName {
  return Object.hasOwn(lockRoutes, name)
}

// The lock server's one handler: `route` is the path after /kimaki/.
export async function runLockRoute(bot: Bot, { route: name, input, signal }: { route: string; input: unknown; signal: AbortSignal }) {
  if (!isLockRouteName(name)) return new ConfigError({ reason: `Unknown bot action: ${name}` })
  return lockRoutes[name].handle(bot, input, signal)
}
