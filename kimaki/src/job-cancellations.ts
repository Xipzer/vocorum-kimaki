import { setTimeout as pause } from 'node:timers/promises'
import type { Bot } from './bot.ts'
import { hubRequest, hubSender, transient } from './hub-sender.ts'

type Request = {
  thread_id: string
  id: string
  run_id: string
  cancel?: { state: string; id: string }
}

export function cancellationFeed() {
  let hooked: Bot | undefined
  let generation = 0
  let requests: Request[] = []
  const waiting = new Set<() => void>()
  const wake = () => { for (const notify of waiting) notify() }
  function reconcile() {
    const bot = hooked, epoch = generation
    if (!bot) return
    hubSender(bot).submit('job-cancel-read', { latest: true, send: async () => {
      if (epoch !== generation) return true
      const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/jobs/cancellations`, { redirect: 'error' })
      if (!response.ok) {
        await response.body?.cancel()
        return !transient(response.status)
      }
      const { jobs } = await response.json() as { jobs: Request[] }
      if (epoch !== generation) return true
      if (!Array.isArray(jobs)) return false
      requests = jobs
      wake()
      return true
    } })
  }
  function packet(event: { t?: string }) {
    if (event.t === 'JOB_CANCEL_REQUESTED') reconcile()
  }
  function stop() {
    generation++
    hooked?.discord.off('raw', packet)
    hooked = undefined
    requests = []
    wake()
    controller?.abort()
    controller = undefined
    reading = undefined
  }
  let reading: Promise<Request[]> | undefined
  let controller: AbortController | undefined
  let next = 0
  let backoff = 500
  async function read(bot: Bot, signal: AbortSignal): Promise<Request[]> {
    if (next > Date.now()) await pause(next - Date.now(), undefined, { signal })
    const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/jobs/cancellations?wait=1`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]), redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Could not read job requests')
    }
    const { jobs } = await response.json() as { jobs: Request[] }
    if (!Array.isArray(jobs)) throw new Error('Expected job requests')
    next = Date.now() + (jobs.length ? 750 : 150)
    backoff = 500
    return jobs
  }
  return {
    connect(bot: Bot) {
      if (hooked !== bot) {
        stop()
        hooked = bot
        bot.discord.on('raw', packet)
      }
      reconcile()
    },
    wait(bot: Bot, signal: AbortSignal, match: (entry: Request) => boolean): Promise<Request[]> {
      if (hooked === bot) return new Promise(resolve => {
        const notify = () => {
          if (hooked === bot && !signal.aborted && !requests.some(match)) return
          waiting.delete(notify)
          signal.removeEventListener('abort', notify)
          resolve(requests)
        }
        waiting.add(notify)
        signal.addEventListener('abort', notify, { once: true })
        notify()
      })
      if (!reading) {
        const current = controller = new AbortController()
        reading = read(bot, current.signal).catch(() => {
          if (!current.signal.aborted) {
            next = Date.now() + backoff
            backoff = Math.min(8000, backoff * 2)
          }
          return []
        }).finally(() => {
          if (controller === current) reading = undefined
        })
      }
      return reading
    },
    stop,
  }
}
