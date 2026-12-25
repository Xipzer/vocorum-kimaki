import type { Bot } from './bot.ts'
import { isBusy } from './thread-reducer.ts'

const pending = new WeakMap<object, Map<string, Array<() => Promise<void>>>>()

const busy = (bot: Pick<Bot, 'store'>, threadId: string) => {
  const view = bot.store.getState().threads[threadId]
  return !!view && isBusy(view)
}

export async function whenIdle(bot: Pick<Bot, 'store'>, threadId: string, work: () => Promise<void>): Promise<void> {
  if (!busy(bot, threadId)) return work()
  const waiting = pending.get(bot) ?? new Map<string, Array<() => Promise<void>>>()
  pending.set(bot, waiting)
  const queue = waiting.get(threadId)
  if (queue) return void queue.push(work)
  waiting.set(threadId, [work])
  const unsubscribe = bot.store.subscribe(() => {
    if (busy(bot, threadId)) return
    unsubscribe()
    const jobs = waiting.get(threadId) ?? []
    waiting.delete(threadId)
    void (async () => { for (const job of jobs) await job().catch(() => undefined) })()
  })
}
