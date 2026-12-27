import type { Bot } from './bot.ts'

const watching = new WeakMap<object, () => void>()

export const plansChanged = (bot: Pick<Bot, 'db'>): void => watching.get(bot.db)?.()

export function onPlansChanged(bot: Pick<Bot, 'db'>, tell: () => void): () => void {
  watching.set(bot.db, tell)
  return () => void watching.delete(bot.db)
}
