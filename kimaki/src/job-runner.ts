import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { RunOperation } from './jobs.ts'
import { callBot } from './lock-server.ts'

type Progress = Omit<Extract<RunOperation, { op: 'pulse' }>, 'op'>
type Options = {
  id: string; label: string; max?: number; unit?: string; value?: number
  dataDir?: string; sessionId?: string
  wake?: boolean
  refuse?: () => string | undefined
  failure?: (error: unknown) => string
}

export async function runJob<T>(options: Options, work: (ctx: {
  signal: AbortSignal; report: (progress: Progress) => void
}) => Promise<T>): Promise<T> {
  const { sessionId = process.env['OPENCODE_SESSION_ID'], dataDir = process.env['KIMAKI_DATA_DIR'] ?? path.join(os.homedir(), '.kimaki'), id, label, value, max, unit } = options
  if (!sessionId) throw new Error('A session is required to run a live job')
  const runId = randomUUID()
  const identity = { id, runId, sessionId }
  const watching = new AbortController()
  const worker = new AbortController()
  let cancelId: string | undefined
  let latest: Progress = {}
  async function send(action: RunOperation, signal: AbortSignal) {
    const reply = await callBot({ dataDir, route: 'job.run', input: { ...identity, action }, signal })
    if (reply instanceof Error) throw reply
    if (reply.data?.runId !== runId) throw new Error('Unexpected job attempt')
    return reply.data
  }
  async function watch() {
    const { signal } = watching
    let delay = 300
    let refusal: string | undefined
    while (!signal.aborted) {
      try {
        if (refusal && cancelId) {
          await send({ op: 'refuse', cancelId, error: refusal }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
          return
        }
        const response = await send({ op: 'watch' }, signal)
        delay = 300
        if (signal.aborted || !response.cancelId) continue
        cancelId = response.cancelId
        try { refusal = options.refuse?.()?.trim().slice(0, 200) } catch { refusal = 'Cannot safely stop this step' }
        if (refusal) continue
        worker.abort(new DOMException('Job cancelled', 'AbortError'))
        return
      } catch {
        if (signal.aborted) return
        await pause(delay, undefined, { signal }).catch(() => {})
        delay = Math.min(8000, delay * 2)
      }
    }
  }

  for (let attempt = 0; ; attempt++) {
    try {
      await send({ op: 'start', label, value, max, unit }, AbortSignal.timeout(8000))
      break
    } catch (error) {
      if (!(error instanceof Error && error.cause)) throw error
      if (attempt === 2) {
        await send({ op: 'close', failed: 'Could not confirm job start' }, AbortSignal.timeout(3000)).catch(() => {})
        throw error
      }
      await pause(250 * 2 ** attempt)
    }
  }
  const listener = watch()
  let timer: NodeJS.Timeout | undefined
  let sent = -Infinity, sending = false, queued = false, dirty = false
  function schedule() {
    if (watching.signal.aborted || sending || (timer && queued === dirty)) return
    clearTimeout(timer)
    queued = dirty
    timer = setTimeout(async () => {
      timer = undefined
      sending = true
      dirty = false
      sent = performance.now()
      try {
        await send({ ...latest, op: 'pulse' }, AbortSignal.any([watching.signal, AbortSignal.timeout(10_000)]))
      } catch { dirty = true }
      finally { sending = false; schedule() }
    }, dirty ? Math.max(0, sent + 1000 - performance.now()) : 30_000)
  }
  schedule()
  let outcome: Extract<RunOperation, { op: 'close' }> = { op: 'close' }
  let result: T
  try {
    result = await work({ signal: worker.signal, report: progress => {
      if (watching.signal.aborted || !Object.entries(progress).some(([key, v]) => latest[key as keyof Progress] !== v)) return
      latest = { ...latest, ...progress }
      dirty = true
      schedule()
    } })
  } catch (error) {
    const ours = worker.signal.aborted && (error === worker.signal.reason ||
      (error instanceof Error && error.name === 'AbortError' && error.cause === worker.signal.reason))
    if (ours && cancelId) outcome = { op: 'close', cancelId }
    else {
      let failed = 'Job failed'
      try { failed = options.failure?.(error)?.trim().slice(0, 200) || failed } catch {  }
      outcome = { op: 'close', failed }
    }
    throw error
  } finally {
    clearTimeout(timer)
    watching.abort()
    await listener
    if (dirty || sending) await send({ ...latest, op: 'pulse' }, AbortSignal.timeout(3000)).catch(() => {})
    for (let n = 0; ; n++) {
      try {
        await send({ ...outcome, ...(options.wake && { wake: true }) }, AbortSignal.timeout(5000))
        break
      } catch {
        if (n === 7) {
          process.stderr.write('Work finished but the bot did not confirm the final job report. Do not rerun the work.\n')
          break
        }
        await pause(Math.min(5000, 250 * 2 ** n))
      }
    }
  }
  return result
}
