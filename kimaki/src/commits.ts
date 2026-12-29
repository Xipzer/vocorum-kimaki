import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import * as orm from 'drizzle-orm'

import { oc, type Bot } from './bot.ts'
import type { KimakiDb } from './db.ts'
import { DbError } from './errors.ts'
import { createLogger } from './logger.ts'
import { gitSocket } from './plugin/git-trace.ts'
import * as schema from './schema.ts'

const logger = createLogger('COMMITS')
const MAKES = new Set(['commit', 'cherry-pick', 'revert', 'am', 'rebase', 'merge'])
const MADE = /^(?:commit|cherry-pick|revert|am)\b|^rebase\b[^:]*\((?!start|finish|abort|continue\))[a-z]+\)|^(?:merge|pull)\b.*: Merge made/
const SETTLES_MS = 1_500
const KEPT_MS = 60_000
const MOST_LINE = 256 * 1024
const TAIL = 256 * 1024

type Run = { session: string; folder: string; makes: boolean; from: number; to: number | null }
export type Commit = typeof schema.commits.$inferSelect

export function madeIn(log: string): { hash: string; at: number }[] {
  return log.split('\n').flatMap((line) => {
    const [, hash, at, what] = /^[0-9a-f]{40,64} ([0-9a-f]{40,64}) .*> (\d+) [+-]\d{4}\t(.*)$/.exec(line) ?? []
    return hash && MADE.test(what!) ? [{ hash, at: Number(at) }] : []
  })
}

async function logOfHead(folder: string): Promise<string> {
  const own = path.join(folder, '.git')
  const place = (await fs.promises.stat(own)).isDirectory() ? own : path.resolve(folder, (await fs.promises.readFile(own, 'utf8')).replace(/^gitdir: /, '').trim())
  const file = await fs.promises.open(path.join(place, 'logs/HEAD'))
  try {
    const { size } = await file.stat(), start = Math.max(0, size - TAIL)
    return (await file.read(Buffer.alloc(size - start), 0, size - start, start)).buffer.toString('utf8')
  } finally { await file.close() }
}

export function createCommits({ db }: { db: KimakiDb }) {
  const { commits } = schema
  const runs = new Set<Run>()

  async function rootOf(bot: Bot, sessionId: string) {
    let id = sessionId
    for (let step = 0; step < 5; step++) {
      const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: id }))
      if (info instanceof Error || !info.parentID) return id
      id = info.parentID
    }
    return id
  }

  async function settle(bot: Bot, run: Run) {
    const second = (ms: number) => Math.floor(ms / 1000)
    const there = [...runs].filter((other) => other.folder === run.folder && other.makes)
    const made = madeIn(await logOfHead(run.folder)).filter(({ at }) => {
      const who = new Set(there.filter((other) => second(other.from) <= at && at <= second(other.to ?? Date.now())).map((other) => other.session))
      return second(run.from) <= at && at <= second(run.to!) && who.size === 1
    })
    if (made.length === 0) return
    const session_id = await rootOf(bot, run.session)
    await db.insert(commits).values(made.map(({ hash, at }) => ({ hash, session_id, directory: run.folder, at: new Date(at * 1000) }))).onConflictDoNothing()
  }

  function hear(bot: Bot, socket: net.Socket) {
    const run: Partial<Run> & { makes: boolean } = { makes: false }
    let rest = '', skips = false
    const line = (text: string) => {
      if (!/"event":"(?:start|cmd_name|def_param|def_repo|exit)"/.test(text)) return
      let said: Record<string, unknown>
      try { said = JSON.parse(text) } catch { return }
      const at = Date.parse(String(said['time']))
      if (said['event'] === 'start') run.from = at
      else if (said['event'] === 'cmd_name') run.makes ||= MAKES.has(String(said['name']))
      else if (said['event'] === 'def_param' && said['param'] === 'OPENCODE_SESSION_ID') run.session = String(said['value'])
      else if (said['event'] === 'def_repo') run.folder ??= String(said['worktree'])
      else if (said['event'] === 'exit') run.to = at
      if (run.makes && run.session && run.folder && run.from) runs.add(run as Run)
    }
    const ended = () => {
      if (!runs.has(run as Run)) return
      run.to ??= Date.now()
      setTimeout(() => void settle(bot, run as Run).catch((error) => {
        if (fs.existsSync((run as Run).folder)) logger.warn('a commit was not written down', error)
      }), SETTLES_MS).unref()
      setTimeout(() => runs.delete(run as Run), KEPT_MS).unref()
    }
    socket.setEncoding('utf8')
    socket.on('data', (data) => {
      const lines = (rest + String(data)).split('\n')
      rest = lines.pop()!
      for (const one of lines) { if (!skips) line(one); skips = false }
      if (rest.length > MOST_LINE) { rest = ''; skips = true }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', ended)
  }

  return {
    start(bot: Bot): () => void {
      const at = gitSocket(bot.dataDir)
      if (!at) return () => {}
      fs.rmSync(at, { force: true })
      const server = net.createServer((socket) => hear(bot, socket)).listen(at, () => fs.chmodSync(at, 0o600))
      server.on('error', (error) => logger.warn('git cannot tell of commits here', error))
      server.unref()
      return () => { server.close(); fs.rmSync(at, { force: true }) }
    },
  }
}

export type Commits = ReturnType<typeof createCommits>

export const commitsOf = (db: KimakiDb, sessionId: string, limit: number): Promise<Commit[] | DbError> =>
  db.select().from(schema.commits).where(orm.eq(schema.commits.session_id, sessionId)).orderBy(orm.desc(schema.commits.at)).limit(limit).catch((cause) => new DbError({ operation: 'read commits', cause }))
