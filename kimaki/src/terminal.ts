import { execFile, spawn as spawnChild, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Events } from 'discord.js'
import WebSocket from 'ws'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { consoleBuild, endWindowsShell, ownOutput, powershells, powershellSetup, quietPty, windowsCrash, windowsEnvironment, windowsSays, windowsTry } from './terminal-windows.ts'

const logger = createLogger('TERMINAL')

export const IDLE_MS = 15 * 60_000
export const TOTAL_MS = 2 * 3_600_000

export const KEEP: boolean = false
export const KEEP_MS = 60_000
const HANGUP_MS = 2_000
const SILENT_MS = 45_000
const SHOWN_BYTES = 256 * 1024
const OWED_LINES = 500
const FRAME_BYTES = 4 * 1024 * 1024 + 1024


export const switchFile = () => process.env['KIMAKI_TERMINAL_SWITCH'] || path.join(os.homedir(), '.config', 'kimaki', 'terminal.json')
const SWITCH_MS = 60_000
type Switch = { enabled: boolean;  neverFromApp?: true }
function readSwitch(): Switch | null {
  let text: string
  try { text = fs.readFileSync(switchFile(), 'utf8') } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { enabled: false } : null
  }
  try {
    const kept = JSON.parse(text) as { enabled?: unknown; neverFromApp?: unknown }
    return { enabled: kept.enabled === true, ...(kept.neverFromApp !== undefined && kept.neverFromApp !== false && { neverFromApp: true as const }) }
  } catch { return null }
}
function writeSwitch(next: Switch): void {
  fs.mkdirSync(path.dirname(switchFile()), { recursive: true, mode: 0o700 })
  fs.writeFileSync(switchFile(), `${JSON.stringify(next)}\n`, { mode: 0o600 })
}
export const terminalEnabled = (): boolean => readSwitch()?.enabled === true
export const setTerminalEnabled = (enabled: boolean): void => writeSwitch({ ...readSwitch(), enabled })
export function terminalFromApp(): boolean {
  const kept = readSwitch()
  return kept !== null && !kept.neverFromApp
}
export function setTerminalFromApp(allowed: boolean): void {
  writeSwitch({ enabled: terminalEnabled(), ...(!allowed && { neverFromApp: true as const }) })
}


export type Pty = {
  pid: number
  write(data: string | Buffer): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
  gone?: boolean
}
export type SpawnPty = (file: string, args: string[], options: { cols: number; rows: number; cwd: string; env: Record<string, string>; name: string }) => Pty

const TRY_MS = 15_000
const TRY_AGAIN_MS = 5 * 60_000
type Runs = 'runs' | 'crashes' | 'not here' | 'admin' | 'locked'
export type NativePart = ReturnType<typeof nativePart>
export function nativePart({ find = () => createRequire(import.meta.url).resolve('node-pty'), node = process.execPath, limitMs = TRY_MS, platform = process.platform }: { find?: () => string; node?: string; limitMs?: number; platform?: NodeJS.Platform } = {}) {
  const keptIn = () => path.join(path.dirname(switchFile()), 'terminal-part.json')
  let said: Runs | null = null
  function found(): { file: string; key: string } | null {
    try {
      const file = find()
      let dir = path.dirname(file)
      while (!fs.existsSync(path.join(dir, 'package.json')) && dir !== path.dirname(dir)) dir = path.dirname(dir)
      const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string }
      return { file, key: `${version} in ${dir}, node ${process.version} ${process.platform}-${process.arch}` }
    } catch { return null }
  }
  const kept = (): Record<string, unknown> => { try { return Object(JSON.parse(fs.readFileSync(keptIn(), 'utf8'))) } catch { return {} } }
  function keep(key: string, runs: Runs | null): Runs | null {
    said = runs
    if (runs !== 'crashes' && (runs !== 'runs' || platform === 'win32')) return runs
    try {
      fs.mkdirSync(path.dirname(keptIn()), { recursive: true, mode: 0o700 })
      const others = Object.entries(kept()).filter(([other]) => other !== key).slice(-4)
      fs.writeFileSync(keptIn(), `${JSON.stringify(Object.fromEntries([...others, [key, runs]]), null, 2)}\n`, { mode: 0o600 })
    } catch (error) { logger.warn(`not kept whether a terminal can run here: ${error instanceof Error ? error.message : 'unknown'}`) }
    return runs
  }
  const args = (file: string) => ['-e', platform === 'win32' ? windowsTry(file, ownShell({ platform }) ?? '') : `require(${JSON.stringify(file)}); process.exit(0)`]
  const read = (code: number | null, signal: string | null): Runs | null => (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGHUP' ? null
    : code === 0 ? 'runs' : platform === 'win32' ? windowsSays(code) ?? (windowsCrash(code) ? 'crashes' : 'not here') : signal === null || signal === 'SIGKILL' ? 'not here' : 'crashes')

  return {
    known(): Runs | null {
      if (said === 'runs') return said
      const part = found()
      if (!part) return 'not here'
      const before = kept()[part.key]
      return before === 'runs' || before === 'crashes' ? (said = before) : said
    },
    look(signal?: AbortSignal): Promise<Runs | null> {
      const part = found()
      if (!part) return Promise.resolve('not here')
      return new Promise((resolve) => {
        const child = spawnChild(node, args(part.file), { stdio: 'ignore', windowsHide: true })
        let late = false
        const over = () => { late = true; child.kill('SIGKILL') }
        const timer = setTimeout(over, limitMs)
        signal?.addEventListener('abort', over, { once: true })
        const done = (runs: Runs | null) => { clearTimeout(timer); signal?.removeEventListener('abort', over); resolve(runs) }
        child.once('error', () => done(null))
        child.once('exit', (code, killed) => done(late ? null : keep(part.key, read(code, killed))))
      })
    },
    lookNow({ afresh = false } = {}): Runs | null {
      const before = this.known()
      if (before === 'runs' || (before === 'crashes' && !afresh)) return before
      const part = found()
      if (!part) return 'not here'
      const { status, signal, error } = spawnSync(node, args(part.file), { stdio: 'ignore', timeout: limitMs, killSignal: 'SIGKILL', windowsHide: true })
      return error ? null : keep(part.key, read(status, signal))
    },
    load(): SpawnPty | Error {
      if (this.known() !== 'runs') return new Error('node-pty is not here, or did not run in a process of its own')
      try {
        const file = find(), { spawn } = createRequire(import.meta.url)(file) as { spawn: SpawnPty }
        if (platform !== 'win32') return spawn
        ownOutput(file)
        return quietPty(spawn)
      } catch (error) {
        return new Error(`node-pty does not load: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`)
      }
    },
  }
}
const ownPart = nativePart()

type Lacks = 'old' | 'shell' | 'trying' | 'admin' | 'locked' | 'part'
const LACKS: Record<Lacks, string> = {
  old: 'There is no terminal on this computer: it needs Windows 10 of autumn 2018 (version 1809) or newer.',
  shell: 'The terminal is not available on this computer: it needs bash or zsh.',
  trying: 'It is not known yet whether a terminal can run on this computer: it is being tried.',
  admin: 'There is no terminal on this computer while Kimaki runs as an administrator: start it as your own user.',
  locked: 'There is no terminal on this computer: whoever manages it has restricted PowerShell, so the lines it runs could not be listed.',
  part: 'The terminal is not available on this computer: a part it needs, node-pty, is missing or does not run here.',
}
export function terminalLacks({ platform = process.platform, release = os.release(), runs = () => ownPart.known(), shell = ownShell({ platform }) }: { platform?: NodeJS.Platform; release?: string; runs?: () => Runs | null; shell?: string | null } = {}): Lacks | null {
  if (platform === 'win32' && !consoleBuild(release)) return 'old'
  if (!shell) return platform === 'win32' ? 'part' : 'shell'
  const part = runs()
  return part === null ? 'trying' : part === 'runs' ? null : part === 'admin' || part === 'locked' ? part : 'part'
}
export function terminalMissing(asked?: Parameters<typeof terminalLacks>[0]): string | null {
  const lacks = terminalLacks(asked)
  return lacks && LACKS[lacks]
}
export const terminalMissingNow = (afresh: boolean): string | null => terminalMissing({ runs: () => ownPart.lookNow({ afresh }) })

export const terminalFeatures = (lacks = terminalLacks()): string[] =>
  lacks ? [`terminal-lacks-${lacks}`] : [...(terminalEnabled() ? ['terminal'] : []), ...(KEEP ? ['terminal-keep'] : []), ...(terminalFromApp() ? ['terminal-switch'] : [])]


export function ownShell({ platform = process.platform, shell = platform === 'win32' ? null : os.userInfo().shell, there = fs.existsSync }: { platform?: NodeJS.Platform; shell?: string | null; there?: (file: string) => boolean } = {}): string | null {
  if (platform === 'win32') return powershells().find((file) => there(file)) ?? null
  if (shell && /^(bash|zsh)$/.test(path.basename(shell)) && there(shell)) return shell
  return [...(process.platform === 'darwin' ? ['/bin/zsh'] : []), '/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/run/current-system/sw/bin/bash', '/bin/zsh', '/usr/bin/zsh'].find((file) => there(file)) ?? null
}

export function cleanEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  if (process.platform === 'win32') return { ...windowsEnvironment(), TERM: 'xterm-256color', ...extra }
  const { username } = os.userInfo()
  const base = process.platform === 'darwin' ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' : '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  return { HOME: os.homedir(), USER: username, LOGNAME: username, SHELL: ownShell() ?? '/bin/sh', PATH: base, LANG: process.env['LANG'] || 'en_GB.UTF-8', TERM: 'xterm-256color', ...extra }
}

export function shellSetup(shell: string, dir: string, log: string): { file: string; args: string[]; env: Record<string, string> } {
  if (path.win32.extname(shell) === '.exe') return powershellSetup(shell, log)
  const quoted = `'${log.replace(/'/g, `'\\''`)}'`
  if (path.basename(shell) === 'zsh') {
    const source = (name: string) => `[ -f "$HOME/${name}" ] && ZDOTDIR="$HOME" . "$HOME/${name}"`
    fs.writeFileSync(path.join(dir, '.zshenv'), `${source('.zshenv')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zprofile'), `${source('.zprofile')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zlogin'), `${source('.zlogin')}\n`, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, '.zshrc'), `${source('.zshrc')}\nautoload -Uz add-zsh-hook\n__vocorum_terminal_line() { printf '%s\\0' "$1" >> ${quoted}; }\nadd-zsh-hook preexec __vocorum_terminal_line\n`, { mode: 0o600 })
    return { file: shell, args: ['-l'], env: { ZDOTDIR: dir } }
  }
  const rc = [
    '[ -f /etc/profile ] && . /etc/profile',
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"; elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi',
    '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
    '__vocorum_seen= __vocorum_typed= __vocorum_state=',
    '__vocorum_entry() { local HISTTIMEFORMAT=; history 1; }',
    `__vocorum_told() { printf '%s\\0' "$1" >> ${quoted}; }`,
    '__vocorum_newest() { [[ $1 =~ ^\\ *[0-9]+[\\*\\ ]\\ (.*)$ ]] && __vocorum_told "${BASH_REMATCH[1]}"; }',
    '__vocorum_starts() { local entry; entry=$(__vocorum_entry); if [ "$entry" != "$__vocorum_seen" ]; then __vocorum_newest "$entry"; elif [ -n "$__vocorum_typed" ]; then __vocorum_told "${__vocorum_typed%?}"; fi; }',
    '__vocorum_prompt() { local ended=$? entry; if [ "$__vocorum_state" = asked ]; then entry=$(__vocorum_entry); [ "$entry" = "$__vocorum_seen" ] || __vocorum_newest "$entry"; fi; return $ended; }',
    '__vocorum_noted() { __vocorum_seen=$(__vocorum_entry); __vocorum_typed=; __vocorum_state=asked; }',
    `__vocorum_enter() { if [ "$__vocorum_state" = asked ] && [ -n "$READLINE_LINE" ]; then __vocorum_typed="$__vocorum_typed$READLINE_LINE"$'\\n'; fi; }`,
    '__vocorum_keys() { local map key own; for map in emacs-standard vi-insert vi-command; do own=$(bind -m $map -q accept-line)',
    `bind -m $map -x '"\\e[vt1~": __vocorum_enter'; bind -m $map '"\\e[vt2~": accept-line'`,
    `for key in '\\C-m' '\\C-j'; do case $own in *"$key"*) bind -m $map '"'"$key"'": "\\e[vt1~\\e[vt2~"';; esac; done; done; }`,
    'if (( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404 )); then __vocorum_keys 2>/dev/null; fi; unset -f __vocorum_keys',
    `if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a'* ]]; then PROMPT_COMMAND=(__vocorum_prompt "\${PROMPT_COMMAND[@]}" __vocorum_noted); else PROMPT_COMMAND=__vocorum_prompt$'\\n'"\${PROMPT_COMMAND-}"$'\\n'__vocorum_noted; fi`,
    `if shopt -q promptvars; then PS0="\${PS0-}"'$(__vocorum_starts)\${__vocorum_state:$((__vocorum_state=0)):0}'; fi`,
  ].join('\n')
  const file = path.join(dir, 'bashrc')
  fs.writeFileSync(file, `${rc}\n`, { mode: 0o600 })
  return { file: shell, args: ['--rcfile', file, '-i'], env: {} }
}

const userBus = () => ({ XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'] ?? `/run/user/${os.userInfo().uid}` })
let scopes = false
const hasSystemdScope = () => (scopes ||= process.platform === 'linux'
  && spawnSync('systemctl', ['--user', 'show-environment'], { timeout: 5_000, stdio: 'ignore', env: { ...process.env, ...userBus() } }).status === 0)

async function groupsUnder(shell: number): Promise<number[]> {
  const rows: Array<[pid: number, parent: number, group: number]> = []
  if (process.platform === 'linux') {
    await Promise.all((await fs.promises.readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name)).map(async (pid) => {
      const [, parent, group] = (await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')).split(') ').at(-1)!.split(' ')
      if (group) rows.push([Number(pid), Number(parent), Number(group)])
    }))
  } else {
    const all = await new Promise<string>((resolve) => void execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='], { timeout: 5_000 }, (_, stdout) => resolve(stdout)))
    for (const line of all.split('\n')) { const [pid, parent, group] = line.trim().split(/\s+/).map(Number); if (group) rows.push([pid!, parent!, group]) }
  }
  const under = new Set([shell])
  for (let before = 0; before !== under.size;) { before = under.size; for (const [pid, parent] of rows) if (under.has(parent)) under.add(pid) }
  return [...new Set(rows.flatMap(([pid, , group]) => (under.has(pid) && group > 1 && group !== shell ? [group] : [])))]
}
function tell(group: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-group, signal) } catch { return false }
}

const ANSWERED = /\x1b(?:\[(?:[?>]?[\d;]*(?:[cnRt]|\$y)|\?\d*u|[IO]|<[\d;]+[Mm]|[\d;]+M|M[^]{3})|\][\d;][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)/g
export const typed = (data: Buffer) => data.toString('latin1').replace(ANSWERED, '') !== ''


const FOLDER = 'vocorum-terminal-'
export function clearTerminals({ dir = os.tmpdir(), now = Date.now() } = {}): void {
  const runs = (pid: number) => { try { return process.kill(pid, 0) } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!name.startsWith(FOLDER)) continue
    const its = path.join(dir, name), pid = Number(/^(\d+)-.{6}$/.exec(name.slice(FOLDER.length))?.[1])
    try { if (pid ? !runs(pid) : now - fs.lstatSync(its).mtimeMs > 7 * 24 * 60 * 60_000) fs.rmSync(its, { recursive: true, force: true }) } catch {  }
  }
}

type Why = { code?: number; error?: string }
type Session = {
  number: number
  ws: WebSocket
  keep: string | null
  end: (why: Why, fromHub?: boolean) => void
  write: (data: Buffer) => void
  resize: (cols: number, rows: number) => void
  hold: (lastWord: Moment) => void
  held: () => Record<string, unknown>
  back: (ws: WebSocket, number: number, keep: string) => void
}
type Moment = { tick: number; wall: number }
const moment = (): Moment => ({ tick: performance.now(), wall: Date.now() })
const since = (then: Moment) => Math.max(0, performance.now() - then.tick, Date.now() - then.wall)

export function createTerminal({ spawnPty, idleMs = IDLE_MS, totalMs = TOTAL_MS, keep: keeps = KEEP, keepMs = KEEP_MS, silentMs = SILENT_MS, scope = hasSystemdScope, part = ownPart, noTerminal = spawnPty ? () => null : () => terminalMissing({ runs: () => part.known() }) }: { spawnPty?: SpawnPty; part?: NativePart; noTerminal?: () => string | null; idleMs?: number; totalMs?: number; keep?: boolean; keepMs?: number; silentMs?: number; scope?: () => boolean } = {}) {
  const sessions = new Map<number, Session>()
  let socket: WebSocket | null = null
  let heard = moment()
  let stopped = false
  let held: Session | null = null
  const closing = new Set<Promise<void>>()
  let dialing: WebSocket | null = null

  const say = (ws: WebSocket | null, t: string, d: Record<string, unknown>) => {
    if (ws?.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ t, d }))
    return true
  }
  const endAll = (error: string) => {
    for (const session of [...sessions.values()]) session.end({ error })
    held?.end({ error })
  }
  const cut = (ws: WebSocket, over = false) => {
    for (const session of [...sessions.values()]) {
      if (session.ws !== ws) continue
      if (session.keep !== null && !over && !stopped) session.hold(heard)
      else session.end({ error: 'closed' })
    }
  }

  function open(ws: WebSocket, number: number, cols: number, rows: number, keep: string | null) {
    if (!terminalEnabled()) return say(ws, 'TERMINAL_END', { session: number, error: 'machine_off' })
    const without = noTerminal(), spawn = without ? null : spawnPty ?? part.load(), shell = ownShell()
    if (without || !spawn || spawn instanceof Error || !shell) {
      logger.warn(without ?? (spawn instanceof Error ? spawn.message : LACKS.shell))
      return say(ws, 'TERMINAL_END', { session: number, error: 'unavailable' })
    }
    for (const other of [...sessions.values()]) other.end({ error: 'replaced' })
    held?.end({}, true)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${FOLDER}${process.pid}-`))
    const log = path.join(dir, 'lines')
    fs.writeFileSync(log, '', { mode: 0o600 })
    const unit = `vocorum-terminal-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    const scoped = scope()
    const setup = shellSetup(shell, dir, log)
    const [file, args] = scoped
      ? ['systemd-run', ['--user', '--scope', '--quiet', '--collect', '--property=TimeoutStopSec=1', `--unit=${unit}`, '--', setup.file, ...setup.args]]
      : [setup.file, setup.args]
    let pty: Pty
    try {
      pty = spawn(file, args, { cols: clamp(cols, 20, 500, 80), rows: clamp(rows, 5, 200, 24), cwd: os.homedir(), env: { ...cleanEnvironment(setup.env), ...(scoped && userBus()) }, name: 'xterm-256color' })
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true })
      logger.warn(`terminal ${number} did not start: ${error instanceof Error ? error.message : 'unknown'}`)
      return say(ws, 'TERMINAL_END', { session: number, error: 'unavailable' })
    }
    let ended = false
    let read = 0
    let idle: ReturnType<typeof setTimeout> | undefined
    let away: ReturnType<typeof setTimeout> | undefined
    const openedAt = moment()
    let typedAt = openedAt
    let gone: Moment | null = null
    let owed: string[] = []
    let missing = false
    let over: Why | null = null
    let shown: Buffer[] = []
    let shownBytes = 0
    const send = (data: Buffer) => {
      if (session.ws.readyState !== WebSocket.OPEN) return
      const header = Buffer.alloc(4)
      header.writeUInt32BE(session.number >>> 0, 0)
      session.ws.send(Buffer.concat([header, data]), { binary: true })
    }
    const ran = (line: string) => {
      if (!gone && say(session.ws, 'TERMINAL_COMMAND', { session: session.number, line })) return
      if (owed.length < OWED_LINES) owed.push(line)
      else missing = true
    }

    const lines = () => {
      try {
        const all = fs.readFileSync(log)
        if (all.length <= read) return
        const fresh = all.subarray(read)
        const last = fresh.lastIndexOf(0)
        if (last < 0) return
        read += last + 1
        for (const line of fresh.subarray(0, last).toString('utf8').split('\0')) if (line.trim()) ran(line.slice(0, 4000))
      } catch {
      }
    }
    const watcher = setInterval(lines, 500)
    const forget = () => {
      clearTimeout(away)
      shown = []
      owed = []
      if (held === session) held = null
    }
    const close = async () => {
      if (process.platform === 'win32') {
        await endWindowsShell(pty)
        return void await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined)
      }
      const groups = [pty.pid, ...(scoped ? [] : await groupsUnder(pty.pid))].filter((group) => tell(group, 'SIGHUP'))
      const scopeEnded = scoped && new Promise<void>((resolve) => void execFile('systemctl', ['--user', 'stop', `${unit}.scope`], { timeout: 15_000, env: { ...process.env, ...userBus() } }, () => resolve()))
      for (const until = performance.now() + HANGUP_MS; groups.some((group) => tell(group, 0)) && performance.now() < until;) await sleep(50)
      for (const group of groups) tell(group, 'SIGKILL')
      await scopeEnded
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    const end = (why: Why, fromHub = false) => {
      if (fromHub || !gone) forget()
      if (ended) return
      ended = true
      clearInterval(watcher)
      clearTimeout(idle)
      clearTimeout(total)
      lines()
      sessions.delete(session.number)
      if (gone && !fromHub) {
        over = why
        clearTimeout(away)
        away = setTimeout(forget, Math.max(0, 2 * keepMs - since(gone)))
        away.unref()
      } else if (!fromHub) say(session.ws, 'TERMINAL_END', { session: session.number, ...why })
      const closed = close().finally(() => closing.delete(closed))
      closing.add(closed)
      logger.log(`terminal ${session.number} ended: ${why.error ?? `exit ${why.code ?? '?'}`}`)
    }
    const total = setTimeout(() => end({ error: 'total' }), totalMs)
    const touch = () => {
      clearTimeout(idle)
      idle = setTimeout(() => end({ error: 'idle' }), idleMs)
    }
    const session: Session = {
      number,
      ws,
      keep,
      end,
      write: (data) => {
        if (typed(data)) {
          touch()
          typedAt = moment()
        }
        pty.write(data)
      },
      resize: (c, r) => pty.resize(clamp(c, 20, 500, 80), clamp(r, 5, 200, 24)),
      hold: (lastWord) => {
        lines()
        gone ??= lastWord
        sessions.delete(session.number)
        held = session
        clearTimeout(away)
        away = setTimeout(() => end({ error: 'away' }), Math.max(0, keepMs - since(gone)))
        logger.log(`terminal ${session.number} held: the hub is away`)
      },
      held: () => ({ keep: session.keep, open_ms: since(openedAt), idle_ms: since(typedAt), away_ms: since(gone ?? heard), ...(over && { ended: over.error ?? 'exit' }) }),
      back: (next, as, secret) => {
        if (!over) lines()
        Object.assign(session, { ws: next, number: as, keep: secret })
        gone = null
        clearTimeout(away)
        held = null
        for (const chunk of shown) send(chunk)
        for (const line of owed.splice(0)) say(next, 'TERMINAL_COMMAND', { session: as, line })
        if (missing) say(next, 'TERMINAL_COMMAND', { session: as, missing: true })
        missing = false
        if (over) {
          say(next, 'TERMINAL_END', { session: as, ...over })
          return forget()
        }
        sessions.set(as, session)
        say(next, 'TERMINAL_READY', { session: as })
        logger.log(`terminal ${as} goes on: the hub is back`)
      },
    }
    pty.onData((data) => {
      const bytes = Buffer.from(data, 'utf8')
      if (keep !== null && !ended) {
        shown.push(bytes)
        shownBytes += bytes.length
        while (shownBytes > SHOWN_BYTES && shown.length > 1) shownBytes -= shown.shift()!.length
      }
      if (!gone) send(bytes)
    })
    pty.onExit(({ exitCode }) => end({ code: exitCode }))
    sessions.set(number, session)
    touch()
    say(ws, 'TERMINAL_READY', { session: number })
    logger.log(`terminal ${number} opened (${path.basename(shell)}${scoped ? ', own scope' : ''})`)
  }

  function connect(bot: Bot) {
    if (stopped || dialing || !bot.hubGateway) return
    const ws = new WebSocket(`${bot.hubGateway.replace(/^http/, 'ws')}/hub/terminal/relay`, { headers: { authorization: `Bot ${bot.token}` }, handshakeTimeout: 10_000, maxPayload: FRAME_BYTES })
    dialing = ws
    const word = () => { if (socket === ws) heard = moment() }
    ws.on('open', () => {
      if (dialing === ws) dialing = null
      const before = socket
      if (before) cut(before)
      socket = ws
      if (before) before.close(1000, 'replaced')
      word()
      if (keeps) say(ws, 'TERMINAL_HELD', held?.held() ?? {})
      logger.log('terminal relay connected')
    })
    ws.on('ping', word)
    ws.on('message', (data: Buffer, binary: boolean) => {
      word()
      if (binary) {
        if (data.length < 4) return
        return void sessions.get(data.readUInt32BE(0))?.write(data.subarray(4))
      }
      let message: { t?: unknown; d?: Record<string, unknown> }
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      const d = message.d ?? {}
      if (message.t === 'TERMINAL_END' && d['held'] === true) return held?.end({}, true)
      const number = Number(d['session'])
      if (!Number.isInteger(number) || number < 0 || number > 0xffffffff) return
      if (message.t === 'TERMINAL_OPEN') return open(ws, number, Number(d['cols']), Number(d['rows']), keeps && typeof d['keep'] === 'string' ? d['keep'] : null)
      if (message.t === 'TERMINAL_KEPT') return typeof d['keep'] === 'string' && ws === socket ? held?.back(ws, number, d['keep']) : undefined
      if (message.t === 'TERMINAL_RESIZE') return sessions.get(number)?.resize(Number(d['cols']), Number(d['rows']))
      if (message.t === 'TERMINAL_END') return sessions.get(number)?.end({}, true)
    })
    ws.on('close', (code: number) => {
      if (dialing === ws) dialing = null
      if (socket === ws) socket = null
      cut(ws, code === 4000 && !dialing)
    })
    ws.on('error', (error) => logger.warn(`terminal relay socket: ${error.message}`))
  }

  return {
    start(bot: Bot, { onSwitch }: { onSwitch?: () => void } = {}): () => Promise<void> {
      if (!bot.hubGateway) return async () => undefined
      const state = () => `${terminalEnabled()} ${terminalFromApp()} ${noTerminal() ?? ""}`
      let was = state()
      const pressed = new Map<string, number>()
      const look = () => {
        const now = state()
        if (!terminalEnabled()) endAll('machine_off')
        if (now !== was) {
          was = now
          onSwitch?.()
        }
      }
      const check = setInterval(look, 5_000)
      const ending = new AbortController()
      let again: NodeJS.Timeout | undefined
      const tryPart = async () => {
        if (spawnPty) return
        if (part.known() === null && await part.look(ending.signal) === null && !stopped) again = setTimeout(() => void tryPart(), TRY_AGAIN_MS).unref()
        if (stopped) return
        const without = noTerminal()
        if (without && terminalEnabled()) logger.warn(without)
        look()
      }
      void tryPart()
      const onRaw = (packet: { t?: string; d?: unknown }) => {
        if (packet.t === 'TERMINAL_RELAY') connect(bot)
        if (packet.t !== 'TERMINAL_SWITCH' || !packet.d || typeof packet.d !== 'object') return
        const { request, at, on } = packet.d as { request?: unknown; at?: unknown; on?: unknown }
        if (typeof on !== 'boolean' || typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request) || typeof at !== 'number' || !Number.isFinite(at)) return
        const now = Date.now()
        for (const [id, time] of pressed) if (now - time > SWITCH_MS) pressed.delete(id)
        if (Math.abs(now - at) > SWITCH_MS || pressed.has(request)) return logger.warn('terminal not switched: that press is too old, or was taken already')
        pressed.set(request, Math.max(now, at))
        const without = noTerminal()
        if (without && on) return logger.warn(without)
        if (!terminalFromApp()) return logger.warn('terminal not switched: this machine never takes it from the app')
        try {
          setTerminalEnabled(on)
          logger.log(`terminal switched ${on ? 'on' : 'off'} from the app`)
        } catch (error) {
          logger.warn(`terminal not switched: ${error instanceof Error ? error.message : 'unknown'}`)
        }
        look()
      }
      bot.discord.on(Events.Raw, onRaw)
      check.unref()
      const lineLook = setInterval(() => {
        if (!keeps) return
        if (socket && since(heard) > silentMs && [...sessions.values()].some((s) => s.ws === socket && s.keep !== null)) socket.terminate()
        else if (held && !socket && !dialing) connect(bot)
      }, 1_000)
      lineLook.unref()
      return async () => {
        stopped = true
        bot.discord.off(Events.Raw, onRaw)
        clearInterval(check)
        clearTimeout(again)
        ending.abort()
        clearInterval(lineLook)
        dialing?.terminate()
        endAll('restart')
        socket?.close(1001, 'stopping')
        await Promise.all(closing)
      }
    },
    liveSessions: () => [...sessions.keys()],
    holding: () => held !== null,
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
}

export type Terminal = ReturnType<typeof createTerminal>
