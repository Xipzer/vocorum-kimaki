import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import type { Socket } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'

import type { Pty, SpawnPty } from './terminal.ts'

const system32 = () => path.win32.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32')

export const powershells = (): string[] => [
  path.win32.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
  path.win32.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
]

export const consoleBuild = (release: string): boolean => Number(release.split('.')[2]) >= 17763

const ADMIN = 33, LOCKED = 34
export const windowsSays = (code: number | null): 'admin' | 'locked' | null => (code === ADMIN ? 'admin' : code === LOCKED ? 'locked' : null)
const STOPPED = [0xc000013a, 0xc0000142]
export const windowsCrash = (code: number | null): boolean => code !== null && code >>> 0 >= 0xc0000000 && !STOPPED.includes(code >>> 0)

export const windowsTry = (part: string, shell: string): string => `
const run = (file, args) => new Promise((done) => require('node:child_process').execFile(file, args, { windowsHide: true, encoding: 'latin1' }, (error, out) => done(error ? null : out)))
void (async () => {
  const groups = await run(${JSON.stringify(path.win32.join(system32(), 'whoami.exe'))}, ['/groups'])
  if (groups === null) process.exit(1)
  // Its integrity: high, or anything above. Not said: not known.
  const level = Math.max(...[...groups.matchAll(/S-1-16-(\\d+)/g)].map((found) => Number(found[1])))
  if (level < 0) process.exit(1)
  if (level >= 12288) process.exit(${ADMIN})
  const pty = require(${JSON.stringify(part)}).spawn(${JSON.stringify(shell)}, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit ${LOCKED} } else { exit 0 }"], { cols: 80, rows: 24, useConptyDll: true })
  pty.onExit(({ exitCode }) => process.exit(exitCode === 0 || exitCode === ${LOCKED} ? exitCode : 1))
})()`

const NAMES = ['ALLUSERSPROFILE', 'APPDATA', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'COMPUTERNAME', 'ComSpec', 'DriverData', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'LOGONSERVER', 'NUMBER_OF_PROCESSORS', 'OneDrive', 'OS', 'Path', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'ProgramData', 'ProgramFiles',
  'ProgramFiles(x86)', 'ProgramW6432', 'PUBLIC', 'SESSIONNAME', 'SystemDrive', 'SystemRoot', 'TEMP', 'TMP', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'USERNAME', 'USERPROFILE', 'windir']
export function windowsEnvironment(own: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const known = new Map(Object.entries(own).map(([name, value]) => [name.toLowerCase(), value]))
  return Object.fromEntries(NAMES.flatMap((name) => { const value = known.get(name.toLowerCase()); return value ? [[name, value]] : [] }))
}

const quoted = (text: string) => `'${text.replace(/['‘’‚‛]/g, '$&$&')}'`

export function powershellSetup(shell: string, log: string): { file: string; args: string[]; env: Record<string, string> } {
  const script = [
    `foreach ($of in 'User', 'Machine') { try { $set = [Environment]::GetEnvironmentVariables($of) } catch { continue }`,
    `foreach ($name in @($set.Keys)) { $value = [string]$set[$name]`,
    `if ($name -eq 'Path') { foreach ($dir in $value.Split(';')) { if ($dir -and ($env:Path.Split(';') -notcontains $dir)) { $env:Path += ';' + $dir } } }`,
    `elseif ($null -eq [Environment]::GetEnvironmentVariable($name)) { [Environment]::SetEnvironmentVariable($name, $value) } } }`,
    `foreach ($wait in 50, 100, 200, 400, 0) { try { $log = [IO.FileStream]::new(${quoted(log)}, 'Append', 'Write', 'ReadWrite'); break } catch { Start-Sleep -Milliseconds $wait } }`,
    `$own = $function:PSConsoleHostReadLine; if (-not $own) { $own = { $Host.UI.ReadLine() } }`,
    `$tell = { $line = & $own; if ($line -and $line.Trim()) { $bytes = [Text.Encoding]::UTF8.GetBytes($line + [char]0); try { $log.Write($bytes, 0, $bytes.Length); $log.Flush() } catch { } }; $line }.GetNewClosure()`,
    `if (-not $log) { throw 'no list' }; Set-Item function:global:PSConsoleHostReadLine $tell`,
  ].join('; ').replaceAll('}; elseif', '} elseif')
  return { file: shell, args: ['-NoLogo', '-NoExit', '-Command', `& { try { ${script} } catch { $Host.UI.WriteErrorLine('Lines cannot be listed here: ' + $_); exit 1 } }`], env: {} }
}

const READER = `const { parentPort, workerData } = require('node:worker_threads')
const pipe = require('node:net').connect(workerData, () => parentPort.postMessage(null))
pipe.on('data', (data) => { pipe.pause(); parentPort.postMessage(data) })
pipe.on('close', () => parentPort.close())
parentPort.on('message', () => pipe.resume())`

class OwnOutput {
  private reader: Worker
  private began = false
  private over = false
  private ready: () => void = () => undefined
  private failed: (error: Error) => void = () => undefined
  private socket: Socket | undefined
  private last: NodeJS.Timeout | undefined
  constructor(pipe: string) {
    this.reader = new Worker(READER, { eval: true, workerData: pipe, env: {}, execArgv: [] })
    this.reader.on('message', (data: Uint8Array | null) => {
      if (data === null) { this.began = true; return this.ready() }
      this.socket?.push(data)
      this.reader.postMessage(null)
    })
    this.reader.on('error', (error) => { if (!this.began && !this.over) this.failed(error) })
    this.reader.on('exit', () => {
      if (!this.began && !this.over) this.failed(new Error('the console could not be read'))
      this.socket?.push(null)
    })
  }
  onReady = (listener: () => void) => { this.ready = listener }
  onError = (listener: (error: Error) => void) => { this.failed = listener }
  connectSocket(socket: Socket) {
    this.socket = Object.assign(socket, { _read: () => undefined })
    setImmediate(() => socket.emit('connect'))
  }
  dispose() {
    this.over = true
    clearTimeout(this.last)
    this.last = setTimeout(() => void this.reader.terminate(), 1_000)
  }
}
export function ownOutput(file: string): void {
  const near = createRequire(file), its = near(path.join(path.dirname(near.resolve(`@lydell/node-pty-win32-${process.arch}`)), 'windowsConoutConnection.js')) as { ConoutConnection?: unknown }
  if (typeof its.ConoutConnection !== 'function') throw new Error('its output cannot be kept to this account')
  its.ConoutConnection = OwnOutput
}

export function quietPty(spawn: SpawnPty): SpawnPty {
  return (file, args, options) => {
    const pty = spawn(file, args, { ...options, useConptyDll: true } as typeof options) as Pty & { on?: (event: 'error', listener: () => void) => void; _agent?: { inSocket?: NodeJS.WritableStream; exitCode?: number } }
    pty.on?.('error', () => undefined)
    pty._agent?.inSocket?.on('error', () => undefined)
    let began = false, size: [number, number] | null = null
    const resize = (cols: number, rows: number) => { try { pty.resize(cols, rows) } catch {  } }
    pty.onData(() => {
      if (began) return
      began = true
      if (size) resize(...size)
    })
    const overs: Array<Parameters<Pty['onExit']>[0]> = []
    let over = false, last: NodeJS.Timeout | undefined
    const tell = (event: { exitCode: number }) => {
      if (over) return
      over = true
      clearInterval(watch)
      clearTimeout(last)
      for (const listener of overs) listener(event)
    }
    const watch = setInterval(() => {
      const exitCode = pty._agent?.exitCode
      if (exitCode !== undefined) last ??= setTimeout(() => tell({ exitCode }), 1_000)
    }, 500)
    watch.unref()
    pty.onExit(async (event) => {
      const code = () => event.exitCode ?? pty._agent?.exitCode
      for (const until = performance.now() + 1_000; code() === undefined && performance.now() < until;) await sleep(20)
      tell({ exitCode: code()! })
    })
    return {
      get pid() { return pty.pid },
      write: (data) => { try { pty.write(data) } catch {  } },
      resize: (cols, rows) => { if (began) resize(cols, rows); else size = [cols, rows] },
      kill: () => { try { pty.kill() } catch {  } },
      onData: (listener) => void pty.onData(listener),
      onExit: (listener) => void overs.push(listener),
      get gone() { return over || pty._agent?.exitCode !== undefined },
    }
  }
}

export async function endWindowsShell(pty: Pty): Promise<void> {
  for (const until = performance.now() + 5_000; !pty.pid && !pty.gone && performance.now() < until;) await sleep(50)
  if (pty.pid && !pty.gone) await new Promise<void>((resolve) => void execFile(path.win32.join(system32(), 'taskkill.exe'), ['/PID', String(pty.pid), '/T', '/F'], { timeout: 10_000, windowsHide: true }, () => resolve()))
  pty.kill()
}
