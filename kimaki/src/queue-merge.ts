import { readState, saveState } from './fork-state.ts'
import path from 'node:path'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { handOver, mergeQueue } from './prompt.ts'
import { queuedItems } from './queue.ts'

const logger = createLogger('QUEUE')
const QUIET_MS = 500
const AGENTS_WAIT_MS = 3 * 60_000
const LOOK_MS = 30_000

export function createQueueMerge({ quietMs = QUIET_MS }: { quietMs?: number } = {}) {
  let onChange: (threadId: string) => void = () => undefined
  let auto: Set<string> | null = null
  const file = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'queue-merge.json')
  const autoThreads = (bot: Pick<Bot, 'dataDir'>): Set<string> => {
    if (auto) return auto
    try {
      const saved: unknown = readState(file(bot))
      const threads = saved && typeof saved === 'object' ? (saved as { auto?: unknown }).auto : null
      auto = new Set(Array.isArray(threads) ? threads.filter((id): id is string => typeof id === 'string' && /^\d{1,20}$/.test(id)) : [])
    } catch {
      auto = new Set()
    }
    return auto
  }
  const timers = new Map<string, NodeJS.Timeout>()
  const running = new Set<string>()

  async function merge(bot: Bot, threadId: string) {
    if (running.has(threadId)) return { merged: 0, ids: [] }
    running.add(threadId)
    try {
      return await mergeQueue(bot, { threadId })
    } finally {
      running.delete(threadId)
    }
  }

  return {
    isAuto: (bot: Pick<Bot, 'dataDir'>, threadId: string) => autoThreads(bot).has(threadId),
    setAuto(bot: Pick<Bot, 'dataDir'>, threadId: string, on: boolean) {
      const threads = new Set(autoThreads(bot))
      if (on === threads.has(threadId)) return
      if (on) threads.add(threadId)
      else threads.delete(threadId)
      saveState(file(bot), {auto:[...threads]})
      auto = threads
      logger.log(`auto merge of queued messages ${on ? 'on' : 'off'} in thread ${threadId}`)
      onChange(threadId)
    },
    merge,
    start(bot: Bot): () => void {
      onChange = (threadId) => bot.features.queues.settingChanged(threadId)
      let views = bot.store.getState().threads
      const unsubscribe = bot.store.subscribe((state) => {
        if (state.threads === views) return
        const before = views
        views = state.threads
        for (const threadId of autoThreads(bot)) {
          const view = state.threads[threadId]
          if (!view || view === before[threadId] || queuedItems(view).length < 2 || timers.has(threadId)) continue
          const timer = setTimeout(() => {
            timers.delete(threadId)
            const now = bot.store.getState().threads[threadId]
            if (!now || queuedItems(now).length < 2) return
            void merge(bot, threadId).then((result) => {
              if (result instanceof Error) logger.warn(`auto merge in thread ${threadId}`, result)
            })
          }, quietMs)
          timer.unref()
          timers.set(threadId, timer)
        }
      })
      const look = setInterval(() => {
        for (const [threadId, view] of Object.entries(bot.store.getState().threads)) {
          if (!queuedItems(view).some((item) => item.sent === 'agent' || item.sent === 'terminal' || item.parts)) continue
          void handOver(bot, { threadId, after: AGENTS_WAIT_MS }).then((result) => {
            if (result instanceof Error) logger.warn(`messages of agents in thread ${threadId}`, result)
            else if (result.handed > 0) logger.log(`${result.handed} messages of agents went into the run of thread ${threadId}`)
          })
        }
      }, LOOK_MS)
      look.unref()
      return () => {
        clearInterval(look)
        unsubscribe()
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
      }
    },
  }
}

export type QueueMerge = ReturnType<typeof createQueueMerge>
