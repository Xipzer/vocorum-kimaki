import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { runJob } from './job-runner.ts'

type Numbers = { value: number; max?: number }

const STOP_MS = Number(process.env['KIMAKI_JOB_STOP_MS']) || 20_000

export function progressReader(pattern: RegExp, report: (numbers: Numbers) => void) {
  let rest = '', count = 0
  return (chunk: string) => {
    const lines = (rest + chunk).split(/[\r\n]+/)
    rest = lines.pop()!.slice(-4000)
    let latest: Numbers | undefined
    for (const line of lines) {
      const found = pattern.exec(stripVTControlCharacters(line))
      if (!found) continue
      const [value, max] = [found[1], found[2]].map((text) => (text ? Number(text.replaceAll(',', '')) : NaN)) as [number, number]
      latest = Number.isFinite(value) ? { value, ...(max > 0 && Number.isFinite(max) && { max }) } : { value: ++count }
    }
    if (latest) report(latest)
  }
}

class Ended extends Error {}

export async function runJobCommand({ command, match, ...job }: {
  command: string[]; match?: RegExp; id: string; label: string; max?: number; unit?: string; wake?: boolean; dataDir?: string; sessionId?: string
}): Promise<number> {
  let code = 1, began = false
  const work = async (signal: AbortSignal, report: (numbers: Numbers) => void) => {
    began = true
    const child = spawn(command[0]!, command.slice(1), {
      detached: process.platform !== 'win32', stdio: ['inherit', 'pipe', 'pipe'], env: { PYTHONUNBUFFERED: '1', ...process.env },
    })
    const tell = (name: NodeJS.Signals) => {
      try { if (process.platform === 'win32') child.kill(name); else process.kill(-child.pid!, name) } catch {  }
    }
    let stopped = false
    let force: NodeJS.Timeout | undefined
    const stop = () => {
      if (stopped || child.exitCode !== null || child.signalCode !== null) return
      stopped = true
      tell('SIGTERM')
      force = setTimeout(() => tell('SIGKILL'), STOP_MS)
    }
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
    for (const name of signals) process.on(name, stop)
    signal.addEventListener('abort', stop, { once: true })
    for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
      stream.pipe(out, { end: false })
      out.on('error', stop)
      if (match) {
        stream.setEncoding('utf8')
        const read = progressReader(match, report)
        stream.on('data', read)
        stream.on('end', () => read('\n'))
      }
    }
    try {
      code = await new Promise<number>((resolve) => {
        child.on('error', (error) => {
          process.stderr.write(`Cannot run ${command[0]}: ${error.message}\n`)
          resolve(127)
        })
        child.on('close', (exit, by) => resolve(exit ?? (by ? 128 : 1)))
      })
    } finally {
      clearTimeout(force)
      for (const name of signals) process.off(name, stop)
    }
    if (stopped) {
      code ||= 143
      if (signal.aborted) throw signal.reason
      throw new Ended('Stopped')
    }
    if (code !== 0) throw new Ended(`Ended with exit code ${code}`)
  }
  try {
    await runJob({ ...job, failure: (error) => (error instanceof Ended ? error.message : '') }, ({ signal, report }) => work(signal, report))
  } catch (error) {
    if (!began) {
      process.stderr.write(`No live card for "${job.label}" (${error instanceof Error ? error.message : error}). The command runs without it.\n`)
      await work(new AbortController().signal, () => {}).catch(() => {})
    }
  }
  return code
}
