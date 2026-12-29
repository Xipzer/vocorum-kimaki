// Bot wiring. Order: lock port (bound by the caller) -> SQLite (migrate) -> OpenCode service and
// Discord login in parallel. Returns a handle so tests can drive the bot
// in-process and stop it cleanly.

import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js'
import * as errore from 'errore'
import { Agent } from 'undici'

import { createAgentUi, resumePresses } from './agent-ui.ts'
import type { Analytics } from './analytics.ts'
import { HUB_TEXT_LIMIT, oc, type Bot, type WarmupTimers } from './bot.ts'
import type { PromptSection } from './builtin-skills.ts'
import { registerChannelSort, SORT_CHANNELS_DELAY_MS } from './channel-sort.ts'
import { openDb } from './db.ts'
import { createEffectsRunner } from './effects.ts'
import { DiscordError } from './errors.ts'
import { createEventLoop, type RunEnded } from './event-loop.ts'
import { firstPlan } from './first-plan.ts'
import { createIngress } from './ingress.ts'
import { runLockRoute } from './lock-routes.ts'
import { installShim, type LockServer } from './lock-server.ts'
import { hubBaseUrl, syncHubIcons } from './hub-icons.ts'
import { adoptPeerSession, mirrorPrompt, syncPeerChannels, watchHubStatus, watchRoutines, watchRenames } from './mirror.ts'
import { watchDiscordMessages } from './discord-follow.ts'
import { addPresenceIntent, dropPresenceIntent, watchPresences } from './discord-presence.ts'
import type { ThreadEvent } from './thread-reducer.ts'
import { createLoginResume, type LoginResume } from './login-resume.ts'
import { createLogger } from './logger.ts'
import { createCoordinatorNotes } from './coordinator.ts'
import { installPluginShim, watchOpencode, type OpencodeEndpoint } from './opencode-server.ts'
import { countUserProjects, defaultMachineName } from './project.ts'
import { retryRefused } from './refused-retry.ts'
import { recoverQueue } from './queue-plan.ts'
import { loadPeerBindings } from './peer-bindings.ts'
import { closeJournal } from './delivery-store.ts'
import { askedBefore, createQueueLines } from './queue-lines.ts'
import { hubSender } from './hub-sender.ts'
import { createOutbox, outboxSent } from './hub-outbox.ts'
import { singleCreates } from './single-create.ts'
import { mentionLinks } from './mention-links.ts'
import { createScheduler, systemClock, type Clock } from './scheduler.ts'
import { createEventRecorder, syncSessionTranscript } from './session-events.ts'
import { confirmsWorkspace } from './workspace-steps.ts'
import { freeCutShort } from './mirror-choice.ts'
import { heldForTurns } from './briefing-turns.ts'
import { createWorkspaceItems } from './workspace-items.ts'
import { createQueueMerge } from './queue-merge.ts'
import { createAskers } from './askers.ts'
import { asksAfterCompaction, createAsks } from './asks.ts'
import { createCommits } from './commits.ts'
import { startThreadGone } from './thread-gone.ts'
import { createJobs } from './jobs.ts'
import { createSiteRelay } from './workspace-relay.ts'
import { createLostCommands } from './lost-commands.ts'
import { createRemoteWaits } from './remote-wait.ts'
import { createThreadQuestions } from './thread-questions.ts'
import { answerAsks } from './hub-asks.ts'
import { createLentModels } from './lent-models.ts'
import { createWayBack } from './way-back.ts'
import { answerThreadBackground } from './thread-background.ts'
import { answerThreadSteps } from './thread-steps.ts'
import { createMachineStatus } from './machine-status.ts'
import { createHubQueues } from './hub-queues.ts'
import { createHubLive } from './hub-live.ts'
import { startAccountUsage } from './account-usage.ts'
import { startSoon } from './soon.ts'
import { askHub, removeOldFiles, startOldFiles } from './old-files.ts'
import { startForgetCleared } from './put-back.ts'
import { besideLogins } from './extras.ts'
import { clearTerminals, createTerminal } from './terminal.ts'
import { startLoginKeepalive } from './login-keepalive.ts'
import { installDnsCache } from './dns-cache.ts'
import { maskBody, maskOutgoingFetch } from './secret-mask.ts'
import { copyOf, pullCopySettings, runOurs, type Copy, startCopySettings } from './discord-copy.ts'
import { startHubProjects } from './hub-projects.ts'
import { startSecretAsks } from './secret-asks.ts'
import { startFriendJobs } from './friend-jobs.ts'
import { startRooms } from './friend-rooms.ts'
import { startFriendAnswers } from './friend-answers.ts'
import { startRestartReport } from './unanswered.ts'
import { catchUpEndedRuns } from './missed-turns.ts'

import { channelDefaults, createPluginWait, recordBtwMessage, refreshCliContext } from './sessions.ts'
import { createInteractionRegistry, registerSlashCommands } from './slash-commands.ts'
import { createSleepLock } from './sleeps.ts'
import { linksAfterCompaction, sourceLine } from './session-links.ts'
import { createBotStore } from './store.ts'
import type { TranscriptionBaseUrls } from './voice.ts'
import { createVoiceCalls, watchVoiceChannels, type RealtimeBaseUrls } from './voice-call.ts'

const logger = createLogger('MAIN')
// The close handshake takes ~120ms to Discord and to gateway-proxy.
const DISCORD_CLOSE_WAIT_MS = 500

export type StartBotOptions = {
  dataDir: string
  token: string
  // Credentials.appId; must have a bot_tokens row.
  appId: string
  // --machine-name. Default: defaultMachineName().
  machine?: string
  // Bound by the caller before migration and onboarding; startBot owns it from here.
  lock: LockServer
  // discord.js REST `api` URL: gateway-proxy in gateway mode, the digital twin
  // in tests. The WebSocket URL comes from GET /gateway/bot on that host.
  discordRestUrl?: string | null
  // Registration file of the OpenCode service. Defaults to the XDG state dir.
  opencodeServiceFile?: string
  // Start the service with Service.ensure() when none is running.
  ensureOpencode: boolean
  // Global OpenCode config dir that gets plugins/kimaki/ (opencodeConfigDir()).
  // Required, so no caller writes into the user's real config by accident.
  opencodeConfigDir: string
  // OpenCode's SQLite file (opencodeDbFile()): voice transcription reads the ChatGPT credential from it.
  // Required, so tests never read the developer's real credentials.
  opencodeDbFile: string
  // Command that runs this Kimaki install, for the <dataDir>/bin/kimaki shim agents call.
  // No --data-dir: the shim sets KIMAKI_DATA_DIR, and not every command takes the flag.
  kimakiArgv: readonly string[]
  // Product analytics sink (createAnalytics or disabledAnalytics).
  analytics: Analytics
  // Voice transcription API base URLs; tests point Gemini at a local fake.
  transcriptionBaseUrls?: TranscriptionBaseUrls
  // Voice call WebSocket URLs; tests point OpenAI at a local fake.
  realtimeBaseUrls?: RealtimeBaseUrls
  // The scheduler's only source of time. Tests pass a manual clock.
  clock?: Clock
  // How often due tasks and wakes run; null: never (tests call scheduler.runDueTasks).
  schedulerIntervalMs?: number | null
  autoWorktrees?: boolean
  allowAllUsers?: boolean
  // Built-in skill ids denied in new sessions (builtin-skills.ts).
  disabledSkills?: readonly string[]
  // Static instruction parts left out of new sessions (system-prompt.ts).
  disabledPrompt?: readonly PromptSection[]
  // `--coordinator`: coordinator mode for channels without a /toggle-coordinator choice (ingress.ts). Default: on.
  coordinator?: boolean
  // Default: the plugin's prompt cache warmup windows (plugin/coordinator.ts). Tests pass short ones.
  warmupTimers?: WarmupTimers
  // `--sort-channels`: latest used channels first in this machine's category (channel-sort.ts). Default: off.
  sortChannels?: boolean
  // Default SORT_CHANNELS_DELAY_MS. Tests pass a short one.
  sortChannelsDelayMs?: number
  hubIconDataDirs?: readonly string[]
  home?: string | null
  peerDataDirs?: readonly string[]
}

export type BotHandle = Bot & {
  lock: LockServer
  // Tests drive scheduling with a manual clock and call this themselves.
  scheduler: { runDueTasks: () => Promise<void> }
  stop: () => Promise<void>
}

export async function loginDiscord({ discord, token }: { discord: Client; token: string }): Promise<DiscordError | void> {
  const ready = new Promise<void>((resolve) => discord.once(Events.ClientReady, () => resolve()))
  let login = await discord.login(token).catch((e) => new DiscordError({ operation: 'login', cause: e }))
  if (login instanceof Error && /disallowed intents/i.test(`${String((login.cause as { code?: unknown } | undefined)?.code ?? '')} ${(login.cause as Error | undefined)?.message ?? ''}`) && (await dropPresenceIntent(discord))) {
    logger.warn('Discord refused the Presence intent: logging in without it')
    login = await discord.login(token).catch((e) => new DiscordError({ operation: 'login', cause: e }))
  }
  if (login instanceof Error) return login
  await ready
}

export async function startBot(options: StartBotOptions): Promise<Error | BotHandle> {
  installDnsCache({ log: (line) => logger.warn(line) })
  maskOutgoingFetch()
  net.setDefaultAutoSelectFamilyAttemptTimeout(2_500)
  await using cleanup = new errore.AsyncDisposableStack()
  const lock = options.lock
  cleanup.defer(() => lock.close())

  const opened = await openDb({ dataDir: options.dataDir, migrate: true })
  if (opened instanceof Error) return opened
  cleanup.defer(() => opened.close())
  const db = opened.db

  const privateGateway = hubBaseUrl({ restUrl: options.discordRestUrl, token: options.token })
  const mentions = options.peerDataDirs?.length ? mentionLinks(options.dataDir,options.peerDataDirs,!!privateGateway,(id):boolean=>discord.users.cache.has(id)) : undefined
  const outbox = privateGateway ? createOutbox(options, privateGateway, options.token, mentions) : undefined
  cleanup.defer(() => { hubSender(options).stop(); closeJournal(options) })
  const transport = retryRefused()
  const discord: Client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
    partials: [Partials.Channel, Partials.Message, Partials.User, Partials.ThreadMember],
    rest: {
      // discord.js retries a 429 until it passes. Command creates fail fast instead
      // (slash-commands.ts retries later): a full daily create budget would block them for hours.
      rejectOnRateLimit: (data) => data.method.toUpperCase() === 'POST' && data.route.endsWith('/commands'),
      makeRequest: ((make) => (url: string, init: Parameters<typeof make>[1]) => {
        const body = maskBody(init.body)
        const translate = !outbox && mentions && /\/channels\/\d+\/messages(?:\/\d+)?(?:\?.*)?$/.test(url)
        return make(url, { ...init, body: translate ? mentions.body(body) : body })
      })(outbox?.wrap(transport) ?? transport),
      agent: new Agent({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000, connect: { timeout: 20_000 } }),
      ...(options.discordRestUrl && { api: options.discordRestUrl, version: '10' }),
    },
  })
  discord.setMaxListeners(30)
  singleCreates(discord.rest)
  // TODO: drop this once @discordjs/rest can keep its token on 401. handleErrors()
  // calls setToken(null) on any 401, and every later request fails with "Expected
  // token to be set" until a restart. One transient 401 (gateway-proxy restarting
  // with an empty client registry) must not kill the bot. Only Client.destroy()
  // may clear it: it sets client.token to null first.
  // https://github.com/discordjs/discord.js/blob/main/packages/rest/src/lib/handlers/Shared.ts
  const setToken = discord.rest.setToken.bind(discord.rest)
  discord.rest.setToken = (token) => {
    // Typed string, but handleErrors() and destroy() pass null.
    if (!token && discord.token !== null) {
      logger.warn('Discord REST answered 401; keeping the bot token for the next request')
      return discord.rest
    }
    return setToken(token)
  }
  // Gateway lifecycle, to debug reconnects that break voice joins or event delivery.
  discord.on(Events.ShardDisconnect, (event, id) => logger.warn(`gateway shard ${id} disconnected with code ${event.code}`))
  discord.on(Events.ShardReconnecting, (id) => logger.warn(`gateway shard ${id} reconnecting`))
  discord.on(Events.ShardResume, (id, replayed) => logger.info(`gateway shard ${id} resumed, ${replayed} events replayed`))
  discord.on(Events.ShardReady, (id) => logger.info(`gateway shard ${id} ready`))
  discord.on(Events.ShardError, (error, id) => logger.warn(`gateway shard ${id} error`, error))
  // TODO: await destroy() fully once gateway-proxy uses Fly's `tls` handler. Fly's `http`
  // handler closes a WebSocket's client TCP ~5s after the proxy closed it, and destroy()
  // waits for that TCP close, so Ctrl+C took 5s. The close frames are exchanged by then.
  cleanup.defer(() => Promise.race([discord.destroy(), sleep(DISCORD_CLOSE_WAIT_MS, undefined, { ref: false })]))
  cleanup.defer(() => options.analytics.flush())
  const store = createBotStore()
  if (outbox) {
    discord.on(Events.ShardReady, () => hubSender(options).wake())
    discord.on(Events.ShardResume, () => hubSender(options).wake())
  }
  const workspace = !!privateGateway && await confirmsWorkspace(privateGateway, options.token)
  const recorder = createEventRecorder({ dataDir: options.dataDir, workspace })
  cleanup.defer(() => recorder.close())
  const hubUrl = (options.peerDataDirs?.length ?? 0) > 0 ? privateGateway : null
  const copyGate: { copyOf: (threadId: string) => Copy } = { copyOf: () => 'all' }
  const queueLines = createQueueLines(options)
  const lostCommands = createLostCommands(options)
  const effects = createEffectsRunner({
    discord,
    queueLines,
    ...(outbox && { outboxSent: (threadId: string) => outboxSent(options, threadId) }),
    copyOf: (threadId) => copyGate.copyOf(threadId),
    runOurs: (threadId) => runOurs({ store }, threadId),
    stopRun: async (sessionId) => {
      const result = await oc({ opencode }, 'session.interrupt', (client) => client.session.interrupt({ sessionID: sessionId, resume: false }))
      if (result instanceof Error) return result
    },
    ...(workspace && { textLimit: HUB_TEXT_LIMIT }),
    ...(workspace && { sourceOf: (sessionId: string, threadId: string) => {
      const from = store.getState().sessionThreads[sessionId]
      return from && from !== threadId ? sourceLine({ sessionId: null, threadId: from, machine: os.hostname() }) : null
    } }),
    ...(hubUrl && { mirrorPrompt: mirrorPrompt({ hubUrl, token: options.token, peerDataDirs: options.peerDataDirs ?? [], outbox }) }),
    // Viewed effects come from OpenCode events, so `opencode` below is always set by then.
    markViewed: async ({ sessionId, idle }) => {
      const result = await oc({ opencode }, 'mark session viewed', (client) => client.session.view({ sessionID: sessionId, idle }))
      if (result instanceof Error) return result
    },
    recordBtwMessage: (input) => recordBtwMessage({ db }, input),
    footerDefaults: (channelId) => channelDefaults({ db, opencode }, channelId),
    footerModelLimit: async ({ directory, model, signal }) => {
      const catalog = await oc({ opencode }, 'model.list', (client) => client.model.list({ location: { directory } }, { signal }))
      if (catalog instanceof Error) return catalog
      return catalog.data.find((candidate) => candidate.providerID === model.providerID && candidate.id === model.id)?.limit.context ?? null
    },
  })
  cleanup.defer(() => effects.stop())
  const voiceCalls = createVoiceCalls({ opencodeConfigDir: options.opencodeConfigDir })
  const onTranscriptDue = (sessionId: string) => {
    void oc({ opencode }, 'sync transcript', (client) => syncSessionTranscript({ client, dataDir: options.dataDir, sessionId })).then((result) => {
      if (result instanceof Error) logger.warn(`transcript of ${sessionId} not synced`, result)
    })
  }
  const coordinatorNotes = createCoordinatorNotes()
  const onRunEnded = (run: RunEnded) => {
    if (copyGate.copyOf(run.threadId) === 'own' && !runOurs({ store }, run.threadId)) return
    voiceCalls.runEnded(run)
    coordinatorNotes.runEnded(run)
  }
  const mirror: { adopt: ((sessionId: string, held: readonly ThreadEvent[]) => Promise<string | null>) | null; ready: Promise<void>; markReady: () => void } = {
    adopt: null,
    ready: Promise.resolve(),
    markReady: () => undefined,
  }
  mirror.ready = new Promise((resolve) => (mirror.markReady = resolve))
  const asks = createAsks({ db })
  const askers = createAskers({ db })
  let catalogChanged = () => {}
  let loginResume: LoginResume | null = null
  let compacted: (event: ThreadEvent) => void = () => {}
  const threadQuestions = createThreadQuestions()
  const wayBack = createWayBack()
  const lent = createLentModels()
  const eventLoop = createEventLoop({
    store, db, discord, effects, recorder, analytics: options.analytics, onRunEnded, onTranscriptDue,
    home: options.home ?? null,
    besideHub: !privateGateway && (options.peerDataDirs?.length ?? 0) > 0,
    ownOnly: (threadId) => copyGate.copyOf(threadId) === 'own',
    observe: (view, event) => { asks.observe(view, event); askers.observe(view, event); threadQuestions.observe(view, event); wayBack.observe(view, event); compacted(event); lostCommands.observe(event) },
    waitedBefore: queueLines.threads,
    askedBefore: (threadId) => askedBefore(options, threadId),
    backgroundRuns: lostCommands.connected,
    catalogChanged: () => catalogChanged(),
    loginChanged: () => loginResume?.changed(),
    adopt: async (sessionId, held) => {
      await mirror.ready
      return mirror.adopt ? mirror.adopt(sessionId, held) : null
    },
  })
  const loaded = await eventLoop.load()
  if (loaded instanceof Error) return loaded
  // Before the service is used, so a service started by ensure() loads it at once.
  const plugin = await installPluginShim({ configDir: options.opencodeConfigDir, dataDir: options.dataDir })
  if (plugin instanceof Error) return plugin
  const opencode = watchOpencode({
    serviceFile: options.opencodeServiceFile,
    dataDir: options.dataDir,
    ensure: options.ensureOpencode,
    onConnect: eventLoop.onConnect,
    onEvent: eventLoop.onEvent,
    onDisconnect: eventLoop.onDisconnect,
  })
  cleanup.defer(() => opencode.stop())
  const shim = await installShim({ dataDir: options.dataDir, argv: options.kimakiArgv })
  if (shim instanceof Error) return shim
  // The features that non-interaction code reaches through bot.features.
  const agentUi = createAgentUi({ store, eventLoop, opencode, dataDir: options.dataDir, peerDataDirs: options.peerDataDirs ?? [] })
  cleanup.defer(() => agentUi.stop())
  const ingress = createIngress()
  const bot: Bot = {
    discord,
    db,
    store,
    opencode,
    eventLoop,
    effects,
    analytics: options.analytics,
    clock: options.clock ?? systemClock,
    dataDir: options.dataDir,
    lockPort: lock.port,
    supervised: lock.supervised,
    token: options.token,
    appId: options.appId,
    machine: options.machine ?? defaultMachineName(),
    opencodeDbFile: options.opencodeDbFile,
    transcriptionBaseUrls: options.transcriptionBaseUrls ?? {},
    realtimeBaseUrls: options.realtimeBaseUrls ?? {},
    autoWorktrees: options.autoWorktrees ?? false,
    allowAllUsers: options.allowAllUsers ?? false,
    disabledSkills: options.disabledSkills ?? [],
    disabledPrompt: options.disabledPrompt ?? [],
    coordinatorDefault: options.coordinator ?? false,
    warmupTimers: options.warmupTimers ?? null,
    home: options.home ?? null,
    peerDataDirs: (options.peerDataDirs ?? []).map((dir) => path.resolve(dir)),
    hubUrl,
    ...(workspace && { textLimit: HUB_TEXT_LIMIT }),
    hubGateway: privateGateway,
    outbox,
    mentions,
    features: { withSleepLock: createSleepLock(), waitForPlugin: createPluginWait({ opencode }), agentUi, voiceCalls, coordinatorNotes, ingress, items: createWorkspaceItems(), queueMerge: createQueueMerge(), jobs: createJobs(), asks, askers, siteRelay: createSiteRelay(), remoteWaits: createRemoteWaits(), threadQuestions, wayBack, lent, machineStatus: createMachineStatus(), queues: createHubQueues({ hubUrl: privateGateway }), live: createHubLive({ hubUrl: privateGateway }) },
  }
  const voiceChannels = bot.hubGateway ? watchVoiceChannels(bot) : null
  cleanup.defer(() => voiceChannels?.stop())
  catalogChanged = () => {
    void firstPlan(bot)
    voiceChannels?.look()
  }
  loginResume = createLoginResume(bot)
  cleanup.defer(() => loginResume?.stop())
  compacted = (event) => { linksAfterCompaction(bot, event); asksAfterCompaction(bot, event) }
  if (bot.peerDataDirs.length > 0) mirror.adopt = (sessionId, held) => adoptPeerSession(bot, { sessionId, held })
  const scheduler = createScheduler({
    bot,
    intervalMs: options.schedulerIntervalMs === undefined ? 5_000 : options.schedulerIntervalMs,
  })
  loadPeerBindings(bot)
  freeCutShort(bot, heldForTurns(bot))
  cleanup.defer(() => scheduler.stop())
  // The lock server only passes /kimaki/* paths.
  lock.handle((route, input, signal) => runLockRoute(bot, { route: route.slice('/kimaki/'.length), input, signal }))
  // Before login: gateway-proxy replays missed messages right after READY.
  ingress.register(bot)
  for (const stop of [startLoginKeepalive(bot), startAccountUsage(bot, { beside: besideLogins(bot) }), startSoon(bot), startForgetCleared(bot), startOldFiles(async () => {
    const { files, bytes } = await removeOldFiles({ dataDir: options.dataDir, has: bot.hubGateway && bot.discord.isReady() ? askHub(bot) : null, letGo: recorder.letGo })
    if (files) logger.log(`${files} old files removed from ${options.dataDir}, ${Math.round(bytes / 1e6)} MB`)
  })]) cleanup.defer(async () => stop())
  clearTerminals()
  const stopTerminal = createTerminal().start(bot, { onSwitch: () => bot.features.queues.rehello() })
  cleanup.defer(async () => stopTerminal())
  const stopRenames = watchRenames(bot)
  const stopFollow = watchDiscordMessages(bot)
  cleanup.defer(async () => stopFollow())
  cleanup.defer(watchPresences(bot))
  copyGate.copyOf = (threadId) => copyOf(bot, threadId)
  cleanup.defer(startCopySettings(bot))
  void pullCopySettings(bot)
  cleanup.defer(async () => stopRenames())
  const stopProjects = startHubProjects(bot)
  cleanup.defer(async () => stopProjects())
  const stopSecretAsks = startSecretAsks(bot)
  cleanup.defer(async () => stopSecretAsks())
  const stopFriendJobs = startFriendJobs(bot)
  cleanup.defer(async () => stopFriendJobs())
  cleanup.defer(startRooms(bot))
  const stopFriendAnswers = startFriendAnswers(bot)
  cleanup.defer(async () => stopFriendAnswers())
  const stopLive = bot.features.live.start(bot)
  cleanup.defer(async () => stopLive())
  const stopQueues = bot.features.queues.start(bot)
  cleanup.defer(async () => stopQueues())
  voiceCalls.register(bot)
  coordinatorNotes.register(bot)
  if (options.sortChannels) {
    const stopSort = registerChannelSort(bot, { delayMs: options.sortChannelsDelayMs ?? SORT_CHANNELS_DELAY_MS })
    cleanup.defer(stopSort)
  }
  // Before discord.destroy() (registered earlier, so disposed later): leaving voice needs the gateway.
  cleanup.defer(() => voiceCalls.stop(bot))

  // Resolves with the first fatal error, or null when both sides are ready.
  // Not Promise.all: a failed side must not wait for the other (Discord login
  // or OpenCode retries can take long), and the other side's "stopped" error
  // would hide the real cause.
  const failure = await new Promise<Error | null>((resolve) => {
    const pending = { count: 2 }
    const settle = (result: Error | OpencodeEndpoint | void) => {
      if (result instanceof Error) {
        resolve(result)
        return
      }
      pending.count--
      if (pending.count === 0) resolve(null)
    }
    void opencode.ready.then(settle)
    void (async () => {
      if (!privateGateway && options.peerDataDirs?.length) await addPresenceIntent(discord, { token: options.token })
      return loginDiscord({ discord, token: options.token })
    })().then(settle)
  })
  if (failure) return failure
  const refreshed = await refreshCliContext(bot)
  if (refreshed instanceof Error) return refreshed
  const commands = registerSlashCommands(bot, createInteractionRegistry(), { globalDirectory: options.opencodeConfigDir })
  cleanup.defer(() => commands.stop())
  // Awaited so the handle is only returned once every guild has its commands.
  await commands.registerAll()
  // After Discord and OpenCode are ready: a due task needs both.
  const scheduling = await scheduler.start()
  if (scheduling instanceof Error) return scheduling
  logger.info(`bot ready as ${discord.user?.tag} in ${discord.guilds.cache.size} server(s)`)
  const iconHub = options.hubIconDataDirs && hubBaseUrl({ restUrl: options.discordRestUrl, token: options.token })
  if (iconHub && options.hubIconDataDirs) void syncHubIcons({ hubUrl: iconHub, hubToken: options.token, dataDirs: options.hubIconDataDirs })
  if (bot.hubUrl) await syncPeerChannels(bot)
  mirror.markReady()
  cleanup.defer(bot.features.items.start(bot))
  cleanup.defer(bot.features.jobs.start(bot))
  asks.start()
  askers.start(bot)
  cleanup.defer(() => { hubSender(bot).stop(); closeJournal(bot) })
  recoverQueue(bot)
  bot.features.queues.recover(bot)
  void resumePresses(bot).catch((error: Error) => logger.error('presses from before this start not looked at', error))
  cleanup.defer(bot.features.queueMerge.start(bot))
  cleanup.defer(bot.features.siteRelay.start(bot))
  cleanup.defer(bot.features.remoteWaits.start(bot))
  cleanup.defer(lostCommands.start(bot))
  cleanup.defer(threadQuestions.start(bot))
  cleanup.defer(wayBack.start(bot))
  cleanup.defer(lent.start(bot))
  cleanup.defer(createCommits({ db }).start(bot))
  cleanup.defer(startThreadGone(bot))
  cleanup.defer(bot.features.machineStatus.start(bot))
  cleanup.defer(answerThreadSteps(bot))
  cleanup.defer(answerThreadBackground(bot))
  cleanup.defer(answerAsks(bot))
  cleanup.defer(startRestartReport(bot))
  void catchUpEndedRuns(bot).catch((error: Error) => logger.warn('missed runs not caught up', error)).finally(() => bot.features.agentUi.resumeHeld(effects.findLines).catch((error: Error) => logger.error('questions from before this start not looked at', error)))
  const stopRoutines = watchRoutines(bot)
  cleanup.defer(stopRoutines)
  const stopStatus = watchHubStatus(bot)
  cleanup.defer(stopStatus)
  const projects = await countUserProjects({ db, dataDir: options.dataDir })
  if (projects instanceof Error) logger.warn(projects)
  options.analytics.track('bot_started', {
    guild_count: discord.guilds.cache.size,
    ...(!(projects instanceof Error) && { user_project_count: projects }),
  })
  const resources = cleanup.move()
  let stopping: Promise<void> | undefined
  return { ...bot, lock, scheduler: { runDueTasks: scheduler.runDueTasks }, stop: () => { ingress.close(); return (stopping ??= resources.disposeAsync()) } }
}
