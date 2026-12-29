// Sessions and their threads: the only module that creates session threads
// and binds sessions to them (spec 27.2). New sessions, /resume, /fork,
// /fork-subagent, `. fork` threads, `. btw` sessions, the session marker and the instructions entry.

import { createLocationLists, type LocationLists } from './location-lists.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SessionMetadata } from '@opencode/client'
import { API } from '@discordjs/core/http-only'
import { ChannelType, DiscordAPIError, RESTJSONErrorCodes, type PublicThreadChannel, type TextChannel } from 'discord.js'
import * as orm from 'drizzle-orm'

import {
  cliContext,
  globalModel,
  oc,
  parseModel,
  projectChannelOf,
  projectOf,
  readMarker,
  rootSession,
  routeText,
  sessionDirectory,
  workingDirectory,
  textChannel,
  type Author,
  type Bot,
  type Conversation,
  type ModelChoice,
  type PromptFile,
  withMarker,
} from './bot.ts'
import { noteWorkerStarted } from './coordinator.ts'
import { copyOf, runsShown, titleShown, untitled } from './discord-copy.ts'
import { ConfigError, DbError, DiscordError, OpenCodeError, OpenCodeUnavailableError } from './errors.ts'
import { asSubtext, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import { hubHasFriendJobs } from './friend-jobs.ts'
import { isPeerMarker } from './mirror.ts'
import { createLogger } from './logger.ts'
import type { OpenCodeClient, OpencodeEndpoint } from './opencode-server.ts'
import { arrived, logPrompt, prompt, runInSession, type Sender } from './prompt.ts'
import { boundChannel } from './bound-channels.ts'
import { replaceProjectChannel } from './project.ts'
import { discordMessageId, formatEcho, formatEchoReply } from './queue.ts'
import type { VoiceNote } from './voice-note.ts'
import type { Route } from './routes.ts'
import * as schema from './schema.ts'
import { disabledSkillRules } from './builtin-skills.ts'
import { isLent } from './lent-list.ts'
import { recordPromptLinks, withoutSource } from './session-links.ts'
import { transcriptsDir } from './session-events.ts'
import { baseInstructions, INSTRUCTION_KEY, type ScheduledRun } from './system-prompt.ts'
import { createWorktree, isLinkedWorktree, resolveWorkingDirectory } from './worktrees.ts'
import { JOB_INSTRUCTIONS } from './jobs.ts'
import { PLUGIN_NAME, SESSION_MARK } from './edition.ts'

const logger = createLogger('SESSIONS')

type PermissionRules = NonNullable<NonNullable<Parameters<OpenCodeClient['session']['create']>[0]>['permissions']>

// `. fork`: the first prompt of a fork in a new thread.
export function forkPrompt({
  text,
  parentSessionId,
  sourceThreadId,
  sessionId,
  threadId,
}: {
  text: string
  parentSessionId: string
  sourceThreadId: string
  sessionId: string
  threadId: string
}): string {
  return [
    'The user forked this session into a new thread for the request below. The original session keeps working on its own task.',
    'Do NOT continue or resume the previous task. Only do what the request below asks.',
    '',
    `Parent session: ${parentSessionId} (thread <#${sourceThreadId}>)`,
    'Do NOT send messages to the parent session unless the user explicitly asks you to.',
    // The instructions entry is copied from the parent (prompt cache); these IDs win.
    `This fork has its own IDs: OpenCode session ${sessionId}, Discord thread ${threadId}.`,
    '',
    text,
  ].join('\n')
}

// `. btw`: the first prompt of a fork that answers in the same conversation.
export function btwPrompt({ text, parentSessionId, sessionId }: { text: string; parentSessionId: string; sessionId: string }): string {
  return [
    'The user asked a side question while the main session keeps working. This forked session only answers it.',
    'Do NOT continue, resume, or reference the previous task. Answer the question below, short and direct.',
    `Your answer shows in the same Discord thread, as a reply to the question. The main session (${parentSessionId}) does not see it.`,
    'Do NOT send messages to the main session unless the user explicitly asks you to.',
    // The instructions entry is copied from the parent (prompt cache): the thread is the same, the session is not.
    `This fork has its own OpenCode session ID: ${sessionId}. Use it where a Kimaki command takes a session.`,
    '',
    text,
  ].join('\n')
}

// Project channel, project directory and current cwd of a conversation's root session.
export async function conversationProject(bot: Bot, conversation: Conversation) {
  const channelId = projectChannelOf(conversation)
  if (!channelId) return new DiscordError({ operation: `find the channel of conversation ${conversation.id}` })
  const row = await projectOf(bot, channelId)
  if (row instanceof Error) return row
  if (!row) return new DiscordError({ operation: `find the project of channel ${channelId}` })
  const sessionId = rootSession(bot, conversation.id)
  if (sessionId instanceof Error) return sessionId
  const directory = await workingDirectory(bot, { sessionId, projectDirectory: row.directory })
  if (directory instanceof Error) return directory
  return { channelId, projectDirectory: row.directory, directory }
}

// OpenCode no longer has the session: its data was reset (a container without a
// persistent volume) or the session was deleted. Every call for it fails.
export function isSessionGone(error: Error): boolean {
  return error instanceof OpenCodeError && error.cause instanceof Error && error.cause.name === 'SessionNotFoundError'
}

// The conversation of a gone session continues in a new session bound in its place.
// The new session gets the old transcript path, so it can read the earlier messages.
export async function replaceGoneSession(
  bot: Bot,
  { conversation, sessionId, route, author }: { conversation: Conversation; sessionId: string; route: Route; author: Author },
): Promise<Error | string> {
  const channelId = projectChannelOf(conversation)
  if (!channelId) return new DiscordError({ operation: `find the channel of conversation ${conversation.id}` })
  const defaults = await bot.db.query.channel_directories
    .findFirst({ where: { channel_id: channelId }, with: { channel_model: true, channel_agent: true } })
    .catch((cause) => new DbError({ operation: 'read channel defaults', cause }))
  if (defaults instanceof Error) return defaults
  if (!defaults) return new ConfigError({ reason: 'This channel is not configured with a project directory' })
  const channel = await textChannel(bot, channelId)
  if (channel instanceof Error) return channel
  const directory = defaults.directory
  const plugin = await bot.features.waitForPlugin(directory)
  if (plugin instanceof Error) return plugin
  const coordinator = conversation.id === channelId
  // The coordinator keeps its agent and model: a worker's `kimaki send --agent` names the worker's agent.
  const selection = coordinator && route.kind === 'steer' ? { kind: 'steer' as const, text: route.text } : route
  const chosen = await agentAndModel(bot, { defaults, route: selection, directory })
  if (chosen instanceof Error) return chosen
  const session = await oc(bot, 'session.create', (client) =>
    client.session.create({
      title: coordinator ? `coordinator: ${channel.name}` : conversation.name,
      location: { directory },
      ...(chosen.model && { model: chosen.model }),
      ...(chosen.agent && { agent: chosen.agent }),
      permissions: disabledSkillRules(bot.disabledSkills),
      metadata: { [SESSION_MARK]: { threadId: conversation.id, channelId, source: 'discord', ...(bot.warmupTimers && { warmup: bot.warmupTimers }), ...cliContext(bot) } },
    }),
  )
  if (session instanceof Error) return session
  bot.analytics.track('session_created', { has_worktree: false, source: 'discord' })
  const instructions = await putInstructions(bot, { sessionId: session.id, conversation, channel, directory, userId: author.id })
  if (instructions instanceof Error) return instructions
  const transcript = path.join(transcriptsDir({ dataDir: bot.dataDir }), `${sessionId}.md`)
  if (fs.existsSync(transcript)) {
    const text = [
      `<previous-session id="${sessionId}">`,
      `This conversation had an earlier OpenCode session that no longer exists. Its transcript is ${transcript}. Read it when the user refers to earlier messages or work.`,
      '</previous-session>',
    ].join('\n')
    const noted = await oc(bot, 'session.synthetic', (client) =>
      client.session.synthetic({ sessionID: session.id, text, description: 'previous session transcript', metadata: { source: 'kimaki-previous-session', sessionID: sessionId }, resume: false }),
    )
    if (noted instanceof Error) return noted
  }
  const rebound = await bot.db
    .update(schema.thread_sessions)
    .set({ session_id: session.id })
    .where(orm.eq(schema.thread_sessions.thread_id, conversation.id))
    .catch((cause) => new DbError({ operation: 'update thread_sessions', cause }))
  if (rebound instanceof Error) return rebound
  bot.eventLoop.unbind(conversation.id)
  await bot.eventLoop.bind({ threadId: conversation.id, sessionId: session.id, channelId, directory, isNew: true })
  bot.effects.run(conversation.id, [{ type: 'send', text: asSubtext(`Session ${sessionId} no longer exists in OpenCode. Continuing in a new session.`) }], new Set())
  logger.warn(`session ${sessionId} of conversation ${conversation.id} is gone from OpenCode, replaced by ${session.id}`)
  return session.id
}

// /cwd and `kimaki session cwd`: show the cwd, or move the session to a
// project subfolder or linked worktree.
export async function sessionCwd(bot: Bot, { conversation, directory }: { conversation: Conversation; directory?: string }) {
  const project = await conversationProject(bot, conversation)
  if (project instanceof Error) return project
  if (!directory) return { directory: project.directory }
  const destination = await resolveWorkingDirectory({
    projectDirectory: project.projectDirectory,
    candidate: path.resolve(project.directory, directory),
  })
  if (destination instanceof Error) return destination
  const plugin = await bot.features.waitForPlugin(destination)
  if (plugin instanceof Error) return plugin
  const sessionId = rootSession(bot, conversation.id)
  if (sessionId instanceof Error) return sessionId
  const moved = await oc(bot, 'session.move', (client) => client.session.move({ sessionID: sessionId, directory: destination, delivery: 'steer' }))
  if (moved instanceof Error) return moved
  return { requestedDirectory: destination }
}

async function bindThread(
  bot: Bot,
  { threadId, sessionId, channelId, directory, isNew }: { threadId: string; sessionId: string; channelId: string; directory: string; isNew: boolean },
): Promise<DbError | void> {
  const inserted = await bot.db
    .insert(schema.thread_sessions)
    .values({ thread_id: threadId, session_id: sessionId, source: 'kimaki' })
    .catch((cause) => new DbError({ operation: 'insert thread_sessions', cause }))
  if (inserted instanceof Error) return inserted
  await bot.eventLoop.bind({ threadId, sessionId, channelId, directory, isNew })
  logger.log(`session ${sessionId} bound to thread ${threadId}`)
}

// A cold (or evicted) location answers agent/command/skill.list with an empty
// catalog until its plugins activate. model.default waits for that activation
// (server/src/handlers/model.ts awaitPlugins, OpenCode 2.0.29+); integration.list
// stopped waiting in 2.2.7.
// TODO: drop this once agent/command/skill.list wait too. https://github.com/anomalyco/opencode/issues/51282
export async function catalogReady(bot: Pick<Bot, 'opencode'>, directory: string) {
  const ready = await oc(bot, 'model.default', (client) => client.model.default({ location: { directory } }))
  if (ready instanceof Error) return ready
}

export async function defaultModel(bot: Pick<Bot, 'opencode'>, directory: string) {
  const found = await oc(bot, 'model.default', (client) => client.model.default({ location: { directory } }))
  if (found instanceof Error) return found
  if (!isLent(found.data)) return found.data ?? null
  const [models, sessions] = await Promise.all([
    oc(bot, 'model.list', (client) => client.model.list({ location: { directory } })),
    oc(bot, 'session.list', (client) => client.session.list({ limit: 100, order: 'desc' })),
  ])
  if (models instanceof Error) return models
  const own = models.data.filter((model) => model.enabled && !isLent(model))
  const used = sessions instanceof Error ? [] : sessions.data.flatMap(({ model }) => own.filter((one) => one.providerID === model?.providerID && one.id === model.id))
  return used[0] ?? own[0] ?? null
}

// Agents a session may switch to (not subagents, not hidden ones). OpenCode lists
// its default agent (`default_agent`, else build) first: core/src/agent.ts `list`.
export async function primaryAgents(bot: Pick<Bot, 'opencode'>, directory: string) {
  const ready = await catalogReady(bot, directory)
  if (ready instanceof Error) return ready
  const agents = await oc(bot, 'agent.list', (client) => client.agent.list({ location: { directory } }))
  if (agents instanceof Error) return agents
  return agents.data.filter((agent) => agent.mode !== 'subagent' && !agent.hidden)
}

const agentLists = new WeakMap<object, LocationLists<Exclude<Awaited<ReturnType<typeof primaryAgents>>, Error>[number]>>()
export function listedAgents(bot: Pick<Bot, 'opencode'>, directory: string) {
  let lists = agentLists.get(bot)
  if (!lists) agentLists.set(bot, (lists = createLocationLists((dir) => primaryAgents(bot, dir))))
  return lists(directory)
}

// What a new session of the channel starts with: its project folder, and the channel agent or OpenCode's default agent.
export async function channelDefaults(bot: Pick<Bot, 'db' | 'opencode'>, channelId: string) {
  const row = await bot.db.query.channel_directories
    .findFirst({ where: { channel_id: channelId }, with: { channel_agent: true } })
    .catch((cause) => new DbError({ operation: 'read channel defaults', cause }))
  if (row instanceof Error) return row
  if (!row) return null
  if (row.channel_agent) return { projectDirectory: row.directory, defaultAgent: row.channel_agent.agent_name }
  const agents = await primaryAgents(bot, row.directory)
  if (agents instanceof Error) return agents
  return { projectDirectory: row.directory, defaultAgent: agents[0]?.id ?? null }
}

export async function agentSelection(bot: Bot, { directory, agent }: { directory: string; agent: string }) {
  const agents = await primaryAgents(bot, directory)
  if (agents instanceof Error) return agents
  const selected = agents.find((candidate) => candidate.id.toLowerCase() === agent.toLowerCase() || candidate.name.toLowerCase() === agent.toLowerCase())
  if (!selected) return new ConfigError({ reason: `Agent \`${agent}\` is not available in this project. Use /agent to select one.` })
  const model: ModelChoice | null = selected.model ? { ...selected.model, variant: selected.model.variant ?? null } : null
  return { agent: selected.id, model }
}

const modelLists = new WeakMap<object, LocationLists<EnabledModel>>()
type EnabledModel = Exclude<Awaited<ReturnType<typeof loadEnabledModels>>, Error>[number]

export function enabledModels(bot: Pick<Bot, 'opencode'>, directory: string) {
  let lists = modelLists.get(bot.opencode)
  if (!lists) modelLists.set(bot.opencode, (lists = createLocationLists((dir) => loadEnabledModels(bot, dir), { machineWide: true })))
  return lists(directory)
}

const shownProviders = new WeakMap<object, Map<string, string[]>>()

export function lentChanged(bot: Pick<Bot, 'opencode'>, provider: string | null) {
  modelLists.delete(bot.opencode)
  const shown = shownProviders.get(bot.opencode)
  for (const [directory, providers] of shown ?? []) shown!.set(directory, [...providers.filter((providerID) => !isLent({ providerID })), ...(provider ? [provider] : [])])
}

async function loadEnabledModels(bot: Pick<Bot, 'opencode'>, directory: string) {
  const location = { directory }
  const load = () =>
    Promise.all([
      oc(bot, 'model.list', (client) => client.model.list({ location })),
      oc(bot, 'provider.list', (client) => client.provider.list({ location })),
    ])
  let [models, providers] = await load()
  const before = shownProviders.get(bot.opencode)?.get(directory)
  const providersOf = (list: typeof models) => (list instanceof Error ? [] : [...new Set(list.data.map((model) => model.providerID))].sort())
  let last: string | null = null
  for (let attempt = 0; attempt < 5 && !(models instanceof Error); attempt++) {
    const now = providersOf(models)
    const listed = providers, named = listed instanceof Error || now.every((id) => listed.data.some((provider) => provider.id === id))
    if (now.length > 0 && named && (before ? before.every((id) => now.includes(id)) : now.join() === last)) break
    last = now.join()
    await sleep(300)
    ;[models, providers] = await load()
  }
  if (!(models instanceof Error) && models.data.length > 0) {
    if (!shownProviders.has(bot.opencode)) shownProviders.set(bot.opencode, new Map())
    shownProviders.get(bot.opencode)!.set(directory, providersOf(models))
  }
  if (models instanceof Error) return models
  if (providers instanceof Error) return providers
  const names = new Map(providers.data.map((provider) => [provider.id, provider.name]))
  return models.data
    .filter((model) => model.enabled)
    .map((model) => ({ ...model, providerName: names.get(model.providerID) ?? model.providerID }))
}

// The error lists the model's thinking levels, so the caller can pick a valid one.
export function checkVariant(
  info: { providerID: string; id: string; variants: ReadonlyArray<{ id: string }> },
  variant: string,
): ConfigError | ModelChoice {
  if (!info.variants.some((candidate) => candidate.id === variant)) {
    const known = info.variants.map((candidate) => `\`${candidate.id}\``).join(', ') || 'none'
    return new ConfigError({ reason: `\`${info.providerID}/${info.id}\` has no thinking level \`${variant}\`. Available: ${known}` })
  }
  return { providerID: info.providerID, id: info.id, variant }
}

// The model OpenCode runs a session without its own model on: its agent's model, else the
// default model (SessionRunnerModel.select in OpenCode 2.4). `agent` null: OpenCode's default agent.
async function agentOrDefaultModel(bot: Pick<Bot, 'opencode'>, { directory, agent }: { directory: string; agent: string | null }) {
  const agents = await primaryAgents(bot, directory)
  if (agents instanceof Error) return agents
  const selected = agent ? agents.find((candidate) => candidate.id === agent) : agents[0]
  if (selected?.model) return selected.model
  return defaultModel(bot, directory)
}

// `model` with thinking level `variant` (`kimaki send --variant`). No model: the one the session's `agent` runs on.
export async function withVariant(
  bot: Pick<Bot, 'opencode'>,
  { directory, model, agent, variant }: { directory: string; model: { providerID: string; id: string } | null; agent: string | null; variant: string },
): Promise<Error | ModelChoice> {
  const [models, base] = await Promise.all([enabledModels(bot, directory), model ?? agentOrDefaultModel(bot, { directory, agent })])
  if (models instanceof Error) return models
  if (base instanceof Error) return base
  if (!base) return new ConfigError({ reason: 'No model configured. Pass --model provider/model or set one with /model.' })
  const info = models.find((candidate) => candidate.providerID === base.providerID && candidate.id === base.id)
  if (!info) return new ConfigError({ reason: `Model \`${base.providerID}/${base.id}\` is not available in this project. Run \`opencode models\` to list the models.` })
  return checkVariant(info, variant)
}

// From the next step of the session.
export async function switchModel(bot: Bot, { sessionId, model }: { sessionId: string; model: ModelChoice }) {
  const choice = { providerID: model.providerID, id: model.id, ...(model.variant && { variant: model.variant }) }
  const result = await oc(bot, 'session.switchModel', (client) => client.session.switchModel({ sessionID: sessionId, model: choice }))
  if (result instanceof Error) return result
}

// OpenCode switches the agent and model separately, including the configured variant.
export async function switchAgent(
  bot: Bot,
  {
    sessionId,
    directory,
    agent,
    model,
    reselect = false,
  }: {
    sessionId: string
    directory: string
    agent: string
    model?: ModelChoice | null
    // An explicit agent pick by the user (/agent, /<agent>-agent): apply the agent's model even when unchanged.
    reselect?: boolean
  },
) {
  const selected = await agentSelection(bot, { directory, agent })
  if (selected instanceof Error) return selected
  // naming the session's current agent again (agents pass --agent <current_agent>
  // on every send) keeps the model the session runs on, e.g. one set with /model.
  if (!model && !reselect) {
    const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
    if (!(info instanceof Error) && info.agent === selected.agent) return { ...selected, model: null }
  }
  const choice = model ?? selected.model
  if (choice) {
    const switched = await switchModel(bot, { sessionId, model: choice })
    if (switched instanceof Error) return switched
  }
  const switched = await oc(bot, 'session.switchAgent', (client) => client.session.switchAgent({ sessionID: sessionId, agent: selected.agent }))
  if (switched instanceof Error) return switched
  return { ...selected, model: choice }
}

// The one durable system instruction of a session (spec 5.4).
async function putInstructions(
  bot: Bot,
  {
    sessionId,
    conversation,
    channel,
    directory,
    userId,
    parentSessionId = null,
    scheduledTask = null,
  }: {
    sessionId: string
    conversation: Conversation
    channel: TextChannel
    directory: string
    userId: string
    parentSessionId?: string | null
    scheduledTask?: ScheduledRun | null
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  // The agent list is optional prompt context: a failure must not strand the conversation.
  const [found, worktree] = await Promise.all([primaryAgents(bot, directory), isLinkedWorktree(directory)])
  if (found instanceof Error) logger.warn(`agent list for instructions failed`, found)
  // The ID is what switchAgent and session.create take.
  const agents = found instanceof Error ? [] : found.map((agent) => ({ name: agent.id, description: agent.description ?? '' }))
  const value = baseInstructions({
    sessionId,
    threadId: conversation.id,
    channelId: channel.id,
    guildId: channel.guildId,
    userId,
    dataDir: bot.dataDir,
    channelTopic: channel.topic,
    agents,
    parentSessionId,
    scheduledTask,
    // Derived from where the session lives, never from bindings that can be stale.
    coordinator: conversation.id === channel.id,
    worktree,
    onHub: !!bot.hubGateway,
    friends: hubHasFriendJobs(bot),
    disabled: bot.disabledPrompt,
  })
  const put = await oc(bot, 'instructions.entry.put', (client) =>
    client.session.instructions.entry.put({ sessionID: sessionId, key: INSTRUCTION_KEY, value: `${value}\n\n${JOB_INSTRUCTIONS}` }),
  )
  if (put instanceof Error) return put
}

const AWAY_MS = 8 * 60_000

export type PluginWait = (directory: string, waiting?: () => void) => Promise<ConfigError | OpenCodeUnavailableError | OpenCodeError | void>

function waitingForPlugin(conversation: Conversation) {
  void conversation.send({ content: '-# OpenCode is starting. Your message is queued and will run automatically.', allowedMentions: { parse: [] } }).catch((error:Error)=>logger.warn('plugin wait notice',error))
}

function folderGone(directory: string): ConfigError | undefined {
  if (fs.existsSync(directory)) return
  const shown = directory.startsWith(os.homedir() + path.sep) ? `~${directory.slice(os.homedir().length)}` : directory
  return new ConfigError({ reason: `The project folder is missing: ${shown}. Bring it back there, then send your message again.` })
}

export function createPluginWait(bot: Pick<Bot, 'opencode'>): PluginWait {
  return async (directory, waiting) => {
    const location = { directory }
    const deadline = Date.now() + 180_000
    const timer = waiting ? setTimeout(waiting,10_000) : undefined
    using notice = { [Symbol.dispose]() { clearTimeout(timer) } }
    let delay = 200
    let awaySince: number | null = null
    const comesBack = async (error: OpenCodeUnavailableError | OpenCodeError) => {
      const away = !bot.opencode.connected || (error instanceof OpenCodeError && error.cause instanceof Error && Reflect.get(error.cause, 'reason') === 'Transport')
      awaySince ??= Date.now()
      if (!waiting || !away || Date.now() - awaySince > AWAY_MS) return false
      await sleep(1_000)
      return true
    }
    while (waiting || Date.now() < deadline) {
      const endpoint = bot.opencode.endpoint
      if (!endpoint) {
        const error = new OpenCodeUnavailableError({ reason: 'not connected' })
        if (await comesBack(error)) continue
        return error
      }
      // The integration catalog waits for activations OpenCode already started; plugin.list does not.
      const activated = await endpoint.client.integration.list({ location })
        .catch((cause) => new OpenCodeError({ operation: 'integration.list', cause }))
      if (activated instanceof Error) {
        if (await comesBack(activated)) continue
        return folderGone(directory) ?? activated
      }
      const plugins = await endpoint.client.plugin.list({ location })
        .catch((cause) => new OpenCodeError({ operation: 'plugin.list', cause }))
      if (plugins instanceof Error) {
        if (await comesBack(plugins)) continue
        return plugins
      }
      awaySince = null
      if (bot.opencode.endpoint !== endpoint) continue
      if (plugins.data.some((plugin) => plugin.id === PLUGIN_NAME && plugin.state.status === 'active')) return
      // A plugin that fails to load has no ID: find the shim directory by its path.
      const failed = plugins.data.find((plugin) => plugin.source.type === 'local' && path.basename(plugin.source.path) === PLUGIN_NAME)
      if (failed?.state.status === 'failed') {
        return new ConfigError({reason:'The Kimaki plugin failed to load. Your message did not run. Check the OpenCode log before retrying.'})
      }
      await sleep(delay)
      delay = Math.min(2_000,delay * 2)
    }
    return new ConfigError({
      reason: `Kimaki plugin is not active in OpenCode for ${directory}. Kimaki writes it to <OpenCode config dir>/plugins/${PLUGIN_NAME}/ on start; check \`opencode plugin list\` and the OpenCode logs`,
    })
  }
}

export async function ensureSessionMarker(
  bot: Bot,
  {
    sessionId,
    conversation,
    channelId,
    directory,
    userId,
  }: {
    sessionId: string
    conversation: Conversation
    channelId: string
    directory: string
    userId: string
  },
): Promise<ConfigError | OpenCodeUnavailableError | OpenCodeError | DiscordError | void> {
  const plugin = await bot.features.waitForPlugin(directory,()=>waitingForPlugin(conversation))
  if (plugin instanceof Error) return plugin
  const info = await oc(bot, `get session ${sessionId}`, (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  const marker = readMarker(info.metadata)
  if (marker?.own && marker.dataDir === bot.dataDir && marker.lockPort === bot.lockPort) return
  if (isPeerMarker(bot, marker)) return
  // Instructions first: the marker means "set up", so a failure here is retried on the next input.
  if (!marker) {
    logger.log(`adopting legacy session ${sessionId} of conversation ${conversation.id}`)
    const channel = await textChannel(bot, channelId)
    if (channel instanceof Error) return channel
    const instructions = await putInstructions(bot, { sessionId, conversation, channel, directory, userId })
    if (instructions instanceof Error) return instructions
  }
  const kimaki = { ...marker?.fields, source: 'discord', ...cliContext(bot), threadId: conversation.id, channelId }
  const updated = await oc(bot, 'session.update', (client) =>
    client.session.update({ sessionID: sessionId, metadata: withMarker(bot, info.metadata, kimaki) }),
  )
  if (updated instanceof Error) return updated
}

// Running sessions of an older bot run point at its lock port; their agent
// can call `kimaki` before the next user input (ensureSessionMarker).
export async function refreshCliContext(bot: Bot) {
  const active = await oc(bot, 'session.active', (client) => client.session.active())
  if (active instanceof Error) return active
  const { sessionThreads } = bot.store.getState()
  for (const sessionId of Object.keys(active).filter((id) => sessionThreads[id])) {
    const info = await oc(bot, 'get bound session', (client) => client.session.get({ sessionID: sessionId }))
    if (info instanceof Error) {
      logger.warn(info)
      continue
    }
    const marker = readMarker(info.metadata)
    if (!marker) continue
    if (marker.own && marker.dataDir === bot.dataDir && marker.lockPort === bot.lockPort) continue
    if (isPeerMarker(bot, marker)) continue
    const metadata = withMarker(bot, info.metadata, { ...marker.fields, ...cliContext(bot) })
    const result = await oc(bot, 'refresh Kimaki CLI context', (client) => client.session.update({ sessionID: sessionId, metadata }))
    if (result instanceof Error) return result
  }
}

// `kimaki send --thread --user` added users to an existing thread: record them in the marker, so the
// coordinator knows they read the thread (coordinator.ts).
export async function addFollowers(bot: Bot, { sessionId, userIds }: { sessionId: string; userIds: readonly string[] }) {
  const info = await oc(bot, 'get session for followers', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  const marker = readMarker(info.metadata)
  if (!marker) return
  const followers = [...new Set([...marker.followers, ...userIds])].filter((id) => id !== bot.discord.user?.id)
  if (followers.length === marker.followers.length) return
  const metadata = withMarker(bot, info.metadata, { ...marker.fields, followers })
  const result = await oc(bot, 'add followers', (client) => client.session.update({ sessionID: sessionId, metadata }))
  if (result instanceof Error) return result
}

type ChannelDefaults = {
  channel_model?: { model_id: string; variant: string | null } | null
  channel_agent?: { agent_name: string } | null
}

// Agent and model of a new session: an agent the input asked for, else the
// channel agent; the model from the input, that agent, the channel, the global default.
// `variant` sets the thinking level of that model (OpenCode's default model when none is set).
async function agentAndModel(
  bot: Bot,
  { defaults, route, directory, explicitModel, variant }: { defaults: ChannelDefaults | undefined; route: Route; directory: string; explicitModel?: ModelChoice; variant?: string },
) {
  const requestedAgent = (route.kind === 'steer' && route.agent) || defaults?.channel_agent?.agent_name
  const selected = requestedAgent ? await agentSelection(bot, { directory, agent: requestedAgent }) : null
  if (selected instanceof Error) return selected
  const agentModel = route.kind === 'steer' && route.agent ? selected?.model : null
  const global = await globalModel(bot)
  if (global instanceof Error) return global
  const picked = explicitModel ?? agentModel ?? parseModel(defaults?.channel_model?.model_id, defaults?.channel_model?.variant) ?? selected?.model ?? global
  const choice = variant ? await withVariant(bot, { directory, model: picked, agent: selected?.agent ?? null, variant }) : picked
  if (choice instanceof Error) return choice
  const own = !choice && bot.features.lent.any() ? await agentOrDefaultModel(bot, { directory, agent: selected?.agent ?? null }) : choice
  if (own instanceof Error) return own
  if (!own && bot.features.lent.any()) return new ConfigError({ reason: 'Only a model lent by a friend is there, and that one is used only when you choose it. Pick one with /model.' })
  const model = own
    ? { providerID: own.providerID, id: own.id, ...('variant' in own && own.variant && { variant: own.variant }) }
    : undefined
  return { model, agent: selected?.agent }
}

async function threadLeft(bot: Bot, messageId: string): Promise<PublicThreadChannel | null> {
  const thread = await bot.discord.channels.fetch(messageId).catch(() => null)
  if (thread?.type !== ChannelType.PublicThread || thread.ownerId !== bot.discord.user?.id) return null
  const bound = await bot.db.query.thread_sessions.findFirst({ where: { thread_id: messageId } }).catch(() => true)
  return bound ? null : (thread as PublicThreadChannel)
}

export async function startSession(
  bot: Bot,
  {
    channelId,
    directory: requestedDirectory,
    route,
    author,
    members = [],
    messageId,
    startMessageId = messageId,
    showInput = startMessageId === null,
    threadName: explicitName,
    files: requestedFiles = [],
    voiceNote,
    model: explicitModel,
    variant,
    permissions,
    parentSessionId,
    sender,
    task,
    worktree,
    baseBranch,
    run = true,
    onThreadCreated,
    prepareInput,
  }: {
    channelId: string
    directory: string
    // The first input: a prompt, a shell command or an OpenCode command.
    route: Exclude<Route, { kind: 'btw' | 'fork' | 'new-session' | 'queue' }>
    author: Author
    // More Discord users to add to the thread, next to the author (`kimaki send --user`).
    members?: readonly string[]
    // The Discord message this input came from; it keys the prompt id.
    messageId: string
    // The thread starts from this message; null for a thread without one.
    startMessageId?: string | null
    // Post the input as the first thread message: the start message does not
    // show it (voice message, or no start message).
    showInput?: boolean
    // Default: the input text, flattened and cut to 80 chars.
    threadName?: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    // Overrides the channel model for this session.
    model?: ModelChoice
    // Thinking level of the session's model, checked against the model (`kimaki send --variant`).
    variant?: string
    permissions?: PermissionRules
    parentSessionId?: string
    sender?: Sender
    // A scheduled run (scheduler.ts): marks the session as started by this task.
    task?: ScheduledRun
    // undefined uses the channel default; false explicitly reuses an existing cwd.
    worktree?: string | false
    baseBranch?: string
    // false: only set up the thread (/new-worktree, /new-session without a prompt), no first input.
    run?: boolean
    onThreadCreated?: (threadId: string) => void
    prepareInput?: () => Promise<Error | { directory: string; files: readonly PromptFile[] }>
  },
): Promise<Error | { threadId: string; sessionId: string }> {
  const defaults = await bot.db.query.channel_directories
    .findFirst({ where: { channel_id: channelId }, with: { channel_model: true, channel_agent: true, channel_worktree: true } })
    .catch((cause) => new DbError({ operation: 'read channel defaults', cause }))
  if (defaults instanceof Error) return defaults
  const text = routeText(route)
  const channelWorktrees = defaults?.channel_worktree ? defaults.channel_worktree.enabled === 1 : bot.autoWorktrees
  const useWorktree = typeof worktree === 'string' || (worktree !== false && channelWorktrees)
  const words = withoutSource(text)
  const textSlug = words.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'session'
  const slug = typeof worktree === 'string' && worktree ? worktree : `${textSlug}-${crypto.randomBytes(4).toString('hex')}`
  const threadName = explicitName ?? (useWorktree ? slug : words.replace(/\s+/g, ' ').slice(0, 80) || 'Kimaki session')
  const followers = [...new Set([author.id, ...members])].filter((id) => id !== bot.discord.user?.id)

  const bound = startMessageId ? bot.store.getState().roots[startMessageId] : undefined
  if (bound && startMessageId === messageId && route.kind === 'steer') {
    const there = await arrived(bot, { sessionId: bound, messageId })
    const sent = there === null
      ? await prompt(bot, { sessionId: bound, threadId: messageId, threadName, author, messageId, files: requestedFiles, voiceNote, sender, text: route.text, delivery: 'steer' })
      : there
    return sent instanceof Error ? sent : { threadId: messageId, sessionId: bound }
  }

  // The thread shows in Discord while the checkout, plugin, agent and model are resolved.
  const creating = (async () => {
    const channel = await textChannel(bot, channelId)
    if (channel instanceof Error) return channel
    const thread = await channel.threads
      .create({ name: threadName, autoArchiveDuration: 1440, ...(startMessageId && { startMessage: startMessageId }) })
      .catch(async (cause) => (startMessageId && (await threadLeft(bot, startMessageId))) || new DiscordError({ operation: 'create thread', cause }))
    if (thread instanceof Error) return thread
    // Discord only adds the thread creator (the bot); users must be added to see it in the sidebar.
    // Not awaited: the session does not need them, and each add is a Discord round trip.
    for (const id of followers) void thread.members.add(id).catch((e: Error) => logger.warn(`add member ${id}`, e))
    return { channel, thread }
  })()
  const setup = (async () => {
    const input = prepareInput ? await prepareInput() : { directory: requestedDirectory, files: requestedFiles }
    if (input instanceof Error) return input
    if (run) logPrompt({ route, author, target: `new session in channel ${channelId}`, files: input.files })
    const checkout = useWorktree
      ? await createWorktree({ projectDirectory: defaults?.directory ?? input.directory, dataDir: bot.dataDir, name: slug, baseBranch })
      : null
    if (checkout instanceof Error) return checkout
    const directory = checkout?.directory ?? input.directory
    const plugin = await bot.features.waitForPlugin(directory,()=>{
      void creating.then(created=>{ if (!(created instanceof Error)) waitingForPlugin(created.thread) })
    })
    if (plugin instanceof Error) return plugin
    const chosen = await agentAndModel(bot, { defaults, route, directory, explicitModel, variant })
    if (chosen instanceof Error) return chosen
    return { checkout, directory, files: input.files, ...chosen }
  })()
  const created = await creating
  if (created instanceof Error) return created
  const { channel, thread } = created
  using hold = bot.features.ingress.holdThread(bot, thread.id)
  onThreadCreated?.(thread.id)
  const initialized = await setup
  if (initialized instanceof Error) {
    await thread.delete('session setup failed').catch(() => undefined)
    return initialized
  }
  const { checkout, directory, files, model, agent } = initialized

  const kimaki = {
    threadId: thread.id,
    channelId,
    source: task ? 'task' : 'discord',
    ...(task && { taskId: task.id, task }),
    ...(bot.warmupTimers && { warmup: bot.warmupTimers }),
    ...cliContext(bot),
    ...(parentSessionId && { parentSessionId }),
    ...(followers.length > 0 && { followers }),
  }
  const session = await oc(bot, 'session.create', (client) =>
    client.session.create({
      title: threadName,
      location: { directory },
      ...(model && { model }),
      ...(agent && { agent }),
      permissions: [...disabledSkillRules(bot.disabledSkills), ...(permissions ?? [])],
      metadata: { [SESSION_MARK]: kimaki },
    }),
  )
  if (session instanceof Error) return session
  bot.analytics.track('session_created', { has_worktree: Boolean(checkout), source: 'discord' })

  const instructions = await putInstructions(bot, {
    sessionId: session.id,
    conversation: thread,
    channel,
    directory,
    userId: author.id,
    parentSessionId,
    scheduledTask: task ?? null,
  })
  if (instructions instanceof Error) return instructions

  const binding = await bindThread(bot, { threadId: thread.id, sessionId: session.id, channelId, directory, isNew: true })
  if (binding instanceof Error) return binding
  await recordPromptLinks(bot, { sessionId: session.id, text, senderSessionId: sender?.sessionId, parentSessionId })
  if (!run) {
    const ready = checkout ? [`Worktree ready: \`${directory}\``, `Branch: \`${checkout.branch ?? 'detached'}\``] : []
    const posted = await thread
      .send({
        content: [...ready, 'Send a message to start working.'].map(asSubtext).join('\n'),
        allowedMentions: { parse: [] },
        flags: SILENT_MESSAGE_FLAGS,
      })
      .catch((cause) => new DiscordError({ operation: 'post worktree ready', cause }))
    if (posted instanceof Error) return posted
    return { threadId: thread.id, sessionId: session.id }
  }
  if (showInput) {
    const names = files.map((file) => file.name).join(', ')
    const shown = names ? `${text}\nFiles: ${names}` : text
    // Through the thread's effect queue, so the prompt does not wait for Discord,
    // the echo comes before the session output and a long prompt is split.
    bot.effects.run(thread.id, [{ type: 'send', text: formatEcho({ username: author.username, text: shown }), echo: true }], new Set())
  }

  const base = { sessionId: session.id, threadId: thread.id, threadName, author, messageId, files, voiceNote, sender }
  // A new session has no run, question or permission to cancel: prompt directly instead of steer().
  const sent = route.kind === 'steer'
    ? await prompt(bot, { ...base, text: route.text, delivery: 'steer' })
    : await runInSession(bot, { ...base, directory, route })
  if (sent instanceof Error) return sent
  void noteWorkerStarted(bot, { sender, sessionId: session.id, threadId: thread.id, title: threadName })
  return { threadId: thread.id, sessionId: session.id }
}

// The first message of a coordinator channel: one long session that lives in the
// channel itself, bound like a thread with the channel ID as its conversation.
export async function startCoordinator(
  bot: Bot,
  {
    channel,
    route,
    author,
    messageId,
    files = [],
    voiceNote,
  }: {
    channel: TextChannel
    route: Exclude<Route, { kind: 'btw' | 'fork' | 'new-session' | 'queue' }>
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
  },
): Promise<Error | { threadId: string; sessionId: string }> {
  logPrompt({ route, author, target: `new coordinator in channel ${channel.id}`, files })
  const defaults = await bot.db.query.channel_directories
    .findFirst({ where: { channel_id: channel.id }, with: { channel_model: true, channel_agent: true } })
    .catch((cause) => new DbError({ operation: 'read channel defaults', cause }))
  if (defaults instanceof Error) return defaults
  if (!defaults) return new ConfigError({ reason: 'This channel is not configured with a project directory' })
  const directory = defaults.directory
  const plugin = await bot.features.waitForPlugin(directory,()=>waitingForPlugin(channel))
  if (plugin instanceof Error) return plugin
  const chosen = await agentAndModel(bot, { defaults, route, directory })
  if (chosen instanceof Error) return chosen
  const title = `coordinator: ${channel.name}`
  const session = await oc(bot, 'session.create', (client) =>
    client.session.create({
      title,
      location: { directory },
      ...(chosen.model && { model: chosen.model }),
      ...(chosen.agent && { agent: chosen.agent }),
      permissions: disabledSkillRules(bot.disabledSkills),
      metadata: { [SESSION_MARK]: { threadId: channel.id, channelId: channel.id, source: 'discord', ...(bot.warmupTimers && { warmup: bot.warmupTimers }), ...cliContext(bot) } },
    }),
  )
  if (session instanceof Error) return session
  bot.analytics.track('session_created', { has_worktree: false, source: 'discord' })
  const instructions = await putInstructions(bot, { sessionId: session.id, conversation: channel, channel, directory, userId: author.id })
  if (instructions instanceof Error) return instructions
  const bound = await bindThread(bot, { threadId: channel.id, sessionId: session.id, channelId: channel.id, directory, isNew: true })
  if (bound instanceof Error) return bound
  const sent = await runInSession(bot, {
    sessionId: session.id,
    threadId: channel.id,
    threadName: channel.name,
    directory,
    route,
    author,
    messageId,
    files,
    voiceNote,
  })
  if (sent instanceof Error) return sent
  return { threadId: channel.id, sessionId: session.id }
}

// /reset-coordinator: the channel forgets its coordinator. The next message starts a fresh
// one; the old session stays in OpenCode for /resume.
export async function endCoordinator(bot: Bot, channelId: string): Promise<DbError | void> {
  const deleted = await bot.db
    .delete(schema.thread_sessions)
    .where(orm.eq(schema.thread_sessions.thread_id, channelId))
    .catch((cause) => new DbError({ operation: 'delete coordinator binding', cause }))
  if (deleted instanceof Error) return deleted
  bot.eventLoop.unbind(channelId)
}

// --- Sessions that get a new thread: /resume, /fork, /fork-subagent, `. fork`.

// Binds an existing session to a new thread. Order matters:
//
//   thread + intro ─▶ metadata + instructions (new IDs) ─▶ history
//     ─▶ one DB batch: old bindings out, new one in ─▶ routing + replay (same tick)
//     ─▶ hydrate what it runs and waits on now
//
// Nothing routes to the thread before the replay, so live output follows
// it. A failure before the binding deletes the new thread (and calls
// `discard`), leaving any old binding untouched.
async function adoptSession(
  bot: Bot,
  {
    channel,
    session,
    threadName,
    intro,
    note,
    author,
    parentSessionId = null,
    scheduledTask = null,
    ours: whole = null,
    discard,
  }: {
    channel: TextChannel
    session: { id: string; metadata?: SessionMetadata; permissions?: PermissionRules; location: { directory: string } }
    threadName: string
    intro: string
    note: string
    author: Author
    // Explicit `kimaki send --parent-session` of a resumed session; never a fork's OpenCode parent.
    parentSessionId?: string | null
    // A resumed task session keeps its task; a fork is a new user session.
    scheduledTask?: ScheduledRun | null
    ours?: boolean | null
    // Cleanup of a session created only for this thread (a fork).
    discard?: () => Promise<void>
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | DiscordError | DbError | { threadId: string; sessionId: string }> {
  const sessionId = session.id
  const thread = await channel.threads
    .create({ name: threadName.replace(/\s+/g, ' ').slice(0, 100), autoArchiveDuration: 1440 })
    .catch((cause) => new DiscordError({ operation: 'create thread', cause }))
  if (thread instanceof Error) return thread

  const prepared = await (async () => {
    const posted = await thread
      .send({ content: intro.slice(0, 2_000), allowedMentions: { parse: [] }, flags: SILENT_MESSAGE_FLAGS })
      .catch((cause) => new DiscordError({ operation: 'send intro', cause }))
    if (posted instanceof Error) return posted
    // Merge: other metadata stays. Task fields stay only for a resumed task session.
    const { task: _task, taskId: _taskId, ...rest } = readMarker(session.metadata)?.fields ?? {}
    const marker = scheduledTask ? { ...rest, taskId: scheduledTask.id, task: scheduledTask } : rest
    const kimaki = { ...marker, source: scheduledTask ? 'task' : 'discord', ...cliContext(bot), threadId: thread.id, channelId: channel.id }
    // The session keeps its own rules; disabled skills it does not deny yet come first, so its rules still win.
    const rules = session.permissions ?? []
    const missing = disabledSkillRules(bot.disabledSkills).filter((skill) => !rules.some((rule) => rule.action === skill.action && rule.resource === skill.resource))
    const permissions = [...missing, ...rules]
    const marked = await oc(bot, 'session.update', (client) =>
      client.session.update({ sessionID: sessionId, metadata: withMarker(bot, session.metadata, kimaki), permissions }),
    )
    if (marked instanceof Error) return marked
    const instructions = await putInstructions(bot, {
      sessionId,
      conversation: thread,
      channel,
      directory: session.location.directory,
      userId: author.id,
      parentSessionId,
      scheduledTask,
    })
    if (instructions instanceof Error) return instructions
    const messages = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, order: 'desc', limit: 100 }))
    if (messages instanceof Error) return messages
    // One thread per session: older threads of this session stop following it.
    const moved = await bot.db
      .batch([
        bot.db
          .delete(schema.thread_sessions)
          .where(orm.eq(schema.thread_sessions.session_id, sessionId))
          .returning({ threadId: schema.thread_sessions.thread_id }),
        bot.db.insert(schema.thread_sessions).values({ thread_id: thread.id, session_id: sessionId, source: 'kimaki' }),
      ])
      .catch((cause) => new DbError({ operation: 'move thread_sessions', cause }))
    if (moved instanceof Error) return moved
    const all = [...messages.data].reverse()
    const ours = copyOf(bot, channel.id) !== 'own' ? null : whole === null ? await runsShown(bot, { sessionId, threadId: null, messages: all }) : all.map(() => whole)
    const history = ours ? all.filter((_message, index) => ours[index]) : all
    return { history, rest: all.some((message, index) => message.type === 'assistant' && ours?.[index] === false), previous: moved[0].map((row) => row.threadId) }
  })()
  if (prepared instanceof Error) {
    await thread.delete('session adoption failed').catch(() => undefined)
    await discard?.()
    return prepared
  }

  for (const previousThread of prepared.previous) bot.eventLoop.unbind(previousThread)
  await bot.eventLoop.bind({
    threadId: thread.id,
    sessionId,
    channelId: channel.id,
    directory: session.location.directory,
    isNew: false,
    first: [{ type: 'kimaki.replay', messages: prepared.history, note: prepared.rest ? `${asSubtext('The rest of this conversation is in Vocorum only: the Discord copy is turned off.')}\n${note}` : note }],
  })
  logger.log(`session ${sessionId} bound to thread ${thread.id}`)
  await thread.members.add(author.id).catch((e: Error) => logger.warn(`add member`, e))
  const hydrated = await bot.eventLoop.syncThread(thread.id)
  if (hydrated instanceof Error) logger.warn(`hydrate ${thread.id}`, hydrated)
  return { threadId: thread.id, sessionId }
}

// The project channel whose directory holds this session.
export async function channelForSession(bot: Bot, sessionId: string) {
  const directory = await sessionDirectory(bot, sessionId)
  if (directory instanceof Error) return directory
  return channelForDirectory(bot, directory)
}

export async function channelForDirectory(bot: Bot, directory: string) {
  const projects = await bot.db.query.channel_directories
    .findMany({ orderBy: () => orm.sql`rowid` })
    .catch((cause) => new DbError({ operation: 'read channel_directories', cause }))
  if (projects instanceof Error) return projects
  const live = await firstLive(bot, await projectsHolding(projects, directory))
  if (live instanceof Error) return live
  return live?.channel_id ?? new ConfigError({ reason: `No project channel for ${directory}. Pass --channel.` })
}

export async function projectsHolding<T extends { directory: string }>(projects: readonly T[], directory: string): Promise<T[]> {
  const matches = await Promise.all(
    projects.map(async (row) => !(await resolveWorkingDirectory({ projectDirectory: row.directory, candidate: directory }) instanceof Error)),
  )
  return projects.filter((_, index) => matches[index]).sort((a, b) => b.directory.length - a.directory.length)
}

export async function projectAt(bot: Bot, directory: string) {
  const rows = await bot.db.query.channel_directories
    .findMany({ where: { directory: path.resolve(directory) }, orderBy: () => orm.sql`rowid` })
    .catch((cause) => new DbError({ operation: 'read channel_directories', cause }))
  return rows instanceof Error ? rows : firstLive(bot, rows)
}

async function firstLive<T extends Parameters<typeof liveProject>[1]>(bot: Bot, projects: readonly T[]) {
  for (const project of projects) {
    const live = await liveProject(bot, project)
    if (live instanceof Error && isGone(live) && boundChannel(bot.dataDir, project.channel_id)) continue
    return live
  }
  return null
}

const isGone = (error: Error) => error.cause instanceof DiscordAPIError && error.cause.code === RESTJSONErrorCodes.UnknownChannel

// A project row with a channel that still exists in Discord. A text channel the
// user deleted gets a new one for the same directory, and the row moves to it.
export async function liveProject<T extends { channel_id: string; directory: string; channel_type: string; guild_id: string | null }>(
  bot: Bot,
  project: T,
): Promise<DbError | DiscordError | T> {
  const fetched = await bot.discord.channels
    .fetch(project.channel_id)
    .catch((cause) => new DiscordError({ operation: `fetch channel ${project.channel_id}`, cause }))
  if (!(fetched instanceof Error)) return project
  if (!isGone(fetched) || boundChannel(bot.dataDir, project.channel_id) || project.channel_type !== 'text' || !project.guild_id) return fetched
  const replaced = await replaceProjectChannel({
    api: new API(bot.discord.rest),
    db: bot.db,
    guildId: project.guild_id,
    channelId: project.channel_id,
    directory: project.directory,
    machine: bot.machine,
  })
  if (replaced instanceof Error) return replaced
  const old = project.channel_id
  const moved = <V>(record: Readonly<Record<string, V>>) =>
    Object.fromEntries(Object.entries(record).map(([id, value]) => [id === old ? replaced.channelId : id, value]))
  bot.store.setState((state) => ({ verbosity: moved(state.verbosity), coordinator: moved(state.coordinator) }))
  logger.log(`channel ${old} of ${project.directory} was deleted; replaced by ${replaced.channelId}`)
  return { ...project, channel_id: replaced.channelId }
}

// Binds an existing session of the channel's project to a new thread.
export async function resume(bot: Bot, { channelId, sessionId, author }: { channelId: string; sessionId: string; author: Author }) {
  const [channel, project] = await Promise.all([textChannel(bot, channelId), projectOf(bot, channelId)])
  if (channel instanceof Error) return channel
  if (project instanceof Error) return project
  if (!project) return new ConfigError({ reason: 'This channel is not configured with a project directory' })
  if (bot.store.getState().btws[sessionId]) {
    return new ConfigError({ reason: 'This is a btw session: reply to one of its messages to continue it, or end a reply with `. fork` to move it to a new thread.' })
  }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  if (await resolveWorkingDirectory({ projectDirectory: project.directory, candidate: info.location.directory }) instanceof Error) {
    return new ConfigError({
      reason: `This session belongs to a different project or worktree: \`${info.location.directory}\`. Run \`/resume\` in the channel for that directory.`,
    })
  }
  const ours = await titleShown(bot, channel.id, info)
  const title = ours ? info.title ?? 'Untitled' : untitled(info.time.updated)
  const marker = readMarker(info.metadata)
  const adopted = await adoptSession(bot, {
    channel,
    session: info,
    parentSessionId: marker?.parentSessionId ?? null,
    scheduledTask: marker?.task ?? null,
    threadName: `Resume: ${title}`,
    intro: asSubtext(`Resumed session **${title.replace(/\s+/g, ' ')}**, created <t:${Math.floor(info.time.created / 1_000)}:f>`),
    note: asSubtext('Session resumed. You can now continue the conversation by sending messages in this thread.'),
    author,
    ours: info.parentID ? ours : null,
  })
  if (adopted instanceof Error) return adopted
  return { ...adopted, title }
}

// Forks the thread's session (or one of its subagent sessions) into a new
// thread. `before`: a user message ID; the fork ends right before it.
export async function fork(
  bot: Bot,
  {
    source,
    sessionId,
    before,
    subagent,
    name,
    author,
    worktree,
  }: {
    source: Conversation
    sessionId: string
    before?: string
    // Thread name; default is OpenCode's fork title.
    name?: string
    // Set when forking a subagent session: its agent and task.
    subagent?: { agent: string; description: string }
    author: Author
    // Move the fork into a new worktree (/new-worktree in a thread).
    worktree?: { name: string; baseBranch?: string }
  },
) {
  const root = rootSession(bot, source.id)
  if (root instanceof Error) return root
  const child = sessionId === root ? null : await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (child instanceof Error) return child
  if (child) {
    if (child.parentID !== root) {
      return new ConfigError({ reason: "This session is not the thread's root or a direct subagent. Run /fork or /fork-subagent in the session's own thread." })
    }
  }
  const project = await conversationProject(bot, source)
  if (project instanceof Error) return project
  const channel = await textChannel(bot, project.channelId)
  if (channel instanceof Error) return channel
  const forked = await oc(bot, 'session.fork', (client) => client.session.fork({ sessionID: sessionId, ...(before && { before }) }))
  if (forked instanceof Error) return forked
  const discard = async () => {
    const removed = await oc(bot, 'session.remove', (client) => client.session.remove({ sessionID: forked.id }))
    if (removed instanceof Error) logger.warn(`discard fork ${forked.id}`, removed)
  }
  const relocated = await (async () => {
    if (!worktree) return forked
    const checkout = await createWorktree({
      projectDirectory: project.projectDirectory,
      dataDir: bot.dataDir,
      name: worktree.name,
      baseBranch: worktree.baseBranch,
    })
    if (checkout instanceof Error) return checkout
    const plugin = await bot.features.waitForPlugin(checkout.directory)
    if (plugin instanceof Error) return plugin
    const moved = await oc(bot, 'move worktree fork', (client) => client.session.move({ sessionID: forked.id, directory: checkout.directory }))
    if (moved instanceof Error) return moved
    const waited = await oc(bot, 'wait for worktree fork move', (client) => client.session.wait({ sessionID: forked.id }))
    if (waited instanceof Error) return waited
    const info = await oc(bot, 'confirm worktree fork directory', (client) => client.session.get({ sessionID: forked.id }))
    if (info instanceof Error) return info
    if (info.location.directory !== checkout.directory) {
      return new ConfigError({ reason: `Session did not move to ${checkout.directory}. No new thread was bound.` })
    }
    return info
  })()
  if (relocated instanceof Error) {
    await discard()
    return relocated
  }
  const ours = await titleShown(bot, channel.id, child ?? { id: sessionId, time: forked.time })
  const task = ours ? subagent?.description : untitled((child ?? forked).time.created)
  const intro = (subagent
    ? [
        `Forked subagent session \`${forked.id}\` from \`${sessionId}\``,
        `Agent: \`${subagent.agent}\` ⋅ Task: ${(task || 'No description').replace(/\s+/g, ' ')}`,
      ]
    : [`Forked session \`${forked.id}\` from <#${source.id}> (\`${sessionId}\`)`]
  ).map(asSubtext).join('\n')
  return adoptSession(bot, {
    channel,
    session: relocated,
    discard,
    // OpenCode titles forks "<title> (fork #1)".
    threadName: name ?? (ours ? forked.title || `Fork: ${task || source.name}` : untitled(forked.time.created)),
    ours: child && ours,
    intro,
    note: asSubtext('You can now continue the conversation from this point.'),
    author,
  })
}

// `. fork`: fork the whole session (the root, or a btw the user replied to) into a
// new "fork:" thread with a prompt. The source keeps running. The fork inherits
// messages, agent, model and instructions, so its prompt cache is warm.
export async function forkWithPrompt(
  bot: Bot,
  {
    source,
    sessionId: sourceSessionId,
    text,
    author,
    messageId,
    files = [],
    voiceNote,
    agent,
    model,
    parentSessionId,
    sender,
  }: {
    source: Conversation
    // The session to fork: the conversation's root, or one of its btws.
    sessionId: string
    text: string
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    // Another agent for the fork (voice message, `kimaki send --agent`); default keeps the source agent.
    agent?: string
    // `kimaki send --model/--variant` with `. fork`: only the fork switches, the source keeps its model.
    model?: ModelChoice | null
    // Explicit `kimaki send --parent-session`, recorded in the fork's marker.
    parentSessionId?: string
    sender?: Sender
  },
): Promise<ConfigError | OpenCodeUnavailableError | OpenCodeError | DiscordError | DbError | { threadId: string; sessionId: string }> {
  logPrompt({ route: { kind: 'fork', text }, author, target: `fork of ${sourceSessionId}`, files })
  const project = await conversationProject(bot, source)
  if (project instanceof Error) return project
  // Check the agent before creating anything, so an unknown name leaves no half set up thread.
  if (agent) {
    const selected = await agentSelection(bot, { directory: project.directory, agent })
    if (selected instanceof Error) return selected
  }
  const channel = await textChannel(bot, project.channelId)
  if (channel instanceof Error) return channel

  const [forked, thread] = await Promise.all([
    oc(bot, 'session.fork', (client) => client.session.fork({ sessionID: sourceSessionId })),
    channel.threads
      .create({ name: `fork: ${text.replace(/\s+/g, ' ')}`.slice(0, 100), autoArchiveDuration: 1440 })
      .catch((cause) => new DiscordError({ operation: 'create fork thread', cause })),
  ])
  // Either side failed: remove the other so nothing is left half set up.
  if (forked instanceof Error) {
    if (!(thread instanceof Error)) await thread.delete('fork failed').catch(() => undefined)
    return forked
  }
  if (thread instanceof Error) {
    const removed = await oc(bot, 'session.remove', (client) => client.session.remove({ sessionID: forked.id }))
    if (removed instanceof Error) logger.warn(`discard fork ${forked.id}`, removed)
    return thread
  }

  const followers = author.id === bot.discord.user?.id ? [] : [author.id]
  const kimaki = {
    threadId: thread.id,
    channelId: project.channelId,
    source: 'discord',
    ...cliContext(bot),
    ...(parentSessionId && { parentSessionId }),
    ...(followers.length > 0 && { followers }),
  }
  const fromCoordinator = !source.isThread()
  // A fork of a btw must not keep its `btw` marker field: the new marker replaces the copied one.
  const marked = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: forked.id, title: thread.name, metadata: { [SESSION_MARK]: kimaki } }))
  if (marked instanceof Error) return marked
  // A fork of a thread keeps its copied instructions (prompt cache); a fork of a coordinator gets thread
  // ones. The plugin makes it a worker (plugin/coordinator.ts).
  if (fromCoordinator) {
    const instructions = await putInstructions(bot, { sessionId: forked.id, conversation: thread, channel, directory: project.directory, userId: author.id, parentSessionId: sourceSessionId })
    if (instructions instanceof Error) return instructions
  }
  const bound = await bindThread(bot, {
    threadId: thread.id,
    sessionId: forked.id,
    channelId: project.channelId,
    directory: project.directory,
    isNew: false,
  })
  if (bound instanceof Error) return bound
  for (const id of followers) await thread.members.add(id).catch((e: Error) => logger.warn(`add fork member`, e))
  const intro = await thread
    .send({
      content: `${asSubtext(`Reusing context from <#${source.id}>`)}\n${formatEchoReply({ username: author.username, text })}`.slice(0, 2_000),
      allowedMentions: { parse: [] },
      flags: SILENT_MESSAGE_FLAGS,
    })
    .catch((cause) => new DiscordError({ operation: 'send fork intro', cause }))
  if (intro instanceof Error) return intro
  const switched = await switchForkModel(bot, { sessionId: forked.id, directory: project.directory, agent, model })
  if (switched instanceof Error) return switched

  const sent = await prompt(bot, {
    sessionId: forked.id,
    threadId: thread.id,
    threadName: thread.name,
    text: forkPrompt({ text, parentSessionId: sourceSessionId, sourceThreadId: source.id, sessionId: forked.id, threadId: thread.id }),
    said: text,
    author,
    messageId,
    delivery: 'steer',
    files,
    voiceNote,
    sender,
  })
  if (sent instanceof Error) return sent
  void noteWorkerStarted(bot, { sender, sessionId: forked.id, threadId: thread.id, title: thread.name })
  return { threadId: thread.id, sessionId: forked.id }
}

// The agent or model a fork asked for; without either it keeps the source's.
async function switchForkModel(
  bot: Bot,
  { sessionId, directory, agent, model }: { sessionId: string; directory: string; agent?: string; model?: ModelChoice | null },
) {
  if (agent) {
    const switched = await switchAgent(bot, { sessionId, directory, agent, model })
    if (switched instanceof Error) return switched
    return
  }
  if (model) return switchModel(bot, { sessionId, model })
}

// `. btw` and /btw: fork the session (the root, or a btw the user replied to) to answer
// one side question in the same conversation, as Discord replies to the question
// (thread-reducer.ts). The source keeps running. No new thread: the fork's copied
// instructions name the right thread, so its prompt cache stays warm. A Discord reply
// to one of its messages continues it (btw_messages).
export async function askBtw(
  bot: Bot,
  {
    source,
    sessionId: sourceSessionId,
    text,
    author,
    messageId,
    files = [],
    voiceNote,
    agent,
    model,
    parentSessionId,
    sender,
    echo,
  }: {
    source: Conversation
    // The session to fork: the conversation's root, or one of its btws.
    sessionId: string
    text: string
    author: Author
    // The question's Discord message (or the /btw reply): the answer replies to it.
    messageId: string
    files?: readonly PromptFile[]
    voiceNote?: VoiceNote
    // Another agent for the btw (/btw agent option, voice message); default keeps the source agent.
    agent?: string
    model?: ModelChoice | null
    parentSessionId?: string
    sender?: Sender
    // Shown before the answer when no Discord message holds the question (`kimaki send`).
    echo?: string
  },
): Promise<ConfigError | OpenCodeUnavailableError | OpenCodeError | DiscordError | DbError | { threadId: string; sessionId: string }> {
  logPrompt({ route: { kind: 'btw', text }, author, target: `btw of ${sourceSessionId} in ${source.id}`, files })
  const project = await conversationProject(bot, source)
  if (project instanceof Error) return project
  if (agent) {
    const selected = await agentSelection(bot, { directory: project.directory, agent })
    if (selected instanceof Error) return selected
  }
  const forked = await oc(bot, 'session.fork', (client) => client.session.fork({ sessionID: sourceSessionId }))
  if (forked instanceof Error) return forked
  const stored = await (async () => {
    // The fork copied the source's marker: followers and parent stay, a routine's task does not.
    const { task: _task, taskId: _taskId, ...fields } = readMarker(forked.metadata)?.fields ?? {}
    const kimaki = {
      ...fields,
      source: 'discord',
      ...cliContext(bot),
      threadId: source.id,
      channelId: project.channelId,
      // The plugin gives it no coordinator role, keep-alives or compaction (plugin/coordinator.ts).
      btw: true,
      ...(parentSessionId && { parentSessionId }),
    }
    const title = `btw: ${text.replace(/\s+/g, ' ')}`.slice(0, 100)
    const marked = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: forked.id, title, metadata: withMarker(bot, forked.metadata, kimaki) }))
    if (marked instanceof Error) return marked
    const inserted = await bot.db
      .insert(schema.btw_sessions)
      .values({ session_id: forked.id, thread_id: source.id })
      .catch((cause) => new DbError({ operation: 'insert btw_sessions', cause }))
    if (inserted instanceof Error) return inserted
  })()
  if (stored instanceof Error) {
    const removed = await oc(bot, 'session.remove', (client) => client.session.remove({ sessionID: forked.id }))
    if (removed instanceof Error) logger.warn(`discard btw ${forked.id}`, removed)
    return stored
  }
  bot.eventLoop.bindBtw({ threadId: source.id, sessionId: forked.id })
  logger.log(`btw session ${forked.id} bound to ${source.id}`)
  const question = discordMessageId(messageId)
  const recorded = question ? await recordBtwMessage(bot, { messageId: question, sessionId: forked.id }) : undefined
  if (recorded instanceof Error) return recorded
  const switched = await switchForkModel(bot, { sessionId: forked.id, directory: project.directory, agent, model })
  if (switched instanceof Error) return switched
  const sent = await prompt(bot, {
    sessionId: forked.id,
    threadId: source.id,
    threadName: source.name,
    text: btwPrompt({ text, parentSessionId: sourceSessionId, sessionId: forked.id }),
    said: text,
    author,
    messageId,
    delivery: 'steer',
    files,
    voiceNote,
    sender,
    echo,
  })
  if (sent instanceof Error) return sent
  return { threadId: source.id, sessionId: forked.id }
}

export async function recordBtwMessage(bot: Pick<Bot, 'db'>, { messageId, sessionId }: { messageId: string; sessionId: string }): Promise<DbError | void> {
  const inserted = await bot.db
    .insert(schema.btw_messages)
    .values({ message_id: messageId, session_id: sessionId })
    .onConflictDoNothing()
    .catch((cause) => new DbError({ operation: 'insert btw_messages', cause }))
  if (inserted instanceof Error) return inserted
}

// The btw session a Discord reply continues: the replied message belongs to a btw of this conversation.
export async function btwOfReply(bot: Pick<Bot, 'db'>, { messageId, conversationId }: { messageId: string; conversationId: string }): Promise<DbError | string | null> {
  const row = await bot.db.query.btw_messages
    .findFirst({ where: { message_id: messageId }, with: { session: true } })
    .catch((cause) => new DbError({ operation: 'read btw_messages', cause }))
  if (row instanceof Error) return row
  return row?.session?.thread_id === conversationId ? row.session_id : null
}
