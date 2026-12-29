import { createLogger } from './logger.ts'

const logger = createLogger('HUB')
export const ALIVE_MOST = 5_000
type Task = { send: () => Promise<boolean>; latest?: boolean; delay?: number; most?: number }
type Lane = { jobs: Task[]; timer?: NodeJS.Timeout; busy: boolean; failures: number; warnAfter: number }

export function hubRequest(token: string, url: string, init: RequestInit = {}, timeout = 10_000) {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bot ${token}`)
  return fetch(url, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(timeout) })
}

export function hubJson(token: string, url: string, body: unknown, method = 'PUT', timeout?: number) {
  return hubRequest(token, url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeout)
}

export function transient(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

export function hubReason(body: Record<string, unknown> | null): string | undefined {
  return [body?.['reason'], body?.['error'], body?.['message']].find((part): part is string => typeof part === 'string' && part.length < 300)
}

export function createHubSender() {
  const lanes = new Map<string, Lane>()
  let generation = 0

  function schedule(key: string, lane: Lane, wait = lane.jobs[0]?.delay ?? 0) {
    if (lane.busy || lane.timer) return
    if (!lane.jobs.length) { lanes.delete(key); return }
    lane.timer = setTimeout(async () => {
      lane.timer = undefined
      lane.busy = true
      const start = generation
      const job = lane.jobs[0]!
      const ok = await job.send().catch(() => false)
      if (lanes.get(key) !== lane) return
      lane.busy = false
      if (ok) {
        if (lane.jobs[0] === job) lane.jobs.shift()
        lane.failures = 0
        schedule(key, lane)
        return
      }
      if (!lane.failures) lane.warnAfter = Math.max(lane.warnAfter, Date.now() + 10_000)
      if (Date.now() >= lane.warnAfter) {
        logger.warn(`hub ${key}: waiting for acknowledgement`)
        lane.warnAfter = Date.now() + 60_000
      }
      const cap = Math.min(job.most ?? 30_000, 300 * 2 ** Math.min(7, lane.failures++))
      schedule(key, lane, start !== generation ? 0 : cap * (0.85 + Math.random() * 0.15))
    }, wait).unref()
  }

  return {
    submit(key: string, job: Task) {
      const lane: Lane = lanes.get(key) ?? { jobs: [], busy: false, failures: 0, warnAfter: 0 }
      lanes.set(key, lane)
      if (job.latest && lane.jobs.at(-1)?.latest) lane.jobs.pop()
      lane.jobs.push(job)
      schedule(key, lane)
    },
    wake() {
      generation++
      for (const [key, lane] of lanes) {
        if (!lane.failures) continue
        clearTimeout(lane.timer)
        lane.timer = undefined
        schedule(key, lane, 0)
      }
    },
    stop() {
      for (const lane of lanes.values()) clearTimeout(lane.timer)
      lanes.clear()
    },
  }
}

const senders = new WeakMap<object, ReturnType<typeof createHubSender>>()
export function hubSender(bot: object) {
  let sender = senders.get(bot)
  if (!sender) senders.set(bot, sender = createHubSender())
  return sender
}
