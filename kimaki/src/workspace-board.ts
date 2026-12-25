import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { ButtonStyle, ComponentType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes, Routes, type ButtonInteraction, type ThreadChannel } from 'discord.js'
import { z } from 'zod'
import type { V2Event } from '@opencode/client'
import { oc, projectOf, readMarker, type Bot } from './bot.ts'
import { BOARD_LIMIT, BOARD_NAME, boardError, boardWithSection, publicBoardText, boardWithSteps, publicTodoSteps, readBoardFile, renderBoard } from './board-document.ts'
import { changeBlocks } from './board-changes.ts'
import { parseBlock, splitBoard } from './board-blocks.ts'
import { send } from './prompt.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { isTestCommand, testsBlock } from './board-tests.ts'
import { workspace_boards as table } from './schema.ts'
import { createLogger } from './logger.ts'
import { fileEditTool, extractEditedFiles } from './file-edit-log.ts'

const log = createLogger('BOARD')
type Row = typeof table.$inferSelect
type Target = { thread: ThreadChannel; session: string; project: string; owner: string }
const id = z.string().min(1).max(160)
const common = { slot: z.literal('board'), sessionId: id.optional(), threadId: z.string().regex(/^\d{1,20}$/).optional(), callerSessionId: id.optional() }
const source = z.string().min(1).max(512)
const options = { title: z.string().min(1).max(120).optional(), open: z.boolean().optional(), todos: z.boolean().optional(), changes: z.boolean().optional(), tests: z.boolean().optional() }
export const boardInput = z.discriminatedUnion('op', [
  z.object({ ...common, ...options, op: z.literal('set'), markdown: z.string().max(BOARD_LIMIT).optional(), file: source.optional() }).strict(),
  z.object({ ...common, ...options, op: z.literal('bind'), file: source }).strict(),
  z.object({ ...common, op: z.literal('clear') }).strict(),
]).refine(x => !!x.sessionId !== !!x.threadId, 'Specify just one root session or thread.')
  .refine(x => x.op !== 'set' || (x.file !== undefined) !== (x.markdown !== undefined), 'Set needs exactly one Markdown body or project file.')
type Input = z.infer<typeof boardInput>
const optionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/)
export const chooseInput = z.object({ sessionId: id, block: optionId, option: optionId, userId: z.string().regex(/^\d{1,20}$/), v: z.number().int().positive().optional() }).strict()
const publicState = z.object({ v: z.number().int().safe().positive(), doc: z.object({ title: z.string().max(120), markdown: z.string().max(BOARD_LIMIT), open: z.literal(true).optional() }).strict().nullable() }).strict()
type Published = z.infer<typeof publicState>
type Result = { threadId: string; v: number; messageId: string | null; changed: boolean; peersPending: number; notes?: string[] }

async function target(bot: Bot, input: { sessionId?: string; threadId?: string; callerSessionId?: string }, replica: boolean): Promise<Target | Error> {
  const { roots, sessionThreads } = bot.store.getState()
  const threadId = input.threadId ?? sessionThreads[input.sessionId ?? '']
  const session = threadId && roots[threadId]
  if (!session || !threadId || sessionThreads[session] !== threadId || (input.sessionId && input.sessionId !== session) || (input.callerSessionId && input.callerSessionId !== session)) return boardError('A Board belongs to the current root session in its own registered thread.')
  const info = await oc(bot, 'session.get', client => client.session.get({ sessionID: session }))
  if (info instanceof Error) return info
  const m = readMarker(info.metadata)
  if (info.parentID || !m?.dataDir || !path.isAbsolute(m.dataDir) || typeof m.fields['threadId'] !== 'string' || typeof m.fields['channelId'] !== 'string' || m.fields['threadId'] === m.fields['channelId']) return boardError('No owning Kimaki session thread for this Board.')
  const owner = path.resolve(m.dataDir)
  if (replica ? owner === path.resolve(bot.dataDir) || !bot.peerDataDirs.includes(owner) : owner !== path.resolve(bot.dataDir) || m.fields['threadId'] !== threadId) return boardError('Use the Kimaki that owns this session to publish its Board.')
  const thread = await bot.discord.channels.fetch(threadId, { force: true }).catch(() => null)
  if (!thread?.isThread() || !thread.parentId || thread.archived || thread.locked) return boardError('Board needs an accessible, unlocked thread.')
  if (!replica && m.fields['channelId'] !== thread.parentId) return boardError('Board thread does not match its registered project channel.')
  const project = await projectOf(bot, thread.parentId)
  if (!project || project instanceof Error || project.channel_type !== 'text' || (project.guild_id && project.guild_id !== thread.guildId)) return boardError('No registered text project for this Board.')
  return { thread, session, project: project.directory, owner }
}

async function peerCall(dir: string, route: 'panel.pull' | 'panel.copy' | 'panel.choose', sessionId: string, extra: Record<string, unknown> = {}) {
  try {
    const read = (f: string) => fs.promises.readFile(path.join(dir, f), 'utf8')
    const [token, port] = await Promise.all([read('lock-token'), read('lock-port')])
    if (!/^\d{1,5}$/.test(port.trim()) || +port < 1 || +port > 65535) return null
    const r = await fetch(`http://127.0.0.1:${Number(port)}/kimaki/${route}`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, ...extra }), signal: AbortSignal.timeout(30_000) })
    return r.ok ? await r.json() as unknown : null
  } catch { return null }
}

const blank = (t: Target): Row => ({ thread_id: t.thread.id, session_id: t.session, version: 0, digest: null, message_id: null, attachment_id: null, create_nonce: null, create_version: null, applied: 0, title: null, body: null, bound_root: null, bound_file: null, with_todos: false, steps: null, todo_at: 0, with_changes: false, changes: null, with_tests: false, tests: null })
const delivery = ({ version, message_id, attachment_id, create_nonce, create_version, applied }: Row) => ({ version, message_id, attachment_id, create_nonce, create_version, applied })
const load = async (bot: Bot, t: Target) => (await bot.db.select().from(table).where(eq(table.thread_id, t.thread.id)))[0] ?? blank(t)
const save = (bot: Bot, row: Row) => bot.db.insert(table).values(row).onConflictDoUpdate({ target: table.thread_id, set: row })
const missing = (e: unknown) => e instanceof DiscordAPIError && e.code === RESTJSONErrorCodes.UnknownMessage

export const BOARD_ACTION_PREFIX = 'board:'
type Choice = { block: string; option: string; label: string; send: string; style: 'primary' | 'secondary' | 'danger' }
function boardActions(markdown: string) {
  const blocks: Array<{ id: string; options: Choice[] }> = []
  for (const segment of splitBoard(markdown)) {
    if (segment.fence?.kind !== 'actions') continue
    const parsed = parseBlock('actions', segment.fence.body)
    if (!('block' in parsed) || parsed.block.kind !== 'actions' || !parsed.block.id) continue
    const id = parsed.block.id
    blocks.push({ id, options: parsed.block.options.map((o) => ({ block: id, option: o.id, label: o.label, send: o.send, style: o.style })) })
  }
  return blocks
}
const STYLE = { primary: ButtonStyle.Success, secondary: ButtonStyle.Secondary, danger: ButtonStyle.Danger } as const
const bodyOf = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, '')
function boardButtons(text: string) {
  const v = /^---\n[\s\S]*?^actions: 2$[\s\S]*?\n---\n/m.test(text) ? /^v: (\d+)$/m.exec(text)?.[1] : undefined
  return boardActions(bodyOf(text)).slice(0, 5).map((b) => ({
    type: ComponentType.ActionRow,
    components: b.options.map((o) => ({ type: ComponentType.Button, custom_id: `${BOARD_ACTION_PREFIX}${v ? `${v}:` : ''}${o.block}:${o.option}`, label: o.label, style: STYLE[o.style] })),
  }))
}

const STALE_NONCE_MS = 10 * 60_000
async function display(bot: Bot, t: Target, row: Row, text: string | null, pin: boolean) {
  let prior = row.message_id ? await t.thread.messages.fetch({ message: row.message_id, force: true }).catch((e: unknown) => missing(e) ? null : Promise.reject(e)) : null
  if (!prior && row.create_nonce) {
    const recent = await t.thread.messages.fetch({ limit: 100, cache: false })
    prior = recent.find(m => m.author.id === bot.discord.user?.id && m.nonce === row.create_nonce) ?? null
    if (prior) {
      row.message_id = prior.id
      const file = prior.attachments.first()
      const confirmed = text !== null && row.create_version === row.version && prior.attachments.size === 1 && file?.name === BOARD_NAME && file.size === Buffer.byteLength(text)
      row.applied = confirmed ? row.version : 0
      row.attachment_id = confirmed ? file.id : null
    } else if (Date.now() - Number.parseInt(row.create_nonce.split('.')[0]!, 36) > STALE_NONCE_MS) {
      row.create_nonce = null
      row.create_version = null
    } else if (recent.size === 100 && recent.last()!.createdTimestamp >= Number.parseInt(row.create_nonce.split('.')[0]!, 36)) {
      return boardError('Cannot confirm the previous Board creation in recent thread history. Check the existing carrier before retrying.')
    }
  }
  if (prior && (prior.channelId !== t.thread.id || prior.author.id !== bot.discord.user?.id)) return boardError('The existing Board message is not owned by this bot.')
  if (text === null) {
    if (prior) {
      if (prior.pinned) await prior.unpin()
      await prior.delete().catch((e: unknown) => { if (!missing(e)) throw e })
    }
    row.message_id = null
    row.attachment_id = null
  } else if (!prior || row.applied !== row.version) {
    const body = { content: `Board updated · ${row.title}`, flags: MessageFlags.SuppressEmbeds, allowed_mentions: { parse: [] }, attachments: [{ id: '0', filename: BOARD_NAME }], ...(pin && { components: boardButtons(text) }) }
    const files = [{ name: BOARD_NAME, contentType: 'text/markdown; charset=utf-8', data: Buffer.from(text) }]
    let edited = prior?.id
    let sent: unknown = prior && await bot.discord.rest.patch(Routes.channelMessage(t.thread.id, prior.id), { body, files }).catch((e: unknown) => missing(e) ? null : Promise.reject(e))
    if (!sent) {
      edited = undefined
      if (pin && !row.applied && !row.create_nonce) {
        const recent = await t.thread.messages.fetch({ limit: 100, cache: false })
        if (!recent.some(m => m.author.id === bot.discord.user?.id)) return boardError('The owning bot needs an earlier post in this thread before it can publish a Board.')
      }
      const nonce = row.create_nonce ?? `${Date.now().toString(36)}.${crypto.randomBytes(8).toString('hex')}`
      row.message_id = null
      row.create_nonce = nonce
      row.create_version = row.version
      await save(bot, row)
      sent = await bot.discord.rest.post(Routes.channelMessages(t.thread.id), { body: { ...body, nonce, enforce_nonce: true }, files })
    }
    const result = z.object({ id: z.string(), channel_id: z.literal(t.thread.id), author: z.object({ id: z.literal(bot.discord.user!.id) }), attachments: z.tuple([z.object({ id: z.string(), filename: z.literal(BOARD_NAME), size: z.literal(Buffer.byteLength(text)) })]) }).safeParse(sent)
    if (!result.success || (edited && (edited !== result.data.id || row.attachment_id === result.data.attachments[0].id))) return boardError('Transport did not confirm replacement of the Board attachment. Retry after checking peer support.')
    row.message_id = result.data.id
    row.attachment_id = result.data.attachments[0].id
    if (!edited) prior = null
  }
  row.create_nonce = null
  row.create_version = null
  row.applied = row.version
  await save(bot, row)
  if (text !== null && pin && !prior?.pinned && row.message_id) await t.thread.messages.pin(row.message_id)
  return row.message_id
}

const composed = (row: Row) => row.body === null ? null : boardWithSection(boardWithSection(boardWithSteps(row.body, row.steps), 'Changes', row.with_changes ? row.changes : null), 'Tests', row.with_tests ? row.tests : null)
async function refreshChanges(project: string, row: Row) {
  if (!row.with_changes || row.body === null) return
  const rest = Buffer.byteLength(boardWithSection(boardWithSteps(row.body, row.steps), 'Tests', row.with_tests ? row.tests : null)) + Buffer.byteLength(row.title ?? '') + 120
  const blocks = await changeBlocks(project, Math.min(8 * 1024, BOARD_LIMIT - rest))
  if (blocks !== null) row.changes = blocks
}

export type WorkspaceBoards = ReturnType<typeof createWorkspaceBoards>
export function createWorkspaceBoards({ pin, delayMs = 10_000 }: { pin: boolean; delayMs?: number }) {
  let closed = false
  const chain = new Map<string, Promise<unknown>>()
  function serial<T>(thread: string, fn: () => Promise<T>): Promise<T | Error> {
    const run = (chain.get(thread) ?? Promise.resolve()).then(() => closed ? Promise.reject(new Error()) : fn()).catch(() => boardError('Board operation failed. Check the bot permissions and retry the same publication.'))
    chain.set(thread, run)
    void run.finally(() => { if (chain.get(thread) === run) chain.delete(thread) })
    return run
  }
  function inThread<T>(bot: Bot, input: { sessionId?: string; threadId?: string; callerSessionId?: string }, replica: boolean, fn: (t: Target) => Promise<T | Error>) {
    const id = input.threadId ?? bot.store.getState().sessionThreads[input.sessionId ?? '']
    if (!id) return Promise.resolve(boardError('No local session thread for this Board.'))
    return serial(id, async () => {
      const t = await target(bot, input, replica)
      if (t instanceof Error) return t
      if (t.thread.id !== id) return boardError('The session thread changed. Retry in its current thread.')
      return fn(t)
    })
  }
  type Watch = { session: string; file: string | null; root: string | null; todos: boolean; changes: boolean; tests: boolean; lastTests?: { value: string; at: number }; timer?: ReturnType<typeof setTimeout>; watcher?: fs.FSWatcher; pending?: { value: string; at: number }; calls: Map<string, { tool: string; steps?: string; edited?: boolean; command?: string }> }
  const watches = new Map<string, Watch>()
  const disarm = (thread: string) => {
    const w = watches.get(thread)
    if (w) { w.watcher?.close(); clearTimeout(w.timer); watches.delete(thread) }
  }
  const opened = new Map<string, number>()
  async function publish(bot: Bot, t: Target, row: Row, prior: Row, open = false): Promise<Result | Error> {
    const body = composed(row)
    const probe = body === null ? null : renderBoard(row.title!, body, prior.version || 1)
    if (probe instanceof Error) return probe
    row.digest = probe?.digest ?? null
    const changed = row.digest !== prior.digest
    row.version = prior.version + Number(changed)
    if (!Number.isSafeInteger(row.version)) return boardError('Board version limit reached.')
    if (open && changed) opened.set(row.thread_id, row.version)
    const doc = body === null ? null : renderBoard(row.title!, body, row.version, opened.get(row.thread_id) === row.version)
    if (doc instanceof Error) return doc
    const notes = probe?.notes.length ? { notes: probe.notes } : {}
    if (!row.version) return { threadId: row.thread_id, v: 0, messageId: null, changed: false, peersPending: 0, ...notes }
    await save(bot, row)
    arm(bot, row)
    const shown = await display(bot, t, row, doc?.text ?? null, pin)
    if (shown instanceof Error) return shown
    const answers = await Promise.all(bot.peerDataDirs.map(dir => peerCall(dir, 'panel.copy', t.session)))
    const pending = answers.filter(r => !r || typeof r !== 'object' || !('v' in r) || r.v !== row.version)
    const why = pending.map(r => r && typeof r === 'object' && 'error' in r && typeof r.error === 'string' ? `Peer copy: ${r.error.slice(0, 300)}` : 'Peer copy: the peer Kimaki did not answer.')
    const all = [...(probe?.notes ?? []), ...new Set(why)]
    return { threadId: row.thread_id, v: row.version, messageId: shown, changed, peersPending: pending.length, ...(all.length && { notes: all }) }
  }
  function schedule(bot: Bot, thread: string, w: Watch) {
    if (w.timer || closed) return
    w.timer = setTimeout(() => {
      w.timer = undefined
      void serial(thread, async () => {
        if (watches.get(thread) !== w) return
        const t = await target(bot, { sessionId: w.session }, false)
        if (t instanceof Error || t.thread.id !== thread) return
        const old = await load(bot, t), row = { ...old }
        if (row.session_id !== t.session || row.body === null) return
        if (row.bound_file) {
          if (!row.bound_root) return
          const file = await readBoardFile(t.project, row.bound_file, row.bound_root)
          if (file instanceof Error) return
          const safe = renderBoard(row.title!, file.body, row.version)
          if (safe instanceof Error) return
          row.body = safe.body
        }
        if (row.with_todos && w.pending && w.pending.at >= row.todo_at) { row.steps = w.pending.value; row.todo_at = w.pending.at; delete w.pending }
        if (row.with_tests && w.lastTests) { row.tests = w.lastTests.value; delete w.lastTests }
        await refreshChanges(t.project, row)
        if (row.body === old.body && row.steps === old.steps && row.todo_at === old.todo_at && row.changes === old.changes && row.tests === old.tests && row.applied === row.version) return
        const r = await publish(bot, t, row, old)
        if (r instanceof Error || r.peersPending) log.warn('A bound Board update was not fully delivered; retry the Board command.')
        else if (r.notes) log.warn(`Bound Board blocks: ${r.notes.join(' ')}`)
      })
    }, delayMs)
    w.timer.unref()
  }
  function arm(bot: Bot, row: Row) {
    const id = row.thread_id, prev = watches.get(id)
    if (prev && row.body !== null && prev.session === row.session_id && prev.root === row.bound_root && prev.file === row.bound_file && prev.todos === row.with_todos && prev.changes === row.with_changes && prev.tests === row.with_tests) return
    disarm(id)
    if (closed || !row.body || (!row.bound_file && !row.with_todos && !row.with_changes && !row.with_tests)) return
    const w: Watch = { session: row.session_id, root: row.bound_root, file: row.bound_file, todos: row.with_todos, changes: row.with_changes, tests: row.with_tests, calls: new Map() }
    watches.set(id, w)
    if (w.file && w.root) {
      const file = path.join(w.root, w.file)
      try {
        w.watcher = fs.watch(path.dirname(file), { persistent: false }, (_e, name) => { if (!name || name === path.basename(file)) schedule(bot, id, w) })
        w.watcher.on('error', () => { log.warn('Board file watcher unavailable; OpenCode edits still trigger refresh.') })
      } catch { log.warn('Board directory unavailable for watching.') }
      schedule(bot, id, w)
    }
  }
  function observe(bot: Bot, e: V2Event) {
    if (!watches.size || !('sessionID' in e.data)) return
    const session = e.data.sessionID, thread = bot.store.getState().sessionThreads[session], w = thread && watches.get(thread)
    if (!w || w.session !== session || bot.store.getState().roots[thread] !== session) return
    if (w.changes && (e.type === 'session.execution.succeeded' || e.type === 'session.execution.failed' || e.type === 'session.execution.interrupted')) return schedule(bot, thread, w)
    if (e.type !== 'session.tool.input.started' && e.type !== 'session.tool.called' && e.type !== 'session.tool.success' && e.type !== 'session.tool.failed') return
    const key = `${e.data.assistantMessageID}:${e.data.id}`
    if (e.type === 'session.tool.input.started') {
      if ((w.todos && e.data.name === 'todowrite') || ((w.file || w.changes) && fileEditTool(e.data.name)) || (w.tests && e.data.name === 'shell')) {
        if (w.calls.size >= 128) w.calls.delete(w.calls.keys().next().value!)
        w.calls.set(key, { tool: e.data.name })
      }
      return
    }
    const call = w.calls.get(key)
    if (!call) return
    if (e.type === 'session.tool.called') {
      if (call.tool === 'todowrite') call.steps = publicTodoSteps(e.data.input) ?? undefined
      else if (call.tool === 'shell') { const command = e.data.input?.['command']; if (isTestCommand(command) && e.data.input?.['background'] !== true) call.command = command; else w.calls.delete(key) }
      else if (w.changes) call.edited = true
      else if (w.file && w.root && e.location) call.edited = extractEditedFiles({ tool: call.tool, input: e.data.input, directory: e.location.directory }).includes(path.join(w.root, w.file))
      return
    }
    w.calls.delete(key)
    if (call.command !== undefined) {
      const output = (e.data.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
      const block = output.length <= 4 * 1024 * 1024 ? testsBlock(call.command, output) : null
      if (block && (!w.lastTests || e.created >= w.lastTests.at)) { w.lastTests = { value: block, at: e.created }; schedule(bot, thread, w) }
      return
    }
    if (e.type !== 'session.tool.success') return
    if (call.steps !== undefined && (!w.pending || e.created >= w.pending.at)) w.pending = { value: call.steps, at: e.created }
    if (call.edited || w.pending) schedule(bot, thread, w)
  }
  const live = new Map<string, { session: string; v: number; tools: Map<string, string>; current?: Record<string, unknown>; timer?: ReturnType<typeof setTimeout>; next?: Record<string, unknown>; busy?: boolean }>()
  const hasNow = (markdown: string) => splitBoard(markdown).some(s => s.fence?.kind === 'step' && (() => { const p = parseBlock('step', s.fence!.body); return 'block' in p && p.block.id === 'now' })())
  const label = (v: unknown) => typeof v === 'string' && v.length < 512 ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || null : null
  function pushLive(bot: Bot, thread: string, block: Record<string, unknown>) {
    const l = live.get(thread)
    if (!l) return
    l.next = block
    l.current = block
    if (l.timer || l.busy) return
    l.timer = setTimeout(async () => {
      l.timer = undefined
      const body = l.next
      if (!body || live.get(thread) !== l) return
      delete l.next
      l.busy = true
      await bot.discord.rest.put(`/channels/${thread}/board/blocks/now`, { body: { v: l.v, block: body } }).catch((e: unknown) => {
        if (e instanceof DiscordAPIError && [400, 403, 404, 409, 413].includes(Number(e.status))) live.delete(thread)
        else log.warn(`live Board step in ${thread} not sent`, e as Error)
      })
      l.busy = false
      if (l.next) pushLive(bot, thread, l.next)
    }, 300)
    l.timer.unref()
  }
  function observeLive(bot: Bot, e: V2Event) {
    if (!live.size || !('sessionID' in e.data)) return
    const thread = bot.store.getState().sessionThreads[e.data.sessionID], l = thread && live.get(thread)
    if (!l || l.session !== e.data.sessionID) return
    const at = new Date('created' in e ? e.created : Date.now()).toISOString()
    if (e.type === 'session.tool.input.started') { l.tools.set(e.data.id, e.data.name); if (l.tools.size > 64) l.tools.delete(l.tools.keys().next().value!) }
    else if (e.type === 'session.tool.called') {
      const tool = l.tools.get(e.data.id)?.slice(0, 40)
      const text = label(e.data.input?.['description']) ?? (tool ? `Using ${tool}` : null)
      if (text && publicBoardText(text)) pushLive(bot, thread, { kind: 'step', id: 'now', label: text, state: 'running', ...(tool && { tool }), started: at })
    } else if (e.type === 'session.tool.failed' && l.current?.['state'] === 'running') pushLive(bot, thread, { ...l.current, state: 'failed', ended: at })
    else if (e.type === 'session.execution.succeeded' || e.type === 'session.execution.failed' || e.type === 'session.execution.interrupted') {
      pushLive(bot, thread, { kind: 'step', id: 'now', label: e.type === 'session.execution.succeeded' ? 'Finished this turn' : e.type === 'session.execution.failed' ? 'This turn failed' : 'Stopped', state: e.type === 'session.execution.succeeded' ? 'done' : e.type === 'session.execution.failed' ? 'failed' : 'skipped', ended: at })
    }
  }
  const chosen = new Map<string, string>()
  async function choose(bot: Bot, input: z.infer<typeof chooseInput>): Promise<{ ok: true } | Error> {
    return inThread(bot, { sessionId: input.sessionId }, false, async t => {
      const row = await load(bot, t)
      const markdown = row.session_id === t.session && row.version && row.applied === row.version ? composed(row) : null
      const block = markdown ? boardActions(markdown).find(b => b.id === input.block) : undefined
      const option = block?.options.find(o => o.option === input.option)
      if (!option || (input.v !== undefined && input.v !== row.version)) return boardError('This choice is no longer on the Board.')
      const key = `${row.thread_id}:${row.version}:${input.block}`
      const first = chosen.get(key)
      if (first) return boardError(first === input.userId ? 'You already chose.' : 'Someone already chose on this Board.')
      chosen.set(key, input.userId)
      if (chosen.size > 1000) chosen.delete(chosen.keys().next().value!)
      const sent = await send(bot, { threadId: t.thread.id, prompt: option.send, user: [input.userId] })
      if (sent instanceof Error) { chosen.delete(key); return sent }
      return { ok: true as const }
    })
  }
  return {
    choose,
    async click(bot: Bot, interaction: ButtonInteraction) {
      if (!bot.store.getState().roots[interaction.channelId]) return
      await interaction.reply({ content: 'This Board is closed. Write your answer in the thread.', flags: MessageFlags.Ephemeral }).catch(() => undefined)
    },
    async start(bot: Bot) {
      const off = bot.opencode.subscribe(e => { observe(bot, e); if (!pin) observeLive(bot, e) })
      for (const row of await bot.db.select().from(table)) {
        if (!row.body || (!row.bound_file && !row.with_todos && !row.with_changes && !row.with_tests)) continue
        arm(bot, row)
      }
      return async () => { closed = true; off(); for (const l of live.values()) clearTimeout(l.timer); live.clear(); for (const id of watches.keys()) disarm(id); await Promise.allSettled([...chain.values()]) }
    },
    async change(bot: Bot, input: Input) {
      return inThread(bot, input, false, async t => {
        const old = await load(bot, t), row = { ...blank(t), ...delivery(old) }
        if (input.op !== 'clear') {
          row.title = input.title ?? (old.session_id === t.session ? old.title : null) ?? 'Workspace Board'
          if (input.file !== undefined) {
            const file = await readBoardFile(t.project, input.file)
            if (file instanceof Error) return file
            row.body = file.body
            if (input.op === 'bind') { row.bound_root = file.root; row.bound_file = input.file }
          } else if (input.op === 'set' && input.markdown !== undefined) row.body = input.markdown
          if (row.body === null) return boardError('Supply a Board body.')
          const safe = renderBoard(String(row.title), row.body, old.version || 1)
          if (safe instanceof Error) return safe
          row.body = safe.body
          row.with_todos = input.todos === true
          if (row.with_todos && old.session_id === t.session) { row.steps = old.steps; row.todo_at = old.todo_at }
          row.with_changes = input.changes === true
          row.with_tests = input.tests === true
          if (row.with_tests && old.session_id === t.session) row.tests = old.tests
          await refreshChanges(t.project, row)
        }
        return publish(bot, t, row, old, input.op !== 'clear' && input.open === true)
      })
    },
    async pull(bot: Bot, sessionId: string): Promise<Published | Error> {
      const t = await target(bot, { sessionId }, false)
      if (t instanceof Error) return t
      const row = await load(bot, t)
      if (!row.version || row.applied !== row.version || row.session_id !== sessionId) return boardError('No confirmed published Board for this session. Retry the owning command.')
      return { v: row.version, doc: row.body === null ? null : { title: row.title!, markdown: composed(row)!, ...(opened.get(row.thread_id) === row.version && { open: true as const }) } }
    },
    async copy(bot: Bot, sessionId: string) {
      return inThread(bot, { sessionId }, true, async t => {
        const pulled = publicState.safeParse(await peerCall(t.owner, 'panel.pull', sessionId))
        if (!pulled.success) return boardError('Board owner is unavailable.')
        const { v, doc } = pulled.data, old = await load(bot, t)
        const parsed = doc && renderBoard(doc.title, doc.markdown, v, doc.open === true)
        if (parsed instanceof Error) return parsed
        const digest = parsed?.digest ?? null
        if (v < old.version || (v === old.version && digest !== old.digest)) return boardError('Refused stale or conflicting Board version.')
        const row = { ...blank(t), ...delivery(old), title: doc?.title ?? null, version: v, digest }
        await save(bot, row)
        const show = (r: Row, text: string | null) => display(bot, t, r, text, pin).catch((e: unknown) => e instanceof DiscordAPIError ? boardError(`The hub refused the Board (${e.status}): ${e.message}`) : e instanceof Error ? e : new Error(String(e)))
        let shown = await show(row, parsed?.text ?? null)
        if (shown instanceof Error && parsed && (doc?.open || parsed.actions)) {
          const plain = renderBoard(doc!.title, doc!.markdown, v, false, false)
          if (!(plain instanceof Error)) shown = await show({ ...row, applied: 0 }, plain.text)
        }
        if (shown instanceof Error) return shown
        if (!pin && parsed && hasNow(parsed.body)) live.set(t.thread.id, { session: t.session, v, tools: live.get(t.thread.id)?.tools ?? new Map() })
        else live.delete(t.thread.id)
        return { v, messageId: shown }
      })
    },
  }
}

export const boardActionRoutes: InteractionRoutes = { buttons: { [BOARD_ACTION_PREFIX]: (bot, interaction) => bot.features.boards.click(bot, interaction) } }
