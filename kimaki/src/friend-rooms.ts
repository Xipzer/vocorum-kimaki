import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { Events } from 'discord.js'

import type { Bot } from './bot.ts'
import { hubJson, transient } from './hub-sender.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('ROOMS')
export const roomFeatures = (system: string = process.platform): string[] => (system === 'linux' || system === 'darwin' ? ['friend-rooms'] : [])

const SOURCE = path.resolve(import.meta.dirname, '../assets/friend-rooms')
const OPS = new Set(['prove', 'shared', 'open', 'run', 'out', 'close', 'changes', 'look', 'take', 'back', 'remove', 'sweep'])
const WITH_FOLDER = new Set(['shared', 'open', 'changes', 'look', 'take', 'back'])
const WITHOUT_JOB = new Set(['prove', 'shared', 'sweep'])
const SILENT_MS = 6 * 60_000

type Reply = { status: number; body: Record<string, unknown> }
type Program = { child: ChildProcess; waiting: Map<string, (reply: Reply) => void> }
const no = (status: number, error: string): Reply => ({ status, body: { error } })
const NOT_HERE = no(404, 'No agent of this computer works in that folder, so it cannot be shared.')

async function ownFolder(bot: Bot, given: unknown): Promise<string | null> {
  if (typeof given !== 'string') return null
  const real = (at: string) => fs.promises.realpath(at).catch(() => null)
  const at = given.startsWith('~/') ? path.join(os.homedir(), given.slice(2)) : given
  const folder = path.isAbsolute(at) ? await real(at) : null
  if (!folder) return null
  const rows = await bot.db.query.channel_directories.findMany({ where: { channel_type: 'text' } })
  for (const project of new Set(rows.map((row) => row.directory))) {
    const root = await real(project)
    if (root && (folder === root || folder.startsWith(root + path.sep))) return folder
  }
  return null
}

export function createRooms(bot: Bot) {
  let program: Program | null = null

  function begin(): Program {
    const at = path.join(bot.dataDir, 'rooms-program')
    fs.rmSync(at, { recursive: true, force: true })
    fs.cpSync(SOURCE, at, { recursive: true, dereference: true })
    const { HOME, PATH, USER, TMPDIR, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(at, 'room/serve.ts'), bot.dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'], cwd: at, windowsHide: true, env: { HOME, PATH, USER, TMPDIR, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS },
    })
    const waiting: Program['waiting'] = new Map()
    const one: Program = { child, waiting }
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      try {
        const { request, status, body } = JSON.parse(line) as Reply & { request: string }
        waiting.get(request)?.({ status, body })
      } catch (error) { logger.warn('a line of the rooms is not JSON', error as Error) }
    })
    readline.createInterface({ input: child.stderr! }).on('line', (line) => logger.warn(line.slice(0, 300)))
    child.stdin!.on('error', () => undefined)
    const gone = () => {
      if (program === one) program = null
      for (const answer of waiting.values()) answer(no(410, 'The rooms on this computer ended.'))
    }
    child.once('error', (error) => { logger.warn('the rooms did not start', error); gone() })
    child.once('exit', gone)
    return one
  }

  function put(question: Record<string, unknown>): Promise<Reply> {
    const { child, waiting } = (program ??= begin())
    const request = crypto.randomUUID()
    return new Promise((resolve) => {
      const late = setTimeout(() => { logger.warn(`no answer to ${String(question['op'])}, the rooms are ended`); child.kill('SIGKILL') }, SILENT_MS)
      waiting.set(request, (reply) => { clearTimeout(late); waiting.delete(request); resolve(reply) })
      child.stdin!.write(`${JSON.stringify({ ...question, request })}\n`)
    })
  }

  return {
    async ask({ op, sum, ...given }: Record<string, unknown>): Promise<Reply> {
      if (typeof op !== 'string' || !OPS.has(op)) return no(404, 'Not found')
      if (typeof sum !== 'string' || !sum) return no(400, 'It does not say which rooms it knows')
      if (!WITHOUT_JOB.has(op) && !/^[a-f0-9]{24}$/.test(String(given['job']))) return no(400, 'No such room')
      const words = op === 'open' && typeof given['words'] === 'string'
      if (words) delete given['folder']
      else if (WITH_FOLDER.has(op)) {
        const folder = await ownFolder(bot, given['folder'])
        if (!folder) return NOT_HERE
        given['folder'] = folder
      }
      return put({ ...given, op, sum })
    },
    async stop() {
      const child = program?.child
      if (!child || child.exitCode !== null || child.signalCode !== null) return
      const gone = new Promise((resolve) => child.once('exit', resolve))
      const late = setTimeout(() => child.kill('SIGKILL'), 8000)
      child.stdin!.end()
      await gone
      clearTimeout(late)
    },
  }
}

export function startRooms(bot: Bot): () => Promise<void> {
  if (!bot.hubGateway || !roomFeatures().length) return async () => undefined
  const rooms = createRooms(bot)
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'ROOM' || !packet.d || typeof packet.d !== 'object') return
    const { request, ...question } = packet.d as Record<string, unknown>
    if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request)) return
    void (async () => {
      const reply = await rooms.ask(question).catch((error: Error) => { logger.warn('a question to the rooms failed', error); return no(500, 'That computer could not do it.') })
      for (let tries = 0; tries < 3; tries++) {
        const response = await hubJson(bot.token, `${bot.hubGateway}/hub/rooms/answers/${request}`, reply).catch(() => null)
        if (response && !transient(response.status)) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    })()
  }
  bot.discord.on(Events.Raw, onRaw)
  return async () => {
    bot.discord.off(Events.Raw, onRaw)
    await rooms.stop()
  }
}
