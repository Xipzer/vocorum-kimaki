import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DiscordAPIError, GuildPremiumTier, MessageFlags, RESTJSONErrorCodes, type ButtonInteraction } from 'discord.js'
import { z } from 'zod'

import { oc, readMarker, type Bot } from './bot.ts'
import { encodedRuns, maskSecrets } from './mask-secrets.ts'
import { showsRun } from './discord-copy.ts'
import { ConfigError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { pageSecrets, textSecrets } from './page-secrets.ts'
import { send } from './prompt.ts'
import { answersKey, briefingFiles, briefingMessage, briefingTurn, endedBriefing, forgetBriefing, freshBriefing, postedBriefing, readBriefing, whilePosting } from './workspace-briefing.ts'
import { resumeAnswers } from './briefing-outbox.ts'
import { compareFiles, comparePage, compareText, readCompare } from './workspace-compare.ts'
import { givePageAnswers, resumeTurns } from './briefing-turns.ts'
import { createWorkspaceMail, isMailDecision } from './workspace-mail.ts'

const logger = createLogger('WORKSPACE')

const sessionId = z.string().min(1).max(160)
export const itemInput = z
  .object({
    op: z.enum(['put', 'show', 'close', 'site', 'form', 'email-bounced', 'email-state']),
    id: z.string().regex(/^[a-z0-9-]{1,32}$/, 'An item id is 1 to 32 of a-z, 0-9 and -'),
    sessionId: sessionId.optional(),
    threadId: z.string().regex(/^\d{1,20}$/).optional(),
    callerSessionId: sessionId.optional(),
    kind: z.enum(['html', 'doc', 'briefing', 'email']).optional(),
    title: z.string().min(1).optional(),
    file: z.string().min(1).optional(),
    show: z.boolean().optional(),
    bind: z.boolean().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    path: z.string().regex(/^\/[^\s]{0,2000}$/, 'A path starts with /').optional(),
    state: z.enum(['open', 'closed']).optional(),
    why: z.enum(['replaced', 'not needed']).optional(),
    note: z.string().min(1).max(2000).optional(),
    v: z.number().int().positive().optional(),
  })
  .strict()
  .refine((x) => !!x.sessionId !== !!x.threadId, 'Specify just one root session or thread.')
  .refine((x) => x.op !== 'put' || x.file !== undefined, 'Give the file to publish.')
  .refine((x) => (x.op === 'form') === (x.state !== undefined) && (x.why === undefined || x.state === 'closed'), 'Say whether the form is open or closed; why goes with closed.')
  .refine((x) => (x.op === 'email-bounced') === (x.note !== undefined), 'Say in note what came back.')
  .refine((x) => x.kind !== 'email' || (x.op === 'put' && x.bind !== true), 'An email draft is published with put, and each version by hand.')
  .refine((x) => x.op !== 'site' || x.port !== undefined, 'Give the port the site listens on.')
  .refine((x) => x.op === 'site' || (x.port === undefined && x.path === undefined), 'port and path go with site.')
  .refine((x) => x.bind === undefined || x.op === 'put', 'bind goes with put.')
export type ItemInput = z.infer<typeof itemInput>
export type ItemReceipt = { id: string; v?: number; closed?: boolean; unchanged?: boolean; shown?: boolean; bound?: boolean; state?: string; note?: string; words?: string; form?: 'open' | 'closed'; url?: string; site?: unknown }

const TYPES: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html',
  '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
}
const TEXT = /^(text\/|application\/json$)/
const SCAN_PIECE = 4 * 1024 * 1024
const PAGE_PIECE = 64 * 1024 * 1024
const SCAN_OVERLAP = 4096
const SCAN_EDGE = 1024

const refuse = (reason: string) => new ConfigError({ reason })
export const NO_BRIEFING_HUB = 'This Vocorum hub has no Briefing yet: ask in the chat (see the briefing skill).'

export const NO_COMPARE_HUB = 'This Vocorum hub cannot draw things compared yet: it needs an update. Write a page yourself, or say it in the chat.'

async function resolveNamed(directory: string, name: string) {
  const expanded = name === '~' || name.startsWith('~/') ? path.join(os.homedir(), name.slice(1)) : name
  const here = await resolveItemFile({ directory, file: expanded })
  return here instanceof Error ? resolveItemFile({ directory: os.homedir(), file: expanded }).then((home) => (home instanceof Error ? here : home)) : here
}

function questionnaire(t: { directory: string }, input: ItemInput, file: { absolute: string; type: string }, pictures: 'inline' | 'count') {
  if (input.kind === 'doc') return Promise.resolve(null)
  if (file.type !== 'application/json') return Promise.resolve(input.kind === 'briefing' ? refuse('A Briefing is a .json file.') : null)
  const resolve = async (name: string) => (/\.(png|jpe?g|gif|webp)$/i.test(name) ? resolveNamed(t.directory, name) : refuse('a picture is a PNG, JPEG, GIF or WebP file.'))
  return readBriefing({ absolute: file.absolute, said: input.kind === 'briefing', pictures, resolve })
}

function compared(bot: Pick<Bot, 'dataDir'>, t: { directory: string }, input: ItemInput, file: { absolute: string; type: string }, pictures: 'all' | 'first') {
  if (input.kind || file.type !== 'application/json') return null
  return readCompare({ absolute: file.absolute, directory: t.directory, pictures, store: path.join(bot.dataDir, 'workspace-pictures'), resolve: (name) => resolveNamed(t.directory, name) })
}

export async function resolveItemFile({ directory, file }: { directory: string; file: string }): Promise<ConfigError | { absolute: string; type: string; size: number }> {
  const type = TYPES[path.extname(file).toLowerCase()]
  if (!type) return refuse(`A Workspace item is one of: ${Object.keys(TYPES).join(' ')}`)
  const failed = () => refuse('Cannot publish this file. Use a regular file inside the session folder or the temp folder, with no hidden folder in its path.')
  try {
    const absolute = await fs.promises.realpath(path.resolve(directory, file))
    const roots = await Promise.all([directory, os.tmpdir()].map((root) => fs.promises.realpath(root).catch(() => null)))
    const root = roots.find((candidate) => candidate && candidate !== path.parse(candidate).root && absolute.startsWith(candidate + path.sep))
    if (!root || path.relative(root, absolute).split(path.sep).some((part) => part.startsWith('.'))) return failed()
    const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) return failed()
      if (stat.size === 0) return refuse('The file is empty.')
      return { absolute, type, size: stat.size }
    } finally {
      await handle.close()
    }
  } catch {
    return failed()
  }
}

type Place = { line: number; name: string }
export async function inspectFile({ absolute, type }: { absolute: string; type: string }): Promise<{ digest: string; places: Place[] }> {
  const page = type === 'text/html'
  const hash = crypto.createHash('sha256')
  const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const piece = Buffer.alloc(page ? Math.min((await handle.stat()).size + 1, PAGE_PIECE) : SCAN_PIECE)
    let position = 0
    let hashed = 0
    let lines = 1
    let places: Place[] = []
    for (;;) {
      const { bytesRead } = await handle.read(piece, 0, piece.length, position)
      if (bytesRead === 0) break
      const last = bytesRead < piece.length
      hash.update(piece.subarray(hashed - position, bytesRead))
      hashed = position + bytesRead
      if (TEXT.test(type) && places.length === 0) {
        const raw = piece.subarray(0, bytesRead).toString('utf8')
        let text = ''
        let from = 0
        for (const run of encodedRuns(raw)) {
          text += raw.slice(from, run.index) + ' '.repeat(run[0].length)
          from = run.index + run[0].length
        }
        text += raw.slice(from)
        const judged = text.slice(position === 0 ? 0 : SCAN_EDGE, last ? text.length : text.length - SCAN_EDGE)
        let counted = 0, line = 0
        const linesTo = (at: number) => {
          if (at < counted) counted = line = 0
          for (let next = judged.indexOf('\n', counted); next !== -1 && next < at; next = judged.indexOf('\n', next + 1)) line++, counted = next + 1
          return line
        }
        places = (page ? pageSecrets(judged) : textSecrets(judged)).map(({ at, name }) => ({ line: lines + linesTo(at), name }))
        lines += linesTo(judged.length - SCAN_OVERLAP + 2 * SCAN_EDGE)
      }
      if (last) break
      position += bytesRead - SCAN_OVERLAP
    }
    return { digest: hash.digest('hex'), places }
  } finally {
    await handle.close()
  }
}

function holdsSecret(places: Place[]) {
  const said = [...new Set(places.map(({ line, name }) => `line ${line}${name && ` beside "${name}"`}`))]
  const more = said.length > 5 ? ` and ${said.length - 5} more` : ''
  return refuse(`The file holds what looks like a secret (a key, token or password): ${said.slice(0, 5).join(', ')}${more}. Remove it and publish again.`)
}

type Target = { threadId: string; session: string; directory: string }

const sitesFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-sites.json')
export function publishedSites(bot: Pick<Bot, 'dataDir'>): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(sitesFile(bot), 'utf8'))
    return Object.fromEntries(Object.entries(saved && typeof saved === 'object' ? saved : {}).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] > 0 && entry[1] < 65536))
  } catch {
    return {}
  }
}
function keepSite(bot: Pick<Bot, 'dataDir'>, key: string, port: number | null) {
  const sites = publishedSites(bot)
  if (port === null ? !(key in sites) : sites[key] === port) return
  if (port === null) delete sites[key]
  else sites[key] = port
  const temp = `${sitesFile(bot)}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(sites), { mode: 0o600 })
  fs.renameSync(temp, sitesFile(bot))
}
export async function reservedPorts(bot: Pick<Bot, 'dataDir' | 'peerDataDirs' | 'opencode'>): Promise<Set<number>> {
  const ports = new Set<number>()
  const opencode = bot.opencode.endpoint?.url
  if (opencode) ports.add(Number(new URL(opencode).port))
  for (const dir of [bot.dataDir, ...bot.peerDataDirs]) {
    const port = Number((await fs.promises.readFile(path.join(dir, 'lock-port'), 'utf8').catch(() => '')).trim())
    if (Number.isInteger(port) && port > 0) ports.add(port)
  }
  return ports
}

const COPY_PATIENCE_MS = 20_000
const within = <T>(ms: number, work: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<null>((settle) => { timer = setTimeout(() => settle(null), ms); timer.unref() })]).finally(() => clearTimeout(timer))
}
const gone = (error: unknown) => error instanceof DiscordAPIError && (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel)
const DISCORD_FILE_MIB: Partial<Record<GuildPremiumTier, number>> = { [GuildPremiumTier.Tier2]: 50, [GuildPremiumTier.Tier3]: 100 }

async function target(bot: Bot, input: Pick<ItemInput, 'sessionId' | 'threadId' | 'callerSessionId'>, replica: boolean): Promise<Target | Error> {
  const { roots, sessionThreads } = bot.store.getState()
  const threadId = input.threadId ?? sessionThreads[input.sessionId ?? '']
  const session = threadId && roots[threadId]
  if (!session || !threadId || (input.sessionId && input.sessionId !== session) || (input.callerSessionId && input.callerSessionId !== session)) {
    return refuse('A Workspace item belongs to the root session of its own thread.')
  }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: session }))
  if (info instanceof Error) return info
  const marker = readMarker(info.metadata)
  if (info.parentID || !marker?.dataDir || !path.isAbsolute(marker.dataDir)) return refuse('No owning Kimaki session thread for this item.')
  const owner = path.resolve(marker.dataDir)
  const mine = owner === path.resolve(bot.dataDir)
  if (replica ? mine || !bot.peerDataDirs.includes(owner) : !mine) return refuse('Use the Kimaki that owns this session to publish its Workspace items.')
  return { threadId, session, directory: info.location.directory }
}

const peerCall = (dataDir: string, input: Record<string, unknown>, route = 'workspace.copy') => callPeerBot({ dataDir, route, input, timeoutMs: 120_000 })

export const ITEM_ACTION_PREFIX = 'ws:'

async function press(bot: Bot, interaction: ButtonInteraction) {
  const [item = '', version = '', action = ''] = interaction.customId.slice(ITEM_ACTION_PREFIX.length).split(':')
  if (!bot.hubGateway || !bot.store.getState().roots[interaction.channelId] || !/^[A-Za-z0-9_-]{1,64}$/.test(action)) return
  const response = await fetch(`${bot.hubGateway}/hub/workspace/${interaction.channelId}/actions/${action}`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null)
  const asked: unknown = response?.ok ? await response.json().catch(() => null) : null
  const fields = asked && typeof asked === 'object' && !Array.isArray(asked) ? (asked as Record<string, unknown>) : null
  const name = fields && typeof fields['name'] === 'string' ? fields['name'] : null
  if (!fields || !name || fields['item'] !== item || String(fields['v']) !== version) return logger.warn(`action ${action} of item ${item} in thread ${interaction.channelId} could not be read`)
  const acknowledge = () => interaction.deferUpdate().catch(() => undefined)
  const user = fields['user'] && typeof fields['user'] === 'object' ? (fields['user'] as Record<string, unknown>) : {}
  const by = { ...(typeof user['id'] === 'string' && { user: user['id'] }), ...(typeof user['name'] === 'string' && user['name'] && { username: user['name'] }) }
  const answers = name === 'briefing' ? briefingTurn(item, fields['data']) : null
  const briefing = answers && fields['data'] && typeof fields['data'] === 'object' ? (fields['data'] as Record<string, unknown>)['briefing'] : null
  if (answers && typeof briefing === 'string') {
    const turn = { sessionId: bot.store.getState().roots[interaction.channelId]!, threadId: interaction.channelId, item, v: Number(version), briefing, prompt: answers, answers: answersKey((fields['data'] as Record<string, unknown>)['answers']), ...by }
    if (!(await givePageAnswers(bot, turn, acknowledge))) logger.log(`item ${item} v${version} of thread ${interaction.channelId}: sent already from the other chat`)
    return
  }
  if (name === 'email' && isMailDecision(fields['data'])) {
    const taken = await bot.features.items.mail.press(bot, { thread: interaction.channelId, item, v: Number(version) }, fields['data'], by, acknowledge)
    return void (taken || logger.warn(`the press on draft ${item} v${version} of thread ${interaction.channelId} is not for what is kept here`))
  }
  await acknowledge()
  const data = fields['data'] === null || fields['data'] === undefined ? '' : ` ${JSON.stringify(fields['data'])}`
  const result = await send(
    bot,
    { threadId: interaction.channelId, prompt: answers ?? `Workspace ${item}: ${name}${data}`, ...(by.user && { user: [by.user] }) },
    { localOnly: true, ...(by.username && { username: by.username }) },
  )
  if (result instanceof Error) logger.warn(`action ${name} of item ${item} in thread ${interaction.channelId}`, result)
  else logger.log(`item ${item} v${version} of thread ${interaction.channelId}: ${name} by ${by.username ?? 'someone'}`)
}

export const itemActionRoutes: InteractionRoutes = { buttons: { [ITEM_ACTION_PREFIX]: press } }

export function createWorkspaceItems({ delayMs = 10_000, retryMs = 60_000 }: { delayMs?: number; retryMs?: number } = {}) {
  const mail = createWorkspaceMail()
  type Sent = { digest: string; v: number; title: string | null; at: number }
  let sent: Map<string, Sent> | null = null
  const sentFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-sent.json')
  const remembered = (bot: Pick<Bot, 'dataDir'>): Map<string, Sent> => {
    if (sent) return sent
    sent = new Map()
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(sentFile(bot), 'utf8'))
      const oldest = Date.now() - 90 * 86_400_000
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { digest, v, title, at } = (entry ?? {}) as Partial<Sent>
        if (typeof digest === 'string' && typeof v === 'number' && typeof at === 'number' && at > oldest) sent.set(key, { digest, v, title: typeof title === 'string' ? title : null, at })
      }
    } catch {
    }
    return sent
  }
  const remember = (bot: Pick<Bot, 'dataDir'>, key: string, entry: Sent | null) => {
    const all = remembered(bot)
    if (entry) all.set(key, entry)
    else if (!all.delete(key)) return
    try {
      const temp = `${sentFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 })
      fs.renameSync(temp, sentFile(bot))
    } catch (error) {
      logger.warn('could not keep what was sent', error)
    }
  }

  const publishing = new Map<string, number>()
  function publishedAt(bot: Pick<Bot, 'dataDir'>, key: string): number | 'now' | null {
    return publishing.has(key) ? 'now' : (remembered(bot).get(key)?.at ?? null)
  }

  async function hub(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const key = `${t.threadId}/${input.id}`
    publishing.set(key, (publishing.get(key) ?? 0) + 1)
    try {
      return await toHub(bot, t, input)
    } finally {
      const left = publishing.get(key)! - 1
      if (left > 0) publishing.set(key, left)
      else publishing.delete(key)
    }
  }

  async function toHub(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const url = `${bot.hubGateway}/hub/workspace/${t.threadId}/items/${input.id}`
    const key = `${t.threadId}/${input.id}`
    const answer = async (response: Response | Error): Promise<Error | Record<string, unknown>> => {
      if (response instanceof Error) return refuse(`The hub did not answer: ${response.message}`)
      const body: unknown = await response.json().catch(() => null)
      const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
      const said = typeof fields['message'] === 'string' ? fields['message'] : typeof fields['error'] === 'string' ? fields['error'] : null
      if (response.status === 404 && (!said || /^not found$/i.test(said))) return refuse('This Vocorum hub does not take Workspace items yet: it needs an update. Put the result in the chat or attach the file instead.')
      if (!response.ok) return refuse(said ?? `The hub refused the item (${response.status}).`)
      return fields
    }
    if (input.op === 'site') {
      const port = input.port!
      const reserved = await reservedPorts(bot)
      if (reserved.has(port)) return refuse(`Port ${port} is Kimaki's or OpenCode's own, not a site.`)
      if (input.title && maskSecrets(input.title) !== input.title) return refuse('The title holds what looks like a secret. Change it and publish again.')
      const published = await answer(
        await fetch(url, {
          method: 'PUT',
          headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json', 'x-ws-kind': 'site', ...(input.show && { 'x-ws-show': '1' }) },
          body: JSON.stringify({ port, ...(input.path && { path: input.path }), ...(input.title && { title: input.title }) }),
          signal: AbortSignal.timeout(30_000),
        }).catch((error: Error) => error),
      )
      if (published instanceof Error) return published
      keepSite(bot, key, port)
      const v = typeof published['v'] === 'number' ? published['v'] : 0
      logger.log(`published site ${input.id} (port ${port}) to thread ${t.threadId}`)
      return { id: input.id, v, ...(input.show && { shown: true }), ...(typeof published['url'] === 'string' && { url: published['url'] }), ...(published['site'] !== undefined && { site: published['site'] }) }
    }
    if (input.op === 'email-state') return mail.stateOf(bot, t.threadId, input.id)
    if (input.op === 'email-bounced') return mail.bounced(bot, t.threadId, input.id, input.note!)
    if (input.op === 'close' && mail.has(bot, t.threadId, input.id)) {
      const ended = await mail.withdraw(bot, t.threadId, input.id)
      return ended ?? { id: input.id, closed: true }
    }
    if (input.op === 'close') {
      const closed = await answer(await fetch(url, { method: 'DELETE', headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error))
      if (closed instanceof Error) return closed
      remember(bot, key, null)
      keepSite(bot, key, null)
      logger.log(`closed item ${input.id} of thread ${t.threadId}`)
      return { id: input.id, closed: true }
    }
    if (input.op === 'form') {
      const set = await answer(await fetch(`${url}/form`, { method: 'POST', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ state: input.state, ...(input.why && { why: input.why }) }), signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error))
      if (set instanceof Error) return set
      logger.log(`the form of item ${input.id} of thread ${t.threadId} is ${input.state}`)
      return { id: input.id, form: input.state! }
    }
    const look = async (): Promise<Error | ItemReceipt> => {
      const response = await fetch(`${url}/show`, { method: 'POST', headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error)
      if (!(response instanceof Error) && response.status === 404) remember(bot, key, null)
      const shown = await answer(response)
      if (shown instanceof Error) return shown
      logger.log(`asked the reader to look at item ${input.id} of thread ${t.threadId}`)
      return { id: input.id, ...(typeof shown['v'] === 'number' && { v: shown['v'] }), shown: true }
    }
    if (input.file === undefined) return look()
    const file = await resolveItemFile({ directory: t.directory, file: input.file })
    if (file instanceof Error) return file
    if (input.kind === 'email') return mail.put(bot, { thread: t.threadId, item: input.id, file: file.absolute, attach: (name) => resolveNamed(t.directory, name) })
    const form = await questionnaire(t, input, file, 'inline')
    if (form instanceof Error) return form
    const kind = form ? 'briefing' : file.type === 'text/html' ? 'html' : 'doc'
    if (input.kind && input.kind !== kind) return refuse(kind === 'html' ? 'An .html file is a page: publish it as kind html.' : 'Kind html needs one self-contained .html file.')
    if (input.title && maskSecrets(input.title) !== input.title) return refuse('The title holds what looks like a secret. Change it and publish again.')
    const inspected = await inspectFile({ absolute: file.absolute, type: file.type })
    if (inspected.places.length > 0) return holdsSecret(inspected.places)
    const read = form ? null : await compared(bot, t, input, file, 'all')
    if (read instanceof Error) return read
    const compare = read && 'compare' in read ? read : null
    const body = form ? JSON.stringify(form) : compare ? comparePage(compare.compare) : null
    const digest = body ? crypto.createHash('sha256').update(body).digest('hex') : inspected.digest
    const before = remembered(bot).get(key)
    const show = input.show === true || input.op === 'show'
    if (before && before.digest === digest && (input.title ?? before.title) === before.title) {
      if (!show) return { id: input.id, v: before.v, unchanged: true }
      const looked = await look()
      if (!(looked instanceof Error)) return { ...looked, unchanged: true }
    }
    const put = async (as: string, type: string, sent: string | Blob) =>
      fetch(url, {
        method: 'PUT',
        headers: {
          authorization: `Bot ${bot.token}`,
          'content-type': type,
          'x-ws-kind': as,
          ...(input.title && { 'x-ws-title': encodeURIComponent(input.title) }),
          ...(show && { 'x-ws-show': '1' }),
        },
        body: sent,
        signal: AbortSignal.timeout(10 * 60_000),
      }).catch((error: Error) => error)
    let response = await put(compare ? 'compare' : kind, form ? 'application/json' : compare ? 'text/html' : file.type, body ?? (await fs.openAsBlob(file.absolute)))
    if ((form || compare) && !(response instanceof Error) && response.status === 400) {
      const said: unknown = await response.clone().json().catch(() => null)
      const words = said && typeof said === 'object' ? String((said as Record<string, unknown>)['error'] ?? (said as Record<string, unknown>)['message'] ?? '') : ''
      if (/x-ws-kind/i.test(words)) return refuse(form ? NO_BRIEFING_HUB : NO_COMPARE_HUB)
    }
    const published = await answer(response)
    if (published instanceof Error) return published
    const v = typeof published['v'] === 'number' ? published['v'] : 0
    if (form) freshBriefing(bot, t.session, input.id)
    remember(bot, key, { digest, v, title: input.title ?? before?.title ?? null, at: Date.now() })
    logger.log(`published item ${input.id} v${v} (${compare ? 'compared' : kind}, ${body?.length ?? file.size} bytes) to thread ${t.threadId}`)
    const note = [...(read && 'document' in read ? [read.document] : []), ...(compare?.notes ?? []), ...(typeof published['note'] === 'string' ? [published['note']] : [])].join('. ')
    return { id: input.id, v, ...(show && { shown: true }), ...(typeof published['url'] === 'string' && { url: published['url'] }), ...(note && { note }) }
  }

  type Posted = { message: string; digest: string; v: number; title: string | null }
  let posted: Map<string, Posted> | null = null
  const postedFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-posted.json')
  const postedItems = (bot: Pick<Bot, 'dataDir'>): Map<string, Posted> => {
    if (posted) return posted
    posted = new Map()
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(postedFile(bot), 'utf8'))
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { message, digest, v, title } = (entry ?? {}) as Partial<Posted>
        if (typeof message === 'string' && /^\d{1,20}$/.test(message) && typeof digest === 'string' && typeof v === 'number') posted.set(key, { message, digest, v, title: typeof title === 'string' ? title : null })
      }
    } catch {
    }
    return posted
  }
  const keepPosted = (bot: Pick<Bot, 'dataDir'>) => {
    try {
      const temp = `${postedFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(postedItems(bot))), { mode: 0o600 })
      fs.renameSync(temp, postedFile(bot))
    } catch (error) {
      logger.warn('could not keep what was posted', error)
    }
  }
  async function post(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const key = `${t.threadId}/${input.id}`
    const all = postedItems(bot)
    const before = all.get(key)
    if (input.op !== 'close' && !showsRun(bot, t.threadId)) return { id: input.id, ...((input.v ?? before?.v) && { v: input.v ?? before?.v }) }
    try {
      const thread = await bot.discord.channels.fetch(t.threadId)
      if (!thread?.isThread()) return refuse('This session has no thread on Discord.')
      if (input.op === 'close') {
        if (before) await thread.messages.delete(before.message).catch((error: unknown) => (gone(error) ? null : Promise.reject(error)))
        if (all.delete(key)) keepPosted(bot)
        if (before) endedBriefing(bot.dataDir, key, { answered: false })
        forgetBriefing(bot.dataDir, key)
        return { id: input.id, closed: true }
      }
      if (input.op === 'site') {
        const title = input.title ?? before?.title ?? null
        const digest = `site:${input.port}${input.path ?? '/'}`
        if (before && before.digest === digest && before.title === title) return { id: input.id, v: before.v, unchanged: true }
        const v = input.v ?? (before?.v ?? 0) + 1
        const body = { content: `Workspace · ${title ?? input.id} · live site (port ${input.port}${input.path && input.path !== '/' ? `, ${input.path}` : ''}): open it in Vocorum's Workspace`.slice(0, 2000), allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds as const }
        const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
        const message = edited ?? (await thread.send(body))
        all.set(key, { message: message.id, digest, v, title })
        keepPosted(bot)
        return { id: input.id, v }
      }
      if (input.kind === 'email') {
        const v = input.v ?? (before?.v ?? 0) + 1
        if (before?.digest === 'email') return { id: input.id, v }
        const message = await thread.send({ content: 'Workspace · An email draft to check: open it in Vocorum', allowedMentions: { parse: [] } })
        all.set(key, { message: message.id, digest: 'email', v, title: null })
        keepPosted(bot)
        return { id: input.id, v }
      }
      if (input.file === undefined) return { id: input.id, ...(before && { v: before.v }) }
      const file = await resolveItemFile({ directory: t.directory, file: input.file })
      if (file instanceof Error) return file
      const title = input.title ?? before?.title ?? null
      if (title && maskSecrets(title) !== title) return refuse('The title holds what looks like a secret. Change it and publish again.')
      const { digest, places } = await inspectFile({ absolute: file.absolute, type: file.type })
      if (places.length > 0) return holdsSecret(places)
      if (before && before.digest === digest && before.title === title) return { id: input.id, v: before.v, unchanged: true }
      const v = input.v ?? (before?.v ?? 0) + 1
      const form = await questionnaire(t, input, file, 'inline')
      if (form instanceof Error) return form
      if (form) {
        if (input.v === undefined) freshBriefing(bot, t.session, input.id)
        const pictures = briefingFiles(form, (DISCORD_FILE_MIB[thread.guild.premiumTier] ?? 10) * 1024 * 1024)
        const body = {
          ...briefingMessage({ item: input.id, title: title ?? form.title, v, form, attached: { files: pictures.files.length, left: pictures.left } }),
          files: pictures.files, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds as const,
        }
        await whilePosting(key, async () => {
          const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
          const message = edited ?? (await thread.send(body))
          all.set(key, { message: message.id, digest, v, title })
          keepPosted(bot)
          postedBriefing(bot.dataDir, key, { form, v, message: message.id, at: Date.now() })
        })
        logger.log(`posted Briefing ${input.id} v${v} in Discord thread ${t.threadId}`)
        return { id: input.id, v }
      }
      forgetBriefing(bot.dataDir, key)
      const read = await compared(bot, t, input, file, 'first')
      if (read instanceof Error) return read
      const compare = read && 'compare' in read ? read : null
      const most = (DISCORD_FILE_MIB[thread.guild.premiumTier] ?? 10) * 1024 * 1024
      const fits = file.size <= most
      const head = `Workspace · ${title ?? compare?.compare['title'] ?? input.id} · v${v}`
      const body = {
        content: compare ? `${head}\n\n${compareText(compare.compare, 1980 - head.length)}` : `${head}${fits ? '' : ` · too large for Discord (${Math.ceil(file.size / 1024 / 1024)} MB), open it on Vocorum`}`.slice(0, 2000),
        allowedMentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds as const,
        files: compare ? compareFiles(compare.compare, most) : fits ? [{ attachment: file.absolute, name: `${input.id}${path.extname(file.absolute).toLowerCase()}` }] : [],
      }
      const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
      const message = edited ?? (await thread.send(body))
      all.set(key, { message: message.id, digest, v, title })
      keepPosted(bot)
      logger.log(`posted item ${input.id} v${v} in Discord thread ${t.threadId}`)
      return { id: input.id, v }
    } catch (error) {
      return refuse(`Discord did not take the item: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`)
    }
  }

  type Bound = { session: string; directory: string; file: string }
  type Watch = Bound & { watcher?: fs.FSWatcher; timer?: ReturnType<typeof setTimeout>; retry?: ReturnType<typeof setTimeout>; running?: boolean; again?: boolean; failures: number }
  const bound = new Map<string, Watch>()
  let closed = false
  const boundFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-bound.json')
  const keepBound = (bot: Pick<Bot, 'dataDir'>) => {
    try {
      const temp = `${boundFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries([...bound].map(([key, { session, directory, file }]) => [key, { session, directory, file }]))), { mode: 0o600 })
      fs.renameSync(temp, boundFile(bot))
    } catch (error) {
      logger.warn('could not keep which items are bound', error)
    }
  }
  const disarm = (key: string) => {
    const watch = bound.get(key)
    if (!watch) return false
    watch.watcher?.close()
    clearTimeout(watch.timer)
    clearTimeout(watch.retry)
    return bound.delete(key)
  }
  function republish(bot: Bot, key: string, watch: Watch) {
    if (watch.timer || closed) return
    watch.timer = setTimeout(() => {
      watch.timer = undefined
      if (bound.get(key) !== watch) return
      if (watch.running) return void (watch.again = true)
      watch.running = true
      const [threadId = '', id = ''] = key.split('/')
      void (async () => {
        const root = bot.store.getState().roots[threadId]
        if (root && root !== watch.session) {
          if (disarm(key)) keepBound(bot)
          return
        }
        const result = await deliver(bot, { op: 'put', id, threadId, file: watch.file }).catch((error: Error) => error)
        clearTimeout(watch.retry)
        if (!(result instanceof Error)) return void (watch.failures = 0)
        if (watch.failures === 0) logger.warn(`bound item ${id} of thread ${threadId} was not published: ${result.message.slice(0, 200)}`)
        if (++watch.failures > 5 || bound.get(key) !== watch || closed) return
        watch.retry = setTimeout(() => republish(bot, key, watch), retryMs * watch.failures)
        watch.retry.unref()
      })().finally(() => {
        watch.running = false
        if (watch.again) {
          watch.again = false
          republish(bot, key, watch)
        }
      })
    }, delayMs)
    watch.timer.unref()
  }
  function arm(bot: Bot, key: string, entry: Bound) {
    const before = bound.get(key)
    if (before && before.session === entry.session && before.directory === entry.directory && before.file === entry.file) return
    disarm(key)
    if (closed) return
    const watch: Watch = { ...entry, failures: 0 }
    bound.set(key, watch)
    const absolute = path.resolve(entry.directory, entry.file)
    try {
      watch.watcher = fs.watch(path.dirname(absolute), { persistent: false }, (_event, name) => {
        if (!name || name === path.basename(absolute)) republish(bot, key, watch)
      })
      watch.watcher.on('error', () => logger.warn(`the folder of bound item ${key} can no longer be watched; publish it again to bind it`))
    } catch {
      logger.warn(`the folder of bound item ${key} cannot be watched`)
    }
  }

  async function change(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    const receipt = await deliver(bot, input)
    if (receipt instanceof Error) return receipt
    const key = `${receipt.threadId}/${input.id}`
    if (input.op === 'close' || input.bind === false) {
      if (disarm(key)) keepBound(bot)
    } else if (input.bind === true && input.file !== undefined) {
      arm(bot, key, { session: receipt.session, directory: receipt.directory, file: input.file })
      keepBound(bot)
    }
    const { threadId: _thread, session: _session, directory: _directory, ...rest } = receipt
    return bound.has(key) ? { ...rest, bound: true } : rest
  }

  async function deliver(bot: Bot, { bind: _bind, ...input }: ItemInput): Promise<Error | (ItemReceipt & Target)> {
    const t = await target(bot, input, false)
    if (t instanceof Error) return t
    const done = await publish(bot, t, input)
    return done instanceof Error ? done : { ...done, ...t }
  }

  async function publish(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const { sessionId: _session, threadId: _thread, callerSessionId: _caller, v: _v, ...rest } = input
    if (bot.hubGateway) {
      const done = await hub(bot, t, input)
      if (!(done instanceof Error) && (input.op === 'close' || input.op === 'site' || input.file !== undefined)) {
        await within(COPY_PATIENCE_MS, Promise.all(bot.peerDataDirs.map((dir) => peerCall(dir, { ...rest, sessionId: t.session, ...(done.v && { v: done.v }) }))))
      }
      return done
    }
    if (bot.peerDataDirs.length === 0) {
      if (input.op === 'close' && postedItems(bot).has(`${t.threadId}/${input.id}`)) return post(bot, t, input)
      const file = input.file !== undefined && input.op !== 'close' ? await resolveItemFile({ directory: t.directory, file: input.file }) : null
      const briefing = file && !(file instanceof Error) ? await questionnaire(t, input, file, 'count') : null
      if (briefing instanceof Error) return briefing
      if (briefing || (input.kind === 'briefing' && file instanceof Error)) return file instanceof Error ? file : post(bot, t, input)
      return refuse('Workspace items need a Vocorum hub: this session is only on Discord.')
    }
    let receipt: ItemReceipt | null = null
    let failure = 'The Kimaki on the hub is unavailable. Retry later.'
    for (const dir of bot.peerDataDirs) {
      const result = await peerCall(dir, { ...rest, sessionId: t.session })
      const data = result?.ok && result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
      if (data && typeof data['id'] === 'string') receipt = data as ItemReceipt
      else if (result && !result.ok && result.said) failure = result.said
    }
    if (!receipt) return refuse(failure)
    if (input.op === 'form' || input.op === 'email-bounced' || input.op === 'email-state') return receipt
    const here = post(bot, t, { ...input, ...(receipt.v && { v: receipt.v }) }).then((result) => {
      if (result instanceof Error) logger.warn(`item ${input.id} of thread ${t.threadId} is on the hub, not on Discord: ${result.message}`)
    })
    await within(COPY_PATIENCE_MS, here)
    return receipt
  }

  async function copy(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    const { bind: _bind, ...rest } = input
    const t = await target(bot, rest, true)
    if (t instanceof Error) return t
    if (bot.hubGateway) return hub(bot, t, rest)
    const here = await post(bot, t, rest)
    if (here instanceof Error) logger.warn(`item ${input.id} of thread ${t.threadId} was not posted on Discord: ${here.message}`)
    return here
  }

  async function list(bot: Bot): Promise<Error | { items: unknown[] }> {
    if (bot.hubGateway) {
      const response = await fetch(`${bot.hubGateway}/hub/workspace/sites`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error)
      if (response instanceof Error) return refuse(`The hub did not answer: ${response.message}`)
      if (response.status === 404) return refuse('This Vocorum hub does not list Workspace items yet: it needs an update.')
      const body: unknown = await response.json().catch(() => null)
      const items = body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items) ? (body as { items: unknown[] }).items : null
      return response.ok && items ? { items } : refuse(`The hub refused the list (${response.status}).`)
    }
    for (const dir of bot.peerDataDirs) {
      const result = await peerCall(dir, {}, 'workspace.list')
      const data = result?.ok && result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
      if (data && Array.isArray(data['items'])) return { items: data['items'] }
    }
    return refuse('Workspace items need a Vocorum hub: this Kimaki has none.')
  }

  function start(bot: Bot): () => void {
    resumeAnswers(bot)
    resumeTurns(bot)
    const stopMail = mail.start(bot)
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(boundFile(bot), 'utf8'))
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { session, directory, file } = (entry ?? {}) as Partial<Bound>
        if (!/^\d{1,20}\/[a-z0-9-]{1,32}$/.test(key) || typeof session !== 'string' || typeof directory !== 'string' || typeof file !== 'string') continue
        arm(bot, key, { session, directory, file })
        const watch = bound.get(key)
        if (watch) republish(bot, key, watch)
      }
      if (bound.size > 0) logger.log(`${bound.size} bound item(s) watched again`)
    } catch {
    }
    return () => {
      closed = true
      stopMail()
      for (const key of [...bound.keys()]) disarm(key)
    }
  }

  return { change, copy, start, list, publishedAt, mail }
}

export type WorkspaceItems = ReturnType<typeof createWorkspaceItems>
