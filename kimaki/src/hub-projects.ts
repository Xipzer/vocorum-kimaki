import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { API } from '@discordjs/core/http-only'
import * as orm from 'drizzle-orm'
import { Events } from 'discord.js'

import { peerFolders } from './askers.ts'
import { boundChannel, hubProjects, keepBound, keepProjectsRoot } from './bound-channels.ts'
import { isCoordinatorChannel, type Bot } from './bot.ts'
import { setCoordinatorMode } from './commands/preference-commands.ts'
import { createLogger } from './logger.ts'
import { addProjectChannel, CHANNEL_SETTINGS } from './project.ts'
import * as schema from './schema.ts'
import { projectsHolding } from './sessions.ts'
import { inside } from './worktrees.ts'

const logger = createLogger('PROJECTS')
const run = promisify(execFile)
export const PROJECTS_FEATURE = 'projects'
const SCAN_DEPTH = 3
const SCAN_MS = 3_000
const MAX_CANDIDATES = 200
const SKIP = new Set(['node_modules', 'Library', 'Applications', 'snap', 'go', 'vendor', 'target', 'dist', 'build'])

type Answer = { status: 200 | 400 | 409; body: unknown }
const refuse = (status: 400 | 409, error: string): Answer => ({ status, body: { error } })

const IDE_FOLDER = /^[A-Z][a-z]+Projects$/
export function defaultProjectsRoot(home = os.homedir()) {
  const isDir = (dir: string) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true
  const ide = (fs.existsSync(home) ? fs.readdirSync(home) : []).filter((name) => IDE_FOLDER.test(name)).sort()
  return [...ide, 'Projects', 'Code'].map((name) => path.join(home, name)).find(isDir) ?? path.join(home, 'Projects')
}

export function projectsRoot(dataDir: string) {
  const chosen = hubProjects(dataDir).root ?? process.env['KIMAKI_PROJECTS_ROOT']
  return chosen ? { path: path.resolve(chosen), how: 'chosen' } : { path: defaultProjectsRoot(), how: 'default' }
}

const isRepo = (dir: string) => fs.existsSync(path.join(dir, '.git'))

function enclosingRepo(dir: string) {
  for (let up = path.dirname(dir); up !== path.dirname(up); up = path.dirname(up)) if (isRepo(up)) return up
  return null
}

async function findRepos(starts: string[]) {
  const found: string[] = []
  const until = Date.now() + SCAN_MS
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= MAX_CANDIDATES || Date.now() > until) return
    if (isRepo(dir)) return void found.push(dir)
    if (depth === 0) return
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue
      await walk(path.join(dir, entry.name), depth - 1)
    }
  }
  for (const start of starts) if (fs.existsSync(start)) await walk(start, SCAN_DEPTH)
  return [...new Set(found)]
}

async function projectRows(bot: Bot) {
  return (await bot.db.query.channel_directories.findMany({ where: { channel_type: 'text' } })).map((row) => {
    const cached = bot.discord.channels.cache.get(row.channel_id)
    return { channel_id: row.channel_id, name: cached && 'name' in cached && cached.name ? cached.name : path.basename(row.directory), directory: row.directory, guild_id: row.guild_id }
  })
}

async function guildOf(bot: Bot) {
  const rows = await projectRows(bot)
  return rows.find((row) => row.guild_id)?.guild_id ?? bot.discord.guilds.cache.first()?.id ?? null
}

async function channelFor(bot: Bot, directory: string, name: string): Promise<Answer> {
  const guildId = await guildOf(bot)
  if (!guildId) return refuse(409, 'This Kimaki is in no server yet')
  const made = await addProjectChannel({ api: new API(bot.discord.rest), db: bot.db, guildId, directory, name, machine: bot.machine })
  if (made instanceof Error) {
    logger.warn(`project channel for ${directory}`, made)
    return refuse(409, `The channel could not be made: ${made.message}`)
  }
  return { status: 200, body: { channel_id: made.channelId, directory } }
}

const SLUG_RULE = 'slug must be a-z 0-9 _ - only'
const isSlug = (slug: unknown): slug is string => typeof slug === 'string' && /^[a-z0-9_-]{1,64}$/.test(slug) && !/^-|-$/.test(slug)
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,20}$/.test(id)
const isFolder = (dir: string) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true
const isThere = (dir: string) => fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined

function realPath(dir: string): string {
  if (isThere(dir) || path.dirname(dir) === dir) {
    try {
      return fs.realpathSync.native(dir)
    } catch {
      return path.resolve(dir)
    }
  }
  return path.join(realPath(path.dirname(dir)), path.basename(dir))
}

const noProject = (bot: Bot, dir: string) => [os.homedir(), bot.dataDir].some((own) => inside({ parent: realPath(dir), candidate: realPath(own) }))

function folderOf(root: string, d: Record<string, unknown>): string | Answer {
  if (d['slug'] !== undefined) return isSlug(d['slug']) ? path.join(root, d['slug']) : refuse(400, SLUG_RULE)
  const given = d['directory']
  return typeof given === 'string' && path.isAbsolute(given) ? path.resolve(given) : refuse(400, 'slug, or directory as a full folder path')
}

async function check(bot: Bot, root: ReturnType<typeof projectsRoot>, d: Record<string, unknown>): Promise<Answer> {
  const directory = folderOf(root.path, d)
  if (typeof directory !== 'string') return directory
  const ground = realPath(directory)
  const rows = (await projectRows(bot)).map((row) => ({ channel_id: row.channel_id, guild_id: row.guild_id, directory: row.directory, ground: realPath(row.directory) }))
  const told = ({ channel_id, guild_id, directory }: (typeof rows)[number]) => ({ channel_id, guild_id, directory })
  const others = peerFolders(bot)
  const [copied] = isFolder(directory)
    ? await projectsHolding(others, directory)
    : others.filter((row) => inside({ parent: realPath(row.directory), candidate: ground })).sort((a, b) => b.directory.length - a.directory.length)
  return { status: 200, body: {
    directory,
    state: isFolder(directory) ? 'there' : isThere(directory) ? 'file' : 'free',
    git: isRepo(directory),
    inside: enclosingRepo(directory),
    channels: rows.filter((row) => row.ground === ground).map(told),
    holds: rows.filter((row) => row.ground !== ground && (inside({ parent: row.ground, candidate: ground }) || inside({ parent: ground, candidate: row.ground })))
      .map((row) => ({ ...told(row), how: inside({ parent: row.ground, candidate: ground }) ? 'around' : 'in' })),
    copied_to: copied?.channel_id ?? null,
    root,
  } }
}

async function bind(bot: Bot, root: string, d: Record<string, unknown>): Promise<Answer> {
  const { channel_id: channelId, guild_id: guildId } = d
  if (!isId(channelId) || !isId(guildId)) return refuse(400, 'channel_id and guild_id are needed')
  const directory = folderOf(root, d)
  if (typeof directory !== 'string') return directory
  if (!bot.discord.guilds.cache.has(guildId)) return refuse(409, 'This Kimaki is not in that server')
  const before = boundChannel(bot.dataDir, channelId)
  const row = await bot.db.query.channel_directories.findFirst({ where: { channel_id: channelId } })
  const has = row?.directory ?? before?.directory
  if (has && has !== directory) return refuse(409, `This channel works in ${has} already`)
  if (row) return { status: 200, body: { directory, made: before?.made ?? false } }
  const make = d['slug'] !== undefined
  if (!make && !isFolder(directory)) return refuse(409, `${directory} is not a folder on this computer`)
  if (noProject(bot, directory)) return refuse(409, `${directory} cannot be a project`)
  if (make) {
    if (!before && (isThere(directory) || (await projectRows(bot)).some((other) => path.resolve(other.directory) === directory))) return refuse(409, `A folder named ${path.basename(directory)} is in ${root} already`)
    keepBound(bot.dataDir, channelId, { directory, made: true })
    try {
      fs.mkdirSync(directory, { recursive: true })
    } catch (error) {
      keepBound(bot.dataDir, channelId, null)
      return refuse(409, `${directory} could not be made: ${(error as Error).message}`)
    }
    if (!isRepo(directory)) await run('git', ['init', '-q'], { cwd: directory, timeout: 10_000 }).catch((error: Error) => logger.warn(`git init in ${directory}`, error))
  } else keepBound(bot.dataDir, channelId, { directory, made: false })
  await bot.db.insert(schema.channel_directories).values({ channel_id: channelId, directory, channel_type: 'text', guild_id: guildId })
  logger.log(`channel ${channelId} works in ${directory}${make ? ', made for it' : ''}`)
  return { status: 200, body: { directory, made: make } }
}

async function unbind(bot: Bot, d: Record<string, unknown>): Promise<Answer> {
  const channelId = d['channel_id']
  if (!isId(channelId)) return refuse(400, 'channel_id is needed')
  const ours = boundChannel(bot.dataDir, channelId)
  const row = await bot.db.query.channel_directories.findFirst({ where: { channel_id: channelId } })
  if (row && !ours) return refuse(409, 'This channel was not made by the hub')
  if (!ours) return { status: 200, body: { removed: false } }
  await bot.db.batch([
    bot.db.update(schema.scheduled_tasks).set({ status: 'cancelled' }).where(orm.and(orm.eq(schema.scheduled_tasks.channel_id, channelId), orm.eq(schema.scheduled_tasks.status, 'planned'))),
    ...CHANNEL_SETTINGS.filter((table) => table !== schema.scheduled_tasks).map((table) => bot.db.delete(table).where(orm.eq(table.channel_id, channelId))),
    bot.db.delete(schema.channel_directories).where(orm.eq(schema.channel_directories.channel_id, channelId)),
  ])
  const shared = (await projectRows(bot)).some((other) => realPath(other.directory) === realPath(ours.directory))
  const removed = ours.made && !shared && (await removeEmpty(ours.directory))
  keepBound(bot.dataDir, channelId, null)
  logger.log(`channel ${channelId} no longer works in ${ours.directory}${removed ? ', the empty folder is gone' : ''}`)
  return { status: 200, body: { removed } }
}

const FRESH_GIT = new Set(['HEAD', 'branches', 'config', 'description', 'hooks', 'info', 'objects', 'refs'])

async function removeEmpty(directory: string): Promise<boolean> {
  try {
    const template = await run('git', ['config', '--path', '--get', 'init.templateDir'], { cwd: directory, timeout: 10_000 }).then((out) => out.stdout.trim(), () => '')
    const names = fs.readdirSync(directory)
    if (names.some((name) => name !== '.git')) return false
    const git = path.join(directory, '.git')
    if (names.length) {
      const holds = (name: string, usual: (file: string) => boolean = () => false) => fs.existsSync(path.join(git, name)) && fs.readdirSync(path.join(git, name), { recursive: true, withFileTypes: true }).some((entry) => !entry.isDirectory() && !usual(path.join(entry.parentPath, entry.name)))
      const givenHook = (file: string) => {
        const given = template && path.join(template, path.relative(git, file))
        return file.endsWith('.sample') || (!!given && fs.existsSync(given) && fs.readFileSync(given).equals(fs.readFileSync(file)))
      }
      if (!fs.lstatSync(git).isDirectory() || fs.readdirSync(git).some((name) => !FRESH_GIT.has(name)) || holds('objects') || holds('refs') || holds('hooks', givenHook)) return false
      if (/^\s*\[remote /m.test(fs.readFileSync(path.join(git, 'config'), 'utf8'))) return false
      fs.rmSync(git, { recursive: true, force: true })
    }
    fs.rmdirSync(directory)
    return true
  } catch (error) {
    logger.warn(`the folder ${directory} stays`, error as Error)
    return false
  }
}

async function coordinator(bot: Bot, d: Record<string, unknown>): Promise<Answer> {
  const { channel_id: channelId, on } = d
  if (!isId(channelId) || (on !== undefined && typeof on !== 'boolean')) return refuse(400, 'channel_id, and on as true or false')
  const row = await bot.db.query.channel_directories.findFirst({ where: { channel_id: channelId, channel_type: 'text' } })
  if (!row) return { status: 200, body: { on: null } }
  if (on !== undefined) {
    const set = await setCoordinatorMode(bot, { channelId, enabled: on })
    if (set instanceof Error) return refuse(409, set.message)
    logger.log(`coordinator mode ${on ? 'on' : 'off'} for channel ${channelId}, from the app`)
  }
  return { status: 200, body: { on: isCoordinatorChannel(bot, channelId) } }
}

function setRoot(bot: Bot, given: unknown): Answer {
  if (typeof given !== 'string' || !path.isAbsolute(given)) return refuse(400, 'path must be a full folder path')
  const root = path.resolve(given)
  if (isThere(root) && !isFolder(root)) return refuse(409, `${root} is not a folder`)
  const repo = isRepo(root) ? root : enclosingRepo(root)
  if (repo) return refuse(409, `${root} is inside a git repository (${repo})`)
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK)
  } catch (error) {
    return refuse(409, `${root} cannot be written: ${(error as Error).message}`)
  }
  keepProjectsRoot(bot.dataDir, root)
  return { status: 200, body: { root: projectsRoot(bot.dataDir) } }
}

export async function answerProjects(bot: Bot, d: Record<string, unknown>): Promise<Answer> {
  const root = projectsRoot(bot.dataDir)
  const rows = await projectRows(bot)
  const connected = new Set(rows.map((row) => path.resolve(row.directory)))
  if (d['op'] === 'list') {
    const scan = (process.env['KIMAKI_PROJECTS_SCAN'] ?? '').split(path.delimiter).filter(Boolean)
    const repos = await findRepos(scan.length ? scan : [root.path, os.homedir()])
    const candidates = repos
      .filter((dir) => !connected.has(path.resolve(dir)))
      .map((dir) => ({ path: dir, name: path.basename(dir), kind: 'git', under_root: dir.startsWith(root.path + path.sep) }))
    return { status: 200, body: { root, projects: rows.map(({ channel_id, name, directory }) => ({ channel_id, name, directory })), candidates } }
  }
  if (d['op'] === 'create') {
    const slug = d['slug']
    if (!isSlug(slug)) return refuse(400, SLUG_RULE)
    const directory = path.join(root.path, slug)
    if (fs.existsSync(directory) || connected.has(directory)) return refuse(409, `A folder named ${slug} is in ${root.path} already`)
    fs.mkdirSync(directory, { recursive: true })
    await run('git', ['init', '-q'], { cwd: directory, timeout: 10_000 }).catch((error: Error) => logger.warn(`git init in ${directory}`, error))
    return channelFor(bot, directory, slug)
  }
  if (d['op'] === 'connect') {
    const given = d['path']
    if (typeof given !== 'string' || !path.isAbsolute(given)) return refuse(400, 'path must be a full folder path')
    const from = path.resolve(given)
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) return refuse(400, `${from} is not a folder on this computer`)
    if (noProject(bot, from)) return refuse(409, `${from} cannot be a project`)
    if (connected.has(from)) return refuse(409, `${from} has a channel already`)
    let directory = from
    if (d['move'] === true) {
      if (!isRepo(from) && enclosingRepo(from)) return refuse(409, `${from} is inside another git repository (${enclosingRepo(from)}); move that one instead`)
      directory = path.join(root.path, path.basename(from))
      if (directory !== from) {
        if (fs.existsSync(directory)) return refuse(409, `A folder named ${path.basename(from)} is in ${root.path} already`)
        fs.mkdirSync(root.path, { recursive: true })
        try {
          fs.renameSync(from, directory)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
          fs.cpSync(from, directory, { recursive: true })
          fs.rmSync(from, { recursive: true, force: true })
        }
      }
    }
    return channelFor(bot, directory, path.basename(directory))
  }
  if (d['op'] === 'check') return check(bot, root, d)
  if (d['op'] === 'bind') return bind(bot, root.path, d)
  if (d['op'] === 'unbind') return unbind(bot, d)
  if (d['op'] === 'root') return setRoot(bot, d['path'])
  if (d['op'] === 'coordinator') return coordinator(bot, d)
  return refuse(400, 'op must be list, create, connect, check, bind, unbind, root or coordinator')
}

export function startHubProjects(bot: Bot) {
  let turn: Promise<unknown> = Promise.resolve()
  const inTurn = (d: Record<string, unknown>) => {
    if (d['op'] === 'list' || d['op'] === 'check') return answerProjects(bot, d)
    const mine = turn.then(() => answerProjects(bot, d))
    turn = mine.catch(() => undefined)
    return mine
  }
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'PROJECTS' || !packet.d || typeof packet.d !== 'object' || !bot.hubGateway) return
    const d = packet.d as Record<string, unknown>
    const request = d['request']
    if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request)) return
    void (async () => {
      const answer = await inTurn(d).catch((error: Error): Answer => (logger.warn('projects request', error), refuse(409, error.message.slice(0, 200))))
      const response = await fetch(`${bot.hubGateway}/hub/projects/answers/${request}`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(answer) }).catch((error: Error) => error)
      if (response instanceof Error || !response.ok) logger.warn(`projects answer not taken: ${response instanceof Error ? response.message : response.status}`)
    })()
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
