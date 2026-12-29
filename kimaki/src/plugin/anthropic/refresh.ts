import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type Tokens = { access: string; refresh: string; expires: number; ends?: number }
export class RefreshFailure extends Error {
  readonly definite: boolean
  constructor(message: string, definite: boolean, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RefreshFailure'
    this.definite = definite
  }
}

export type TokenRequest = (refreshToken: string, signal: AbortSignal) => Promise<Tokens | RefreshFailure>

const JOURNAL_KEEP_MS = 30 * 24 * 3_600_000
const DEAD_PROBE_MS = 24 * 3_600_000
const DEAD_REPROBE_MS = 3_600_000
const STALE_MS = 5 * 60_000

export const tokenHash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

function writeAtomic(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeSync(fd, JSON.stringify(value))
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(temp, file)
  try {
    const dir = fs.openSync(path.dirname(file), 'r')
    try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
  } catch {  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export function createRefresher({
  dir,
  request,
  now = Date.now,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  attemptTimeoutMs = 90_000,
  retryWaitsMs = [1_500, 5_000],
  log = () => undefined,
}: {
  dir: string
  request: TokenRequest
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  attemptTimeoutMs?: number
  retryWaitsMs?: readonly number[]
  log?: (line: string) => void
}) {
  const journalFile = (hash: string) => path.join(dir, 'journal', `${hash}.json`)
  const deadFile = (hash: string) => path.join(dir, 'dead', `${hash}.json`)
  const inFlight = new Map<string, Promise<Tokens | RefreshFailure>>()

  type Entry = Tokens & { at: number }
  const journaled = (hash: string): Entry | null => {
    const entry = readJson<Entry>(journalFile(hash))
    return entry && typeof entry.access === 'string' && typeof entry.refresh === 'string' && typeof entry.expires === 'number' ? entry : null
  }

  function prune() {
    for (const kind of ['journal', 'dead']) {
      let names: string[] = []
      try { names = fs.readdirSync(path.join(dir, kind)) } catch { continue }
      for (const name of names) {
        const file = path.join(dir, kind, name)
        try {
          if (now() - fs.statSync(file).mtimeMs > JOURNAL_KEEP_MS) fs.rmSync(file, { force: true })
        } catch {  }
      }
    }
  }

  const flightFile = (hash: string) => path.join(dir, 'in-flight', `${hash}.json`)

  async function ask(old: string): Promise<Tokens | RefreshFailure> {
    const hash = tokenHash(old)
    if (fs.existsSync(flightFile(hash))) log(`an earlier refresh of ${hash.slice(0, 8)} was cut off before its answer was saved`)
    try { writeAtomic(flightFile(hash), { at: now(), pid: process.pid }) } catch {  }
    try {
      return await asking(old, hash)
    } finally {
      fs.rmSync(flightFile(hash), { force: true })
    }
  }

  async function asking(old: string, hash: string): Promise<Tokens | RefreshFailure> {
    let last: RefreshFailure | null = null
    for (let attempt = 0; attempt <= retryWaitsMs.length; attempt++) {
      if (attempt > 0) await sleep(retryWaitsMs[attempt - 1]!)
      const answer = await request(old, AbortSignal.timeout(attemptTimeoutMs)).catch((cause: unknown) => new RefreshFailure('token request failed', false, { cause }))
      if (!(answer instanceof RefreshFailure)) {
        writeAtomic(journalFile(hash), { ...answer, at: now() } satisfies Entry)
        fs.rmSync(deadFile(hash), { force: true })
        log(`refreshed ${hash.slice(0, 8)} -> ${tokenHash(answer.refresh).slice(0, 8)}, expires ${new Date(answer.expires).toISOString()}${answer.ends ? `, login ends ${new Date(answer.ends).toISOString()}` : ''}${attempt ? ` (attempt ${attempt + 1})` : ''}`)
        return answer
      }
      last = answer
      if (answer.definite) {
        const lost = attempt > 0
        const count = (readJson<{ count?: number }>(deadFile(hash))?.count ?? 0) + 1
        writeAtomic(deadFile(hash), { at: now(), message: answer.message, lost, count })
        log(`dead ${hash.slice(0, 8)}: ${answer.message}${lost ? ' (after an unanswered attempt: its answer was lost)' : ''}`)
        return answer
      }
      log(`no answer for ${hash.slice(0, 8)} (attempt ${attempt + 1}): ${answer.message}`)
    }
    return last!
  }

  async function refresh(old: string): Promise<Tokens | RefreshFailure> {
    let current = old
    for (let hop = 0; hop < 8; hop++) {
      const entry = journaled(tokenHash(current))
      if (!entry) break
      if (entry.expires > now() + STALE_MS) {
        log(`recovered ${tokenHash(current).slice(0, 8)} from the journal`)
        return { access: entry.access, refresh: entry.refresh, expires: entry.expires, ...(typeof entry.ends === 'number' && { ends: entry.ends }) }
      }
      current = entry.refresh
    }
    const hash = tokenHash(current)
    const dead = readJson<{ at: number; message: string; count?: number }>(deadFile(hash))
    if (dead && now() - dead.at < ((dead.count ?? 1) <= 3 ? DEAD_REPROBE_MS : DEAD_PROBE_MS)) return new RefreshFailure(dead.message, true)
    const running = inFlight.get(hash)
    if (running) return running
    const started = ask(current).finally(() => inFlight.delete(hash))
    inFlight.set(hash, started)
    return started
  }

  function stored(token: string) {
    const target = tokenHash(token)
    let names: string[] = []
    try { names = fs.readdirSync(path.join(dir, 'journal')) } catch { return }
    for (const name of names) {
      const entry = readJson<Entry>(path.join(dir, 'journal', name))
      if (entry && typeof entry.refresh === 'string' && tokenHash(entry.refresh) === target) fs.rmSync(path.join(dir, 'journal', name), { force: true })
    }
  }

  return {
    async refresh(old: string): Promise<Tokens | RefreshFailure> {
      try { stored(old) } catch {  }
      return refresh(old)
    },
    prune,
  }
}

export function fileLog(dir = refreshDir()) {
  return (line: string) => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.appendFileSync(path.join(dir, 'refresh.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    } catch {  }
  }
}

export function lastDead(dir = refreshDir()): number {
  try {
    return Math.max(0, ...fs.readdirSync(path.join(dir, 'dead')).map((name) => fs.statSync(path.join(dir, 'dead', name)).mtimeMs))
  } catch { return 0 }
}

export function refreshDir(): string {
  const data = process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local', 'share')
  return path.join(data, 'opencode', 'kimaki-anthropic')
}

export type LoginState = { integration: string; label: string; state: 'ok' | 'dead' | 'unreachable'; error?: string; id?: string; active?: boolean; ends?: number; estimated?: true; unasked?: true }
export function writeLoginStates(logins: readonly LoginState[], dir = refreshDir()) {
  try {
    writeAtomic(path.join(dir, 'logins.json'), { at: new Date().toISOString(), logins })
  } catch {  }
}

export function readLoginStates(dir = refreshDir()): LoginState[] {
  return readJson<{ logins?: LoginState[] }>(path.join(dir, 'logins.json'))?.logins ?? []
}
