// Single-instance lock on a fixed local port (KIMAKI_LOCK_PORT, default 29988).
// A new bot takes the port over from the running one (V1 or V2), like V1 did:
//
//   new bot ─GET /health─▶ old bot: { pid, wrapperPid }   (no answer: nothing to stop)
//           ─SIGTERM wrapperPid ?? pid─▶ wait for pid to exit (20s) ─▶ SIGKILL both
//           ─▶ bind the port
//
// The wrapper (V2: the supervisor in cli/bot.ts) gets the signal, not the
// bot: a killed bot alone looks like a crash. Both wrappers forward SIGTERM
// and then exit without spawning the bot again.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import * as errore from 'errore'

import { DEFAULT_LOCK_PORT } from './autostart.ts'
import { BotNotRunningError, ConfigError, LockPortError } from './errors.ts'
import type { LockRouteInput, LockRouteName, LockRouteOutput } from './lock-routes.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('LOCK')

export { DEFAULT_LOCK_PORT }

// Exit code that tells the supervisor of the root `kimaki` command (cli/bot.ts) to start the bot again.
export const RESTART_EXIT_CODE = 75

export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`
}

// cmd.exe quoting for batch files: Windows paths cannot contain `"`, and `%` expands variables.
function cmdQuote(arg: string): string {
  return `"${arg.replaceAll('%', '%%')}"`
}

// Writes `<dataDir>/bin/kimaki`, which runs `argv` (this Kimaki install). On Windows also
// `kimaki.cmd` for PowerShell and cmd.exe; Git Bash only finds the extensionless sh script.
export async function installShim({ dataDir, argv }: { dataDir: string; argv: readonly string[] }): Promise<ConfigError | void> {
  const directory = path.join(dataDir, 'bin')
  const created = await fs.promises.mkdir(directory, { recursive: true }).catch((cause) => new ConfigError({ reason: 'Cannot create Kimaki shim directory', cause }))
  if (created instanceof Error) return created
  const windows = process.platform === 'win32'
  // Bind the shim to its data dir through the env: not every command takes --data-dir.
  // MSYS sh runs `C:/...` paths; backslashes in a Windows path are not portable there.
  const posixArgv = windows ? argv.map((arg) => arg.replaceAll('\\', '/')) : argv
  const shims = [{ file: 'kimaki', script: `#!/bin/sh\nexport KIMAKI_DATA_DIR='${dataDir.replaceAll("'", "'\\''")}'\nexec ${posixArgv.map(shellQuote).join(' ')} "$@"\n` }]
  if (windows) shims.push({ file: 'kimaki.cmd', script: `@echo off\r\nset "KIMAKI_DATA_DIR=${dataDir.replaceAll('%', '%%')}"\r\n${argv.map(cmdQuote).join(' ')} %*\r\n` })
  for (const shim of shims) {
    const file = path.join(directory, shim.file)
    const written = await fs.promises.writeFile(file, shim.script, { mode: 0o700 }).then(() => fs.promises.chmod(file, 0o700))
      .catch((cause) => new ConfigError({ reason: 'Cannot install Kimaki command shim', cause }))
    if (written instanceof Error) return written
  }
}

export type LockServer = {
  port: number
  // Started by the `kimaki` supervisor (cli/bot.ts): `kimaki restart` can respawn it.
  supervised: boolean
  handle: (handler: LockHandler) => void
  close: () => Promise<void>
}

export type LockHandler = (route: string, input: unknown, signal: AbortSignal) => Promise<Error | { data: unknown }>

function listen(server: http.Server, port: number): Promise<NodeJS.ErrnoException | void> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      resolve(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

// PID of the supervisor while it is alive (IPC connected); an orphan bot reports none.
function wrapperPid(supervised: boolean): number | null {
  if (!supervised || !process.connected) return null
  return process.ppid
}

function isAlive(pid: number): boolean {
  const probed = errore.try(() => process.kill(pid, 0), (cause) => new ConfigError({ reason: `probe PID ${pid}`, cause }))
  if (!(probed instanceof Error)) return true
  // EPERM: the PID exists but belongs to another user.
  return probed.cause instanceof Error && Reflect.get(probed.cause, 'code') === 'EPERM'
}

async function waitForExit({ pid, timeoutMs }: { pid: number; timeoutMs: number }): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await sleep(100)
  }
  return !isAlive(pid)
}

function signal({ pid, name }: { pid: number; name: NodeJS.Signals }): void {
  const sent = errore.try(() => process.kill(pid, name), (cause) => new ConfigError({ reason: `${name} to PID ${pid}`, cause }))
  if (sent instanceof Error) logger.warn('cannot send', sent)
}

// Stops the kimaki bot on the port, if one answers /health. Its own shutdown
// has a deadline, so a bot still alive after the grace period is stuck.
export async function evictRunningBot({ port, graceMs = 20_000 }: { port: number; graceMs?: number }): Promise<void> {
  const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })
    .then((response) => response.json())
    .catch(() => null)
  const field = (name: 'pid' | 'wrapperPid') => {
    if (!health || typeof health !== 'object') return null
    const value = Reflect.get(health, name)
    return typeof value === 'number' && value > 0 ? value : null
  }
  const pid = field('pid')
  if (!pid || pid === process.pid) return
  const reportedWrapper = field('wrapperPid')
  const wrapper = reportedWrapper && reportedWrapper !== process.ppid ? reportedWrapper : null
  logger.log(`stopping the kimaki bot on port ${port} (PID ${pid}, wrapper ${wrapper ?? 'none'})`)
  signal({ pid: wrapper ?? pid, name: 'SIGTERM' })
  if (await waitForExit({ pid, timeoutMs: graceMs })) return
  logger.warn(`PID ${pid} still runs after ${graceMs / 1000}s, sending SIGKILL`)
  // Wrapper first, so it cannot spawn the bot again.
  if (wrapper) signal({ pid: wrapper, name: 'SIGKILL' })
  signal({ pid, name: 'SIGKILL' })
  await waitForExit({ pid, timeoutMs: 5_000 })
}

// evict: false (--if-not-running) never stops a running bot; the bind fails with EADDRINUSE instead.
export async function startLockServer({ port, dataDir, supervised = false, evict = true }: { port: number; dataDir: string; supervised?: boolean; evict?: boolean }): Promise<LockPortError | LockServer> {
  const token = crypto.randomBytes(32).toString('hex')
  const state: { handler: LockHandler | null } = { handler: null }
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: 'Not authorized. Use the lock-token of this bot.' })
    if (req.method !== 'POST') return json(405, { error: 'Use POST' })
    if (!state.handler) return json(503, { error: 'Kimaki is starting. Try again.' })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 8 * 1_048_576) return json(413, { error: 'Request is larger than 8 MiB' })
      chunks.push(Buffer.from(chunk))
    }
    const parsed = errore.try(() => ({ input: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }),
      (cause) => new ConfigError({ reason: 'Invalid JSON request', cause }))
    if (parsed instanceof Error) return json(400, { error: parsed.message })
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    const result = await state.handler(req.url ?? '', parsed.input, controller.signal)
    if (res.destroyed) return
    if (result instanceof Error) return json(result instanceof ConfigError ? 400 : 500, { error: result.message })
    json(200, result.data)
  }
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', pid: process.pid, wrapperPid: wrapperPid(supervised) }))
      return
    }
    if (!req.url?.startsWith('/kimaki/')) {
      res.writeHead(404)
      res.end()
      return
    }
    void handle(req, res).catch((cause) => {
      logger.error('lock request failed', cause)
      if (!res.headersSent) res.writeHead(500)
      res.end(JSON.stringify({ error: 'Kimaki request failed. Check kimaki logs.' }))
    })
  })

  // Before listening, not on EADDRINUSE: on macOS 127.0.0.1:port binds even
  // while a V1 bot holds 0.0.0.0:port (KIMAKI_INTERNET_REACHABLE_URL).
  if (evict) await evictRunningBot({ port })
  const bound = await listen(server, port)
  if (bound instanceof Error) {
    const reason = bound.code === 'EADDRINUSE'
      ? 'port is in use and the process on it did not stop. Stop it or set KIMAKI_LOCK_PORT to a free port'
      : bound.message
    return new LockPortError({ port, reason, cause: bound })
  }

  logger.info(`lock server listening on 127.0.0.1:${port}`)
  const tokenFile = path.join(dataDir, 'lock-token')
  const written = await fs.promises.mkdir(dataDir, { recursive: true, mode: 0o700 })
    .then(() => fs.promises.writeFile(tokenFile, token, { mode: 0o600 }))
    .then(() => fs.promises.chmod(tokenFile, 0o600))
    .then(() => fs.promises.writeFile(path.join(dataDir, 'lock-port'), String(port), { mode: 0o600 }))
    .catch((cause) => new LockPortError({ port, reason: 'cannot write lock-token', cause }))
  if (written instanceof Error) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    return written
  }
  return {
    port,
    supervised,
    handle: (handler) => { state.handler = handler },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      const saved = await fs.promises.readFile(tokenFile, 'utf8').catch(() => null)
      if (saved === token) await fs.promises.unlink(tokenFile).catch((cause) => logger.warn('remove token', cause))
    },
  }
}

export type PeerAnswer = { ok: true; data: unknown } | { ok: false; reason: string; said: string | null }
export async function callPeerBot({ dataDir, route, input, timeoutMs }: { dataDir: string; route: string; input: Record<string, unknown>; timeoutMs: number }): Promise<PeerAnswer | null> {
  const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dataDir, file), 'utf8').then((text) => text.trim(), () => '')))
  if (!token || !port || !/^\d{1,5}$/.test(port)) return null
  const response = await fetch(`http://127.0.0.1:${port}/kimaki/${route}`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error: Error) => error)
  if (response instanceof Error) return { ok: false, reason: response.message, said: null }
  const text = await response.text().catch(() => '')
  const body = errore.try(() => ({ data: JSON.parse(text) as unknown }), () => new ConfigError({ reason: 'not JSON' }))
  if (response.ok) return body instanceof Error ? { ok: false, reason: 'an answer that is not JSON', said: null } : { ok: true, data: body.data }
  const error = body instanceof Error ? null : (body.data as { error?: unknown } | null)?.error
  return { ok: false, reason: `${response.status} ${String(error ?? text).replace(/\s+/g, ' ').slice(0, 300)}`.trim(), said: typeof error === 'string' ? error : null }
}

function postLocal({ port, route, token, body, signal }: { port: number; route: string; token: string; body: string; signal: AbortSignal }) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
    const request = http.request({ host: '127.0.0.1', port, path: `/kimaki/${route}`, method: 'POST', agent: false, signal, headers }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

// Typed by the route table; imports only its types, so the CLI loads no bot code.
export async function callBot<N extends LockRouteName>({ dataDir, route, input, signal }: {
  dataDir: string
  route: N
  input: LockRouteInput<N>
  signal?: AbortSignal
}): Promise<BotNotRunningError | ConfigError | { data: LockRouteOutput<N> }> {
  const token = await fs.promises.readFile(path.join(dataDir, 'lock-token'), 'utf8')
    .catch((cause) => new BotNotRunningError({ cause }))
  if (token instanceof Error) return token
  const saved = await fs.promises.readFile(path.join(dataDir, 'lock-port'), 'utf8').then((text) => text.trim(), () => '')
  const port = Number(/^\d{1,5}$/.test(saved) ? saved : process.env['KIMAKI_LOCK_PORT'] || DEFAULT_LOCK_PORT)
  const response = await postLocal({ port, route, token, body: JSON.stringify(input), signal: signal ?? AbortSignal.timeout(30_000) }).catch((cause: NodeJS.ErrnoException) =>
    cause.code === 'ECONNREFUSED' ? new BotNotRunningError({ cause })
      : new ConfigError({ reason: cause.name === 'AbortError' ? `Kimaki bot did not answer ${route} in time. Check kimaki logs` : `Kimaki stopped before it answered ${route}: a restart, most likely. Look whether it was done before you try again`, cause }))
  if (response instanceof Error) return response
  const body = await Promise.resolve(response.text).then((text) => ({ data: JSON.parse(text) as unknown }))
    .catch((cause) => new ConfigError({ reason: 'Invalid bot response. Check kimaki logs.', cause }))
  if (body instanceof Error) return body
  if (response.status < 200 || response.status > 299) {
    const value = body.data
    const reason = value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : `Bot returned HTTP ${response.status}`
    return new ConfigError({ reason })
  }
  // The bot answered this route with its run() result.
  return { data: body.data as LockRouteOutput<N> }
}
