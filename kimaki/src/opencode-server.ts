// Connection to the user's OpenCode V2 service (spec 28.2). Kimaki never
// spawns OpenCode itself: it discovers the service registration file, or asks
// Service.ensure() to start `<bin> serve --service` without a version pin
// (a version pin would replace a running server and kill TUI sessions).
//
// Service.ensure() defaults to `opencode` from PATH. That may be V1 (prints help
// for `serve --service` and exits) or missing from PATH right after the install
// script, so the binary is resolved first (findOpencodeBinary).
//
// watchOpencode() owns the single /api/event subscription and implements the
// mini TUI connect protocol (stream-v2.transport.ts connect()):
//
//   loop:
//     resolve endpoint (re-read registration: port/password change on restart)
//     subscribe, first event must be server.connected
//     hold live events while onConnect() hydrates
//     deliver held events, then go live
//   on error: backoff 0.5s -> 30s, retry

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ClientError, OpenCode, type OpenCodeClient, type V2Event } from '@opencode/client'
import { Service } from '@opencode/client/service'
import * as errore from 'errore'
import { parse as parseJsonc } from 'jsonc-parser'

import { ConfigError, OpenCodeError, OpenCodeMissingError, OpenCodeUnavailableError, OpenCodeV1Error, OpenCodeVersionError } from './errors.ts'
import { PLUGIN_NAME } from './edition.ts'
import { lastShell, raiseOpencode } from './last-shell.ts'
import { createLogger } from './logger.ts'

export type { OpenCodeClient, V2Event }

const logger = createLogger('OPENCODE')

export const MIN_OPENCODE_VERSION = '2.0.29'

function parseVersion(version: string): number[] {
  return version
    .split('-')[0]!
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

export const noAnswer = (error: Error): boolean =>
  error instanceof OpenCodeUnavailableError || (error instanceof OpenCodeError && error.cause instanceof ClientError)

// Dev builds report 0.0.0-dev-<n> and are always accepted.
export function isSupportedVersion(version: string): boolean {
  if (version.startsWith('0.0.0-')) return true
  const current = parseVersion(version)
  const minimum = parseVersion(MIN_OPENCODE_VERSION)
  for (let index = 0; index < 3; index++) {
    const a = current[index] ?? 0
    const b = minimum[index] ?? 0
    if (a !== b) return a > b
  }
  return true
}

const execFileAsync = promisify(execFile)

function errorText(error: Error): string {
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : ''
  return `${error.message}${cause}`
}

// "opencode v2.0.19" -> "2.0.19"
export function parseVersionOutput(output: string): string | null {
  return output.match(/(\d+\.\d+\.\d+(?:-[\w.-]+)?)/)?.[1] ?? null
}

// The official V2 install script: puts `opencode` and an `opencode2` shim in
// ~/.opencode/bin and adds that folder to the shell config. Unix only.
export const OPENCODE_INSTALL_COMMAND = 'curl -fsSL https://opencode.ai/v2/install | bash'

// Where OPENCODE_INSTALL_COMMAND puts the binary. Not on PATH until a new shell.
export function installedOpencodeBinary(): string {
  return path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode')
}

async function opencodeVersion(binary: string): Promise<string | null> {
  const result = await execFileAsync(binary, ['--version'], { timeout: 10_000 }).catch(() => null)
  return result ? parseVersionOutput(result.stdout) : null
}

// OPENCODE_PATH alone when set. Otherwise `opencode`, the install script location,
// then the rare `opencode2` alias (V2 next to a V1 `opencode`). The first supported
// binary wins. If none is supported, the first OpenCode 1 or old V2 found is an
// error, never a reason to install over it. null: no OpenCode at all.
export async function findOpencodeBinary({
  candidates = process.env['OPENCODE_PATH'] ? [process.env['OPENCODE_PATH']] : ['opencode', installedOpencodeBinary(), 'opencode2'],
}: { candidates?: readonly string[] } = {}): Promise<OpenCodeV1Error | OpenCodeVersionError | string | null> {
  let unsupported: OpenCodeV1Error | OpenCodeVersionError | null = null
  for (const binary of candidates) {
    const version = await opencodeVersion(binary)
    if (!version) continue
    if (isSupportedVersion(version)) return binary
    unsupported ??= (parseVersion(version)[0] ?? 0) < 2
      ? new OpenCodeV1Error({ binary, version, install: OPENCODE_INSTALL_COMMAND })
      : new OpenCodeVersionError({ version, minimum: MIN_OPENCODE_VERSION })
  }
  return unsupported
}

export async function resolveOpencodeBinary(): Promise<OpenCodeV1Error | OpenCodeVersionError | OpenCodeMissingError | string> {
  const binary = await findOpencodeBinary()
  return binary ?? new OpenCodeMissingError({ install: OPENCODE_INSTALL_COMMAND })
}

// Startup preflight, before Discord onboarding. 'missing': nothing runs and no
// binary exists, so the caller may install OpenCode 2.
export async function checkOpencode({ serviceFile, waitMs = BUSY_MS }: { serviceFile?: string; waitMs?: number }): Promise<OpenCodeV1Error | OpenCodeVersionError | OpenCodeUnavailableError | 'ready' | 'missing'> {
  let silent: number | undefined
  const discovered = await discoverService({ file: serviceFile, waitMs, onSilent: (pid) => (silent = pid) }).catch(() => null)
  if (discovered) return 'ready'
  const binary = await findOpencodeBinary()
  if (binary === null && silent !== undefined) return new OpenCodeUnavailableError({ reason: `it runs as process ${silent} and does not answer; end it, then start Kimaki again` })
  if (binary === null) return 'missing'
  return binary instanceof Error ? binary : 'ready'
}


// Same rule as OpenCode's global config dir (packages/util/src/global-roots.ts).
export function opencodeConfigDir(): string {
  const explicit = process.env['OPENCODE_CONFIG_DIR']
  if (explicit) return path.resolve(explicit)
  const xdg = process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config')
  return path.join(xdg, 'opencode')
}

// OpenCode's SQLite database, which holds provider credentials (packages/cli/src/database-path.ts).
export function opencodeDbFile(): string {
  const data = path.join(process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local', 'share'), 'opencode')
  return path.resolve(data, process.env['OPENCODE_DB'] || 'opencode.db')
}

const PLUGIN_SHIMS = [
  { name: PLUGIN_NAME, directory: '' },
  { name: 'kimaki-anthropic', directory: 'anthropic' },
] as const

// Shims of older Kimaki versions, removed on bot start. kimaki-session-id moved into the kimaki plugin.
const LEGACY_SHIMS = ['kimaki-session-id']

const packageRoot = () => path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function kimakiPluginEntry(directory: string = ''): string {
  const own = path.basename(path.dirname(fileURLToPath(import.meta.url)))
  return path.join(packageRoot(), own === 'src' ? 'dist' : own, 'plugin', directory, 'index.js')
}

const GENERATED = '// Generated by Kimaki'
const versionAt = (root: string): string => {
  const manifest: unknown = errore.try(() => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), () => null)
  const version: unknown = Reflect.get(Object(manifest), 'version')
  return typeof version === 'string' ? version : ''
}
function pluginSum(entry: string): string {
  const sum = createHash('sha256'), seen = new Set<string>(), base = path.dirname(path.dirname(entry)), root = pluginPlace(entry)?.root ?? base
  const read = (file: string) => errore.try(() => fs.readFileSync(file, 'utf8'), () => null)
  const add = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const text = read(file) ?? ''
    sum.update(`${path.relative(base, file)}\n${typeof text === 'string' ? text : ''}\n`)
    if (typeof text === 'string') for (const [, , to] of text.matchAll(/\b(from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) add(path.resolve(path.dirname(file), to!))
  }
  add(entry)
  const manifest: unknown = errore.try(() => JSON.parse(String(read(path.join(root, 'package.json')))), () => null)
  sum.update(JSON.stringify(Reflect.get(Object(manifest), 'dependencies') ?? null))
  const skills = errore.try(() => fs.readdirSync(path.join(root, 'skills')).sort(), (): string[] => [])
  for (const id of skills instanceof Error ? [] : skills) sum.update(`${id}\n${read(path.join(root, 'skills', id, 'SKILL.md'))}\n`)
  return sum.digest('hex').slice(0, 16)
}
export function pluginShimSource({ entry }: { entry: string }): string {
  const version = versionAt(pluginPlace(entry)?.root ?? '')
  return `${GENERATED} on bot start. Loads the plugin of the running Kimaki install${version && ` (${version})`}.\n// Files: ${pluginSum(entry)}\nexport { default } from ${JSON.stringify(pathToFileURL(entry).href)}\n`
}
const loadedBy = (shim: string) => {
  const target = /^export \{ default \} from "(file:[^"]+)"/m.exec(shim)?.[1], entry = target ? errore.try(() => fileURLToPath(target)) : null
  return { entry: typeof entry === 'string' ? entry : null, files: /^\/\/ Files: (\w+)$/m.exec(shim)?.[1] }
}
function loadsTheSame(current: string, source: string): boolean {
  const there = loadedBy(current), ours = loadedBy(source)
  return current.startsWith(GENERATED) && there.files !== undefined && there.files === ours.files && there.entry !== null && fs.existsSync(there.entry) &&
    pluginPlace(there.entry)?.root === pluginPlace(ours.entry ?? '')?.root
}

// Local plugin targets of the global opencode.json / opencode.jsonc, resolved
// like OpenCode does (config/plugin/source.ts scan): file:// URLs, paths
// relative to the config dir, absolute paths. npm names and `-id` removals are skipped.
async function configuredPluginTargets({ configDir }: { configDir: string }): Promise<string[]> {
  const files = await Promise.all(
    ['opencode.json', 'opencode.jsonc'].map(async (name) => {
      const text = await fs.promises.readFile(path.join(configDir, name), 'utf8').catch(() => null)
      if (text === null) return []
      // OpenCode reports an invalid config itself; nothing is configured here then.
      const config: unknown = parseJsonc(text, [], { allowTrailingComma: true })
      if (!config || typeof config !== 'object' || Array.isArray(config)) return []
      // `plugin` is the V1 key (string or [target, options]), `plugins` the V2 one (string or { package }).
      const entries: unknown[] = [Reflect.get(config, 'plugin'), Reflect.get(config, 'plugins')].flatMap((list) => (Array.isArray(list) ? list : []))
      return entries.flatMap((entry) => {
        const target: unknown = Array.isArray(entry) ? entry[0] : entry && typeof entry === 'object' ? Reflect.get(entry, 'package') : entry
        if (typeof target !== 'string' || target.startsWith('-')) return []
        if (target.startsWith('file://')) {
          const file = errore.try(() => fileURLToPath(target))
          return file instanceof Error ? [] : [file]
        }
        if (target.startsWith('./') || target.startsWith('../')) return [path.resolve(configDir, target)]
        return path.isAbsolute(target) ? [target] : []
      })
    }),
  )
  return files.flat()
}

const pluginPlace = (at: string) => /^(?<root>.+)[\\/](?:src|dist(?:-[^\\/]+)?)[\\/]plugin(?:[\\/](?<within>.*))?$/.exec(at)?.groups as { root: string; within?: string } | undefined

// True when `target` is <kimaki package>/{src,dist}/plugin/<directory> of any
// Kimaki install (npm, a checkout, a worktree), so it is the same plugin ID.
async function isKimakiPluginDirectory({ target, directory }: { target: string; directory: string }): Promise<boolean> {
  const real = await fs.promises.realpath(target).catch(() => null)
  if (real === null) return false
  const { root, within = '' } = pluginPlace(real) ?? {}
  if (!root || within !== directory) return false
  const manifest = await fs.promises.readFile(path.join(root, 'package.json'), 'utf8').catch(() => null)
  const parsed: unknown = manifest === null ? null : errore.try(() => JSON.parse(manifest))
  return Boolean(parsed && typeof parsed === 'object' && !(parsed instanceof Error) && Reflect.get(parsed, 'name') === 'kimaki')
}

async function shimOwner({ configDir, name }: { configDir: string; name: string }): Promise<'none' | 'gone' | 'ours' | 'theirs' | 'written'> {
  const text = await fs.promises.readFile(path.join(configDir, 'plugins', name, 'index.js'), 'utf8').catch(() => null)
  if (text === null) return 'none'
  const { entry } = loadedBy(text)
  if (!entry || !text.startsWith(GENERATED)) return 'written'
  if (!fs.existsSync(entry)) return 'gone'
  const root = pluginPlace(entry)?.root ?? entry
  if (root === packageRoot()) return 'ours'
  return versionAt(root).includes('-vocorum.') ? 'ours' : 'theirs'
}

async function installShim({ configDir, name, entry }: { configDir: string; name: string; entry: string }) {
  const directory = path.join(configDir, 'plugins', name)
  const file = path.join(directory, 'index.js')
  const source = pluginShimSource({ entry })
  const names = await fs.promises.readdir(directory).catch((): string[] => [])
  const current = await fs.promises.readFile(file, 'utf8').catch(() => null)
  // Any other file (server.*, index.ts, package.json of an older layout)
  // could win the entry resolution over index.js.
  const extra = names.filter((child) => child !== 'index.js')
  if (current !== null && (current === source || loadsTheSame(current, source)) && extra.length === 0) return { file, written: false }
  const written = await (async () => {
    await fs.promises.mkdir(directory, { recursive: true })
    for (const child of extra) await fs.promises.rm(path.join(directory, child), { recursive: true, force: true })
    await fs.promises.writeFile(file, source)
  })().catch((cause) => new ConfigError({ reason: `Cannot write the Kimaki OpenCode plugin to ${file}. Check permissions of ${configDir}`, cause }))
  if (written instanceof Error) return written
  logger.log(`installed OpenCode plugin shim ${file} -> ${entry}`)
  return { file, written: true }
}

// A shim whose plugin the global config already lists would load one plugin ID
// twice. OpenCode keeps the first and reports the other as a failed plugin
// ("Duplicate plugin ID", plugin/supervisor.ts), so the shim is removed instead.
async function removeShim({ configDir, name, why }: { configDir: string; name: string; why: string }) {
  const directory = path.join(configDir, 'plugins', name)
  if (!fs.existsSync(directory)) return { file: directory, written: false }
  const removed = await fs.promises
    .rm(directory, { recursive: true, force: true })
    .catch((cause) => new ConfigError({ reason: `Cannot remove the Kimaki OpenCode plugin shim ${directory}. Check permissions of ${configDir}`, cause }))
  if (removed instanceof Error) return removed
  logger.log(`removed OpenCode plugin shim ${directory}: ${why}`)
  return { file: directory, written: true }
}

export async function installPluginShim({ configDir, name = PLUGIN_NAME, dataDir }: { configDir: string; name?: string; dataDir?: string }): Promise<ConfigError | { written: boolean }> {
  const apart = name !== 'kimaki'
  const after = dataDir !== undefined && path.resolve(dataDir) === path.join(os.homedir(), '.kimaki')
  const stays = (owner: Awaited<ReturnType<typeof shimOwner>>) => owner === 'written' || (owner === 'theirs' && !after)
  const targets = await configuredPluginTargets({ configDir })
  const results = await Promise.all([
    ...PLUGIN_SHIMS.map(async (shim) => {
      if (apart && shim.directory && stays(await shimOwner({ configDir, name: shim.name }))) return { written: false }
      const configured = await Promise.all(targets.map((target) => isKimakiPluginDirectory({ target, directory: shim.directory })))
      if (configured.includes(true) && !(apart && !shim.directory)) return removeShim({ configDir, name: shim.name, why: 'opencode.json already loads this plugin' })
      return installShim({ configDir, name: shim.directory ? shim.name : name, entry: kimakiPluginEntry(shim.directory) })
    }),
    ...LEGACY_SHIMS.map((name) => removeShim({ configDir, name, why: 'replaced by the kimaki plugin' })),
    ...(apart && !stays(await shimOwner({ configDir, name: 'kimaki' })) ? [removeShim({ configDir, name: 'kimaki', why: `replaced by ${name}` })] : []),
  ])
  const failed = results.find((result) => result instanceof Error)
  if (failed instanceof Error) return failed
  return { written: results.some((result) => !(result instanceof Error) && result.written) }
}

export type OpencodeEndpoint = {
  client: OpenCodeClient
  url: string
  version: string
}

export async function serviceCommand({ binary, serviceFile, dataDir }: { binary: string; serviceFile?: string; dataDir?: string }): Promise<[string, ...string[]]> {
  const plain: [string, ...string[]] = [binary, 'serve', '--service', '--hostname', '127.0.0.1']
  if (serviceFile) return plain
  const through = (own: boolean): [string, ...string[]] => {
    const shell = dataDir ? errore.try(() => lastShell({ dataDir, own }), (e) => new OpenCodeUnavailableError({ reason: 'the shell for commands', cause: e })) : null
    if (shell instanceof Error) logger.warn('What agents run has the same share of this computer as the rest:', shell)
    return typeof shell === 'string' ? ['env', `SHELL=${shell}`, ...plain] : plain
  }
  if (process.platform === 'darwin') return /^(?!0$|application\.)./.test(process.env['XPC_SERVICE_NAME'] ?? '') ? through(false) : plain
  if (process.platform !== 'linux' || !process.env['INVOCATION_ID']) return plain
  const scope = ['--user', '--scope', '--collect', '--quiet']
  const works = await execFileAsync('systemd-run', [...scope, '--', 'true'], { timeout: 5_000 }).catch((e) => new OpenCodeUnavailableError({ reason: 'systemd-run --user --scope failed', cause: e }))
  if (works instanceof Error) {
    logger.warn(`OpenCode starts inside this bot's service and stops with it`, works)
    return plain
  }
  return ['systemd-run', ...scope, `--unit=kimaki-opencode-${crypto.randomUUID().slice(0, 8)}`, '--', ...through(true)]
}

const SERVICE_PORT = 49374, OTHER_PORTS = 27374
const takes = (port: number) => new Promise<boolean>((resolve) => {
  const server = net.createServer().once('error', (error: NodeJS.ErrnoException) => resolve(error.code !== 'EADDRINUSE')).listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)))
})
const asked = (port: number) => new Promise<'answers' | 'starting' | 'silent' | 'other'>((resolve) => {
  const from = Date.now()
  const request = http.get({ port, host: '127.0.0.1', path: '/api/info', agent: false, timeout: 3_000 }, (response) => {
    response.resume()
    resolve(response.statusCode === 503 ? 'starting' : /json/.test(response.headers['content-type'] ?? '') && [200, 401].includes(response.statusCode!) ? (Date.now() - from > 1_000 ? 'silent' : 'answers') : 'other')
  })
  request.once('timeout', () => { resolve('silent'); request.destroy() }).once('error', () => resolve('other'))
})
export async function portBeside(usual: number, others = OTHER_PORTS): Promise<number | null> {
  if ((await takes(usual)) || (await asked(usual)) !== 'other') return null
  for (let port = others; port < others + 20; port++) if (await takes(port)) return port
  return null
}
function usualPort(): number {
  const own = Reflect.get(Object(errore.try((): unknown => JSON.parse(fs.readFileSync(path.join(opencodeConfigDir(), 'service.json'), 'utf8')))), 'port')
  return typeof own === 'number' ? own : SERVICE_PORT
}

const BUSY_MS = 5 * 60_000, BUSY_READ_MS = 20_000
export async function discoverService({ file, waitMs, onSilent }: { file?: string; waitMs: number; onSilent?: (pid: number) => void }): Promise<Awaited<ReturnType<typeof Service.discover>> | null> {
  const from = file ?? path.join(process.env['XDG_STATE_HOME'] || path.join(os.homedir(), '.local', 'state'), 'opencode', 'service.json')
  const began = Date.now()
  let refused = 0, told = false
  for (;; await sleep(500)) {
    const found = await Service.discover({ file })
    if (found) return found
    const info: { pid?: unknown; url?: unknown } = Object(errore.try((): unknown => JSON.parse(fs.readFileSync(from, 'utf8')), () => null))
    const url = typeof info.url === 'string' ? errore.try(() => new URL(String(info.url)), () => null) : null
    const lives = typeof info.pid === 'number' && errore.try(() => process.kill(Number(info.pid), 0), (error) => error) === true
    if (!url || url instanceof Error || !lives) return null
    const state = await asked(Number(url.port))
    refused = state === 'answers' || state === 'other' ? refused + 1 : 0
    if (refused > 3) return null
    if (Date.now() - began > waitMs) {
      logger.warn(`OpenCode (process ${info.pid}) has said nothing for ${Math.round((Date.now() - began) / 1000)} s`)
      onSilent?.(Number(info.pid))
      return null
    }
    if (!told && state !== 'answers') logger.log(`OpenCode is ${state === 'starting' ? 'starting' : 'busy'}, waiting for it`)
    told ||= state !== 'answers'
  }
}

export async function resolveOpencode({
  serviceFile,
  ensure,
  dataDir,
}: {
  serviceFile?: string
  dataDir?: string
  ensure: boolean
}): Promise<OpenCodeUnavailableError | OpenCodeMissingError | OpenCodeV1Error | OpenCodeVersionError | OpenCodeError | OpencodeEndpoint> {
  const discovered = await discoverService({ file: serviceFile, waitMs: ensure ? BUSY_MS : BUSY_READ_MS }).catch(
    (e) => new OpenCodeUnavailableError({ reason: 'discover failed', cause: e }),
  )
  if (discovered instanceof Error) return discovered
  const endpoint = await (async () => {
    if (discovered) return discovered
    if (!ensure) return new OpenCodeUnavailableError({ reason: 'no running service' })
    const binary = await resolveOpencodeBinary()
    if (binary instanceof Error) return binary
    logger.log(`no OpenCode service found, starting \`${binary} serve --service --hostname 127.0.0.1\``)
    const command = await serviceCommand({ binary, serviceFile, dataDir })
    const port = serviceFile ? null : await portBeside(usualPort())
    if (port !== null) {
      logger.log(`something else has the port of OpenCode, it starts on ${port}`)
      command.push('--port', String(port))
    }
    return Service.ensure({ file: serviceFile, command }).catch(
      (e) => new OpenCodeUnavailableError({ reason: `${binary} serve --service failed: ${errorText(e)}`, cause: e }),
    )
  })()
  if (endpoint instanceof Error) return endpoint

  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const info = await client.server
    .info({ signal: AbortSignal.timeout(5_000) })
    .catch((e) => new OpenCodeError({ operation: 'server.info', cause: e }))
  if (info instanceof Error) return info
  if (!isSupportedVersion(info.version)) {
    return new OpenCodeVersionError({ version: info.version, minimum: MIN_OPENCODE_VERSION })
  }
  return { client, url: endpoint.url, version: info.version }
}

export type ConnectContext = {
  client: OpenCodeClient
  reconnect: boolean
  signal: AbortSignal
}

export type OpencodeConnection = {
  readonly connected: boolean
  readonly endpoint: OpencodeEndpoint | null
  // Resolves on the first successful connect, or with the fatal error.
  readonly ready: Promise<Error | OpencodeEndpoint>
  // Live events after hydration, in addition to the onEvent callback. Each
  // (re)connect starts with server.connected. Returns the unsubscribe.
  subscribe: (listener: (event: V2Event) => void) => () => void
  stop: () => void
}

class StreamClosedError extends errore.createTaggedError({
  name: 'StreamClosedError',
  message: 'OpenCode event stream closed: $reason',
}) {}

// Same as the OpenCode web client (3 missed keepalives).
const STREAM_IDLE_TIMEOUT_MS = 45_000

async function nextEvent(iterator: AsyncIterator<V2Event>) {
  return iterator.next().catch((e) => new StreamClosedError({ reason: 'read failed', cause: e }))
}

export function watchOpencode({
  serviceFile,
  dataDir,
  ensure,
  onConnect,
  onEvent,
  onDisconnect,
}: {
  serviceFile?: string
  dataDir?: string
  ensure: boolean
  // Awaited while live events are held (hydration). Return an Error to retry.
  onConnect: (context: ConnectContext) => Promise<Error | void>
  onEvent: (event: V2Event) => void
  onDisconnect: () => void
}): OpencodeConnection {
  const controller = new AbortController()
  const state: { connected: boolean; endpoint: OpencodeEndpoint | null } = { connected: false, endpoint: null }
  const readyDeferred = Promise.withResolvers<Error | OpencodeEndpoint>()
  const listeners = new Set<(event: V2Event) => void>()
  const emit = (event: V2Event) => {
    onEvent(event)
    for (const listener of listeners) listener(event)
  }

  // One subscription attempt. Its signal aborts on stop() and when the attempt
  // ends, so a stale hydration can never publish into a newer connection.
  async function runAttempt({ endpoint, reconnect }: { endpoint: OpencodeEndpoint; reconnect: boolean }) {
    const attempt = new AbortController()
    const signal = AbortSignal.any([controller.signal, attempt.signal])
    // The server writes a keepalive every 15s: a silent stream is half-open
    // (sleep/wake, hung server), so drop it and reconnect.
    const watchdog: { timer?: NodeJS.Timeout } = {}
    const touch = () => {
      clearTimeout(watchdog.timer)
      watchdog.timer = setTimeout(() => {
        logger.warn(`no OpenCode stream activity for ${STREAM_IDLE_TIMEOUT_MS / 1000}s, reconnecting`)
        attempt.abort()
      }, STREAM_IDLE_TIMEOUT_MS)
    }
    touch()
    const iterator = endpoint.client.event.subscribe({ signal, onActivity: touch })[Symbol.asyncIterator]()
    const hydrating = { started: false }
    const result = await (async () => {
      const first = await nextEvent(iterator)
      if (first instanceof Error) return first
      if (first.done || first.value.type !== 'server.connected') {
        return new StreamClosedError({ reason: 'first event was not server.connected' })
      }
      const held: V2Event[] = []
      const phase = { booting: true }
      const consume = (async (): Promise<Error> => {
        while (true) {
          const next = await nextEvent(iterator)
          if (next instanceof Error) return next
          if (next.done) return new StreamClosedError({ reason: 'stream ended' })
          if (signal.aborted) return new StreamClosedError({ reason: 'stopped' })
          if (phase.booting) {
            held.push(next.value)
            continue
          }
          emit(next.value)
        }
      })()
      hydrating.started = true
      const hydrated = await Promise.race([onConnect({ client: endpoint.client, reconnect, signal }), consume])
      if (hydrated instanceof Error) return hydrated
      if (signal.aborted) return new StreamClosedError({ reason: 'stopped' })
      // The endpoint switches before any event is delivered, so listeners
      // (and held events) read from the new server. server.connected tells
      // listeners to refetch: ephemeral events sent while disconnected are lost.
      state.connected = true
      state.endpoint = endpoint
      for (const listener of listeners) listener(first.value)
      for (const event of held.splice(0)) {
        emit(event)
      }
      phase.booting = false
      readyDeferred.resolve(endpoint)
      logger.info(`connected to OpenCode ${endpoint.version} at ${endpoint.url}`)
      const raised = errore.try(() => raiseOpencode(serviceFile))
      if (raised instanceof Error) logger.warn('Whether OpenCode comes before its commands is not known:', raised)
      else if (raised) logger.warn('OpenCode was started again by an agent and had the last place of a command. It has its own again; its commands come last after its next start')
      return consume
    })()
    clearTimeout(watchdog.timer)
    attempt.abort()
    void iterator.return?.(undefined).catch(() => {})
    state.connected = false
    // Hydration may have published the client before failing: always undo it.
    if (hydrating.started) onDisconnect()
    return result
  }

  void (async () => {
    const backoff = { ms: 500 }
    while (!controller.signal.aborted) {
      const endpoint = await resolveOpencode({ serviceFile, ensure, dataDir })
      if (controller.signal.aborted) return
      // Wrong version, or no service at startup: fatal, the user must act.
      // After a first connect, failures are restarts and upgrades: retry.
      if (endpoint instanceof OpenCodeVersionError || endpoint instanceof OpenCodeV1Error || (endpoint instanceof Error && state.endpoint === null)) {
        readyDeferred.resolve(endpoint)
        logger.error(endpoint)
        return
      }
      if (endpoint instanceof Error) logger.warn(`OpenCode not reachable`, endpoint)
      if (!(endpoint instanceof Error)) {
        const result = await runAttempt({ endpoint, reconnect: state.endpoint !== null })
        if (controller.signal.aborted) return
        // This attempt connected: start the backoff over.
        if (state.endpoint === endpoint) backoff.ms = 500
        logger.warn(`event stream ended`, result)
      }
      await sleep(backoff.ms, undefined, { signal: controller.signal }).catch(() => undefined)
      backoff.ms = Math.min(backoff.ms * 2, 30_000)
    }
  })()

  return {
    get connected() {
      return state.connected
    },
    get endpoint() {
      return state.endpoint
    },
    ready: readyDeferred.promise,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    stop: () => {
      controller.abort()
      readyDeferred.resolve(new OpenCodeUnavailableError({ reason: 'stopped' }))
    },
  }
}
