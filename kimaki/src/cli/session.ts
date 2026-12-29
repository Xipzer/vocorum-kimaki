// `session ...` commands. Reads go straight to OpenCode and SQLite; writes
// (abort, title, queue, fork, ...) go through the running bot's lock routes.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { wrapJsonSchema, type Goke } from 'goke'

import { agentShell } from '../agent-shell.ts'
import { parseDuration } from '../duration.ts'
import { onPath } from '../on-path.ts'
import { callBot } from '../lock-server.ts'
import { stripTurnContext } from '../turn-text.ts'
import { BotNotRunningError, OpenCodeError } from '../errors.ts'
import { editorsForFile, loadFileEditEvents } from '../file-edit-log.ts'
import { CHAT_CHARS, chatBrief, chatMarkdown, messageText, type ThreadChat } from '../thread-chat.ts'
import {
  action,
  DATA_DIR_HELP,
  dataDirOrDefault,
  discordApi,
  fail,
  findTarget,
  isThread,
  printJson,
  printRows,
  projectDirectory,
  readClient,
  SESSION_HELP,
  resolveTarget,
  targetOrEnv,
  waitAndPrintSessions,
} from './shared.ts'

const execFileAsync = promisify(execFile)

// list, sync, wait, editors, diff, url
export function registerSessionQueryCommands(cli: Goke) {
  cli.command('session list', 'List sessions with native status and token counts')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--project <path>', 'Project (default: current directory)')
    .option('--all', 'All projects')
    .option('--active', 'Only busy sessions, never the caller; exit 1 when none remain, 64 on errors')
    .option('--exclude <id>', wrapJsonSchema<string[]>({ type: 'array', items: { type: 'string' }, description: 'Exclude session (repeatable)' }))
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const errorCode = options.active ? 64 : 1
      const { allSessions, sessionActivity } = await import('../session-events.ts')
      const client = await readClient(errorCode)
      const directory = options.all ? undefined : await projectDirectory({ project: options.project, channel: undefined, dataDir: options.dataDir })
      // By project ID, not directory: sessions in linked worktrees of the same clone belong to the project too.
      const location = directory ? await client.location.get({ location: { directory } }).catch((error: Error) => error) : undefined
      if (location instanceof Error) fail(location, errorCode)
      const [sessions, forms, permissions] = await Promise.all([
        allSessions({ client, project: location?.project.id }),
        client.form.list().catch((error: Error) => error),
        client.permission.request.list().catch((error: Error) => error),
      ])
      if (sessions instanceof Error) fail(sessions, errorCode)
      if (forms instanceof Error) fail(forms, errorCode)
      if (permissions instanceof Error) fail(permissions, errorCode)
      const waiting = new Set([...forms.data.map((form) => form.sessionID), ...permissions.data.map((permission) => permission.sessionID)])
      // an agent waiting for active sessions must not wait for itself
      const self = options.active ? process.env['OPENCODE_SESSION_ID'] : undefined
      const excluded = [...(options.exclude ?? []), ...(self ? [self] : [])]
      const active = await sessionActivity({ client, sessions, excluded, signal: AbortSignal.timeout(30_000) })
      if (active instanceof Error) fail(active, errorCode)
      const rows = sessions
        .filter((session) => !excluded.includes(session.id) && (!options.active || active.has(session.id)))
        .map((session) => ({ ...session, status: waiting.has(session.id) ? 'waiting' : active.has(session.id) ? 'busy' : 'idle' }))
      printRows({ json: options.json, rows, line: (row) => `${row.id} ${row.status} ${row.title ?? ''} tokens: ${row.tokens.input + row.tokens.output}` })
      if (options.active && rows.length === 0) process.exitCode = 1
    })

  cli.command('session sync', 'Write session transcripts to <data-dir>/transcripts for rg; skips current ones')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--days <n>', 'Sessions updated in the last n days (default: 14)')
    .option('--all', 'All sessions, any age')
    .option('--rebuild', 'Write transcripts again, also current ones')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const days = options.all ? 0 : Number(options.days ?? 14)
      if (!Number.isFinite(days) || days < 0) fail(new Error('--days must be a non-negative number'))
      const dataDir = dataDirOrDefault(options.dataDir)
      const { syncTranscripts, transcriptsDir } = await import('../session-events.ts')
      const result = await syncTranscripts({ client: await readClient(), dataDir, days, rebuild: Boolean(options.rebuild) })
      if (result instanceof Error) fail(result)
      if (result.failed > 0) process.exitCode = 1
      if (options.json) return printJson({ dir: transcriptsDir({ dataDir }), ...result })
      process.stdout.write(`${transcriptsDir({ dataDir })}: ${result.written} written, ${result.skipped} skipped, ${result.failed} failed\n`)
    })

  cli.command('session wait [...ids]', 'Wait until every session is idle or waits for the user, then print each one and why it returned')
    .example('kimaki session wait ses_abc 1495130000000000000')
    .example(`kimaki session wait ${agentShell().firstWords('kimaki session list --all --active')}`)
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--timeout <duration>', 'Timeout, for example 30m or 2h; exit 1 when a session still runs')
    .action(async (ids, options) => {
      const timeout = options.timeout ? parseDuration(options.timeout) : undefined
      if (timeout instanceof Error) fail(new Error('Use --timeout 30m, 2h, or another positive duration'))
      // Empty when `$(kimaki session list --active)` found nothing.
      if (ids.length === 0) {
        process.stdout.write('No sessions to wait for\n')
        return
      }
      const sessionIds: string[] = []
      for (const id of ids) {
        const found = await findTarget(id, options.dataDir)
        if (found.sessionId !== null) { sessionIds.push(found.sessionId); continue }
        const there = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'thread.chat', input: { id: found.threadId, sessionId: process.env['OPENCODE_SESSION_ID'] || undefined, limit: 1 } }).catch(() => null)
        if (!there || there instanceof Error) fail(found.missing)
        process.stdout.write(`=== ${id} runs elsewhere, so it cannot be waited for here. An answer to what you asked there comes as a message by itself: end your turn ===\n`)
      }
      if (sessionIds.length === 0) return
      const client = await readClient()
      const done = await waitAndPrintSessions({
        client,
        sessionIds: [...new Set(sessionIds)],
        dataDir: options.dataDir,
        signal: timeout === undefined ? undefined : AbortSignal.timeout(timeout),
        timeout: options.timeout ?? '',
      })
      if (!done) process.exitCode = 1
    })

  cli.command('session editors <file>', 'List sessions that last edited a file, newest first')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--json', 'Output as JSON')
    .option('--limit <n>', 'Max sessions to show (default: 20)')
    .action(async (file, options) => {
      const limit = Number(options.limit ?? 20)
      if (!Number.isInteger(limit) || limit < 1) fail(new Error('--limit must be a positive integer'))
      const events = await loadFileEditEvents({ dataDir: dataDirOrDefault(options.dataDir) })
      if (events instanceof Error) fail(events)
      const editors = (await editorsForFile({ events, filePath: file, cwd: process.cwd() })).slice(0, limit)
      if (editors.length === 0) fail(new Error(`No recorded editors for ${path.resolve(file)}`))
      // Titles are optional: a missing database only hides them.
      const titles = new Map<string, string>()
      const { openDb } = await import('../db.ts')
      const opened = await openDb({ dataDir: dataDirOrDefault(options.dataDir), migrate: false })
      if (!(opened instanceof Error)) {
        const threads = await opened.db.query.thread_sessions.findMany({ where: { session_id: { in: editors.map((editor) => editor.sessionId) } }, orderBy: { updated_at: 'desc' } }).catch(() => [])
        for (const thread of threads) if (!titles.has(thread.session_id) && thread.last_synced_name) titles.set(thread.session_id, thread.last_synced_name)
        opened.close()
      }
      const rows = editors.map((editor) => ({ sessionId: editor.sessionId, title: titles.get(editor.sessionId) ?? '-', editedAt: new Date(editor.at).toISOString() }))
      printRows({ json: options.json, rows, line: (row) => `${row.sessionId} | ${row.title} | ${row.editedAt}` })
    })

  if (onPath('critique')) cli.command('session diff', 'Upload the git diff of the session folder to critique.work, a public address, and print the URL')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .action(async (options) => {
      const id = options.session ?? process.env['OPENCODE_SESSION_ID']
      if (!id) fail(new Error('Use --session or run inside an OpenCode session'))
      const client = await readClient()
      const { sessionId } = await resolveTarget(id, options.dataDir)
      const session = await client.session.get({ sessionID: sessionId }).catch((cause) => new OpenCodeError({ operation: 'session.get', cause }))
      if (session instanceof Error) fail(session)
      const result = await execFileAsync('critique', ['--web', session.title ?? 'Session diff'], { cwd: session.location.directory })
        .catch((cause: Error & { stderr?: string }) => new Error(`critique failed: ${cause.stderr?.trim() || cause.message}`, { cause }))
      if (result instanceof Error) fail(result)
      process.stdout.write(result.stdout)
    })

  cli.command('session url <id>', 'Print the Discord URL of a session or thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (id, options) => {
      const result = await resolveTarget(id, options.dataDir)
      if (!result.threadId) fail(new Error(`No Kimaki thread for ${id}. Pass a root session ID or thread ID.`))
      const { api } = await discordApi(options.dataDir)
      const thread = await api.channels.get(result.threadId).catch((error: Error) => error)
      if (thread instanceof Error) fail(thread)
      if (!isThread(thread)) fail(new Error('Target is not a Discord thread'))
      if (!thread.guild_id) fail(new Error('Thread has no guild'))
      process.stdout.write(`https://discord.com/channels/${thread.guild_id}/${result.threadId}\n`)
    })
}

// abort, archive, compact, title, queue, command, shell, btw, fork, resume: all through the bot.
export function registerSessionActionCommands(cli: Goke) {
  cli.command('session abort [id]', 'Stop the running turn and clear its queue')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (id, options) => action({ route: 'session.abort', dataDir: options.dataDir, input: targetOrEnv(id) }))

  cli.command('session role [text]', 'Set the one-line role shown under the thread name on a Vocorum hub')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--clear', 'Remove the role line')
    .action(async (text, options) => action({ route: 'session.role', dataDir: options.dataDir, input: { ...(text && { text: String(text) }), ...(options.clear && { clear: true }), ...targetOrEnv(options.session) } }))

  cli.command('agents list', 'List the agents (session threads) this machine runs: name, role, status, context size')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--all', 'Also threads that are archived')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'agents.list', input: { ...(options.all && { all: true }) }, signal: AbortSignal.timeout(120_000) })
      if (result instanceof Error) fail(result)
      printRows({ json: options.json, rows: result.data.agents, line: (row) => `${row.thread} ${row.status} ${row.lifecycle} ${row.contextTokens ?? '-'} ${row.name}${row.role ? ` | ${row.role}` : ''}` })
    })

  cli.command('hub titles', 'Give a Vocorum hub the first titles of threads renamed before it kept titles (dry run unless --send)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--send', 'Send them (the hub adds a title only when it is older than every title it has)')
    .action(async (options) => action({ route: 'hub.titles', dataDir: options.dataDir, input: { ...(options.send && { send: true }) } }))

  cli.command('session archive [id]', 'Archive a session thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (id, options) => action({ route: 'session.archive', dataDir: options.dataDir, input: targetOrEnv(id) }))

  cli.command('session compact [id]', 'Summarize the session history after its current turn (default: this session)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (id, options) => action({ route: 'session.compact', dataDir: options.dataDir, input: targetOrEnv(id) }))

  cli.command('session links', 'List, add or remove linked sessions of a session (default: this session)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--add <id>', 'Link a session ID, thread ID or thread URL')
    .option('--remove <id>', 'Remove a link')
    .action(async (options) => action({
      route: 'session.links',
      dataDir: options.dataDir,
      input: { ...targetOrEnv(options.session), ...(options.add && { add: String(options.add) }), ...(options.remove && { remove: String(options.remove) }) },
    }))

  cli.command('session model [provider/model]', 'Read or switch this session in place without a prompt')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', 'Session ID, thread ID or thread URL').required()
    .option('--variant <name>', 'Thinking level for the model, or none')
    .action(async (model, options) => action({ route: 'session.model', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), model, variant: options.variant } }))

  cli.command('session title <title>', 'Rename the session and its Discord thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .action(async (title, options) => action({ route: 'session.title', dataDir: options.dataDir, input: { text: title, ...targetOrEnv(options.session) } }))

  for (const name of ['add', 'remove'] as const) {
    cli.command(`session queue ${name} <value>`, `${name} native queued prompts`)
      .option('--data-dir <path>', DATA_DIR_HELP)
      .option('-s, --session <id>', SESSION_HELP)
      .option('--json', 'Output as JSON')
      .action(async (value, options) => {
        const target = targetOrEnv(options.session)
        if (name === 'add') return action({ route: 'queue.add', dataDir: options.dataDir, input: { ...target, text: value } })
        return action({ route: 'queue.remove', dataDir: options.dataDir, input: { ...target, inboxId: value } })
      })
  }
  cli.command('session queue read', 'Let what other agents and scripts sent come to you now, before your next step, instead of waiting for it. Nothing to remove afterwards: each says in the chat when it was read')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'queue.read', input: targetOrEnv(options.session) })
      if (result instanceof Error) fail(result)
      if (options.json) return printJson(result.data)
      process.stdout.write(readLine(result.data))
    })
  cli.command('session queue back <id>', 'Send again what a Stop or a clear took out of the queue, for a day (the id is in what they print)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (id, options) => action({ route: 'queue.back', dataDir: options.dataDir, input: { id: String(id) } }))
  cli.command('session queue merge', 'Fold the queued messages into one prompt (each with sender and time); --auto on|off keeps doing it in this thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--auto <on|off>', 'Also merge by itself whenever two or more messages wait (on), or stop that (off)')
    .action(async (options) => {
      if (options.auto !== undefined && options.auto !== 'on' && options.auto !== 'off') fail(new Error('--auto is on or off.'))
      return action({ route: 'queue.merge', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), ...(options.auto !== undefined && { auto: options.auto === 'on' }) } })
    })
  for (const name of ['list', 'clear'] as const) {
    cli.command(`session queue ${name}`, `${name} native queued prompts`)
      .option('--data-dir <path>', DATA_DIR_HELP)
      .option('-s, --session <id>', SESSION_HELP)
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        if (name === 'clear' || options.json) return action({ route: `queue.${name}`, dataDir: options.dataDir, input: targetOrEnv(options.session) })
        const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'queue.list', input: targetOrEnv(options.session) })
        if (result instanceof Error) fail(result)
        process.stdout.write(queueLines(result.data as readonly unknown[], Date.now()))
      })
  }

  cli.command('session command <name> [...args]', 'Run an OpenCode command, skill, or MCP prompt')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--queue', 'Run after the current turn instead of interrupting')
    .action(async (name, args, options) => {
      const text = [name, ...args, ...(options['--'] ?? [])].join(' ')
      await action({ route: 'session.command', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), text, queue: options.queue } })
    })

  for (const name of ['shell', 'btw'] as const) {
    cli.command(`session ${name} <text>`, `Run ${name} through the shared session action`)
      .option('--data-dir <path>', DATA_DIR_HELP)
      .option('-s, --session <id>', SESSION_HELP)
      .option('--queue', 'Queue an OpenCode command')
      .action(async (text, options) => action({ route: `session.${name}`, dataDir: options.dataDir, input: { ...targetOrEnv(options.session), text } }))
  }

  cli.command('session fork [id]', 'Fork a root or child session into a new thread')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--before <messageId>', 'Fork before this user message')
    .option('-n, --name <name>', 'Thread name')
    .action(async (id, options) => action({ route: 'session.fork', dataDir: options.dataDir, input: { ...targetOrEnv(id), before: options.before, name: options.name } }))

  cli.command('session resume <id>', 'Bind an existing session to a new thread in its project channel')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-c, --channel <id>', 'Destination channel (default: channel of the session folder)')
    .action(async (id, options) => action({ route: 'session.resume', dataDir: options.dataDir, input: { sessionId: id, channelId: options.channel } }))
}

// events, read, cwd
export function registerSessionHistoryCommands(cli: Goke) {
  cli.command('session events <id>', 'Print the recorded OpenCode events of a thread as JSONL (root + subagents)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .example('kimaki session events ses_abc | jq -r .event.type | sort | uniq -c')
    .example(`kimaki session events ses_abc | jq 'select(.event.type == "session.retry.scheduled")'`)
    .action(async (id, options) => {
      const resolved = await resolveTarget(id, options.dataDir)
      if (!resolved.threadId) fail(new Error(`No Kimaki thread for ${id}. Pass a root session ID or thread ID.`))
      const { sessionEventsFile } = await import('../session-events.ts')
      const file = sessionEventsFile({ dataDir: dataDirOrDefault(options.dataDir), threadId: resolved.threadId })
      if (!fs.existsSync(file)) fail(new Error(`No events recorded for thread ${resolved.threadId} yet (${file})`))
      await pipeline(fs.createReadStream(file), process.stdout)
    })

  cli.command('session read [id]', 'Print how a session stands, its last request and its last answer')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--find <words>', 'Only the places in requests and answers that hold these words')
    .option('--before <message>', 'The requests and answers before this message (a reading gives its ID)')
    .option('--message <id>', 'One message alone, whole (default: of this thread)')
    .option('--whole', 'The last request and the last answer without a cut')
    .option('--all', 'Every request and final answer')
    .option('--full', 'Every message with tool calls')
    .option('--thinking', 'Full output with reasoning')
    .option('--verbose', 'Full output with tool inputs and outputs')
    .option('--json', 'Print raw OpenCode messages')
    .action(async (id, options) => {
      const asked = id ?? process.env['OPENCODE_SESSION_ID']
      if (!asked) fail(new Error('Pass a session or thread ID'))
      const target = await findTarget(asked, options.dataDir)
      if (options.message) return readMessage(target, { ...options, message: options.message })
      const sessionId = target.sessionId ?? await readChat(target, options)
      if (!sessionId) return
      const { allMessages, readSessionMarkdown } = await import('../session-events.ts')
      const client = await readClient()
      if (options.json) {
        const messages = await allMessages({ client, sessionId, outputs: true })
        if (messages instanceof Error) fail(messages)
        return printJson(messages)
      }
      const whole = options.all || options.full || options.thinking || options.verbose
      if (!whole) {
        const { readSessionBrief } = await import('../session-brief.ts')
        const brief = await readSessionBrief({ client, sessionId, dataDir: dataDirOrDefault(options.dataDir), before: options.before, find: options.find, whole: options.whole })
        if (brief instanceof Error) fail(brief)
        return void process.stdout.write(`${brief}\n`)
      }
      const markdown = await readSessionMarkdown({ client, sessionId, full: options.full, thinking: options.thinking, verbose: options.verbose })
      if (markdown instanceof Error) fail(markdown)
      process.stdout.write(`${markdown}\n`)
    })

  cli.command('session cwd [directory]', 'Show or change the working directory at a native safe boundary')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .action(async (directory, options) => {
      await action({ route: 'session.cwd', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), directory } })
    })
}

async function readMessage({ threadId }: { threadId: string | null }, { message, dataDir, json }: { message: string; dataDir?: string; json?: boolean }): Promise<void> {
  if (!threadId) fail(new Error('This session has no thread, so no message either'))
  const answer = await callBot({ dataDir: dataDirOrDefault(dataDir), route: 'thread.chat', input: { id: threadId, sessionId: process.env['OPENCODE_SESSION_ID'] || undefined, message } })
  if (answer instanceof Error) fail(answer)
  if ('sessionId' in answer.data || answer.data.messages[0]?.id !== message) fail(new Error(`No message ${message} in thread ${threadId}`))
  if (json) printJson(answer.data.messages[0])
  else process.stdout.write(`${messageText(answer.data.messages[0]!) || answer.data.messages[0]!.content}\n`)
}

async function readChat({ threadId, missing }: { threadId: string; missing: Error }, options: { dataDir?: string; before?: string; find?: string; whole?: boolean; all?: boolean; json?: boolean; full?: boolean; thinking?: boolean; verbose?: boolean }): Promise<string | null> {
  const chat: ThreadChat = { thread: { id: threadId, name: '', project: null, computer: null, state: null }, messages: [], more: true }
  let before = options.before
  const steps = Boolean(options.full || options.thinking || options.verbose), whole = Boolean(options.all || steps || options.json)
  const enough = () => whole ? chat.messages.reduce((sum, message) => sum + message.content.length, 0) >= 2 * CHAT_CHARS : chatBrief(chat, options).enough
  for (let page = 0; page < (options.find ? 20 : 6) && chat.more && !enough(); page++) {
    const answer = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'thread.chat', input: { id: threadId, sessionId: process.env['OPENCODE_SESSION_ID'] || undefined, before, limit: 100 } })
    if (answer instanceof BotNotRunningError) fail(missing)
    if (answer instanceof Error) fail(answer)
    if ('sessionId' in answer.data) return answer.data.sessionId
    Object.assign(chat, { thread: answer.data.thread, messages: [...answer.data.messages, ...chat.messages], more: answer.data.more })
    before = chat.messages[0]?.id
    if (!before) break
  }
  if (options.json) printJson(chat)
  else process.stdout.write(`${whole ? chatMarkdown(chat, { steps }) : chatBrief(chat, options).text}\n`)
  return null
}

export function readLine({ handed, waiting }: { handed: number; waiting: number }): string {
  const count = (n: number) => `${n} ${n === 1 ? 'message' : 'messages'}`
  const now = handed > 0 ? `${count(handed)} ${handed === 1 ? 'comes' : 'come'} into the run now, before its next step.` : 'Nothing comes into the run.'
  return `${now}${waiting > 0 ? ` ${count(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for its end.` : ''}\n`
}

export function queueLines(items: readonly unknown[], now: number): string {
  if (items.length === 0) return 'Nothing is queued.\n'
  const age = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`)
  const lines = items.map((raw, index) => {
    const item = (raw ?? {}) as { id?: unknown; time?: { created?: unknown }; payload?: { text?: unknown; files?: unknown; metadata?: Record<string, unknown> } }
    const discord = item.payload?.metadata?.['discord']
    const who = discord && typeof discord === 'object' && typeof (discord as Record<string, unknown>)['username'] === 'string' ? String((discord as Record<string, unknown>)['username']) : 'cli or routine'
    const text = typeof item.payload?.text === 'string' ? stripTurnContext(item.payload.text).replace(/\s+/g, ' ').trim() : ''
    const files = Array.isArray(item.payload?.files) && item.payload.files.length > 0 ? ` (+${item.payload.files.length} file${item.payload.files.length === 1 ? '' : 's'})` : ''
    const waited = typeof item.time?.created === 'number' ? `, ${age(now - item.time.created)} ago` : ''
    return `${index + 1}. ${who}${waited}: ${text.length > 100 ? `${text.slice(0, 99)}…` : text || '(no text)'}${files}\n   remove: kimaki session queue remove ${String(item.id)}`
  })
  return `${lines.join('\n')}\nWhat agents and scripts sent, whole and at once: kimaki session queue read\n`
}
