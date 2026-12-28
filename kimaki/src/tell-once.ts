import { isSessionNotFoundError } from '@opencode/client'

import type { Bot } from './bot.ts'
import { OpenCodeError } from './errors.ts'
import { createLogger } from './logger.ts'
import { arrived, send } from './prompt.ts'

const logger = createLogger('HUB')
const unknown = new Map<string, number>()
const UNKNOWN_MS = 2 * 60_000

type Ended = {
  id: string; thread: string; messageId: string
  what: string
  prompt: string
  user?: { id: string | null; name: string }
  before?: (sessionId: string) => void
  told: () => Promise<boolean>
}

export async function tellOnce(bot: Bot, { id, thread, messageId, what, prompt, user, before, told }: Ended): Promise<boolean> {
  const sessionId = bot.store.getState().roots[thread]
  if (!sessionId) {
    if (!unknown.has(id)) unknown.set(id, Date.now())
    if (Date.now() - unknown.get(id)! < UNKNOWN_MS) return false
    logger.warn(`${what}, and thread ${thread} has no session here`)
    return true
  }
  unknown.delete(id)
  before?.(sessionId)
  const there = await arrived(bot, { sessionId, messageId })
  const result = there !== null ? there : await send(
    bot,
    { threadId: thread, prompt: `${prompt}\n. queue`, ...(user?.id && { user: [user.id] }) },
    { localOnly: true, messageId, ...(user?.name && { username: user.name }) },
  ).catch((error: Error) => error)
  if (result instanceof Error && !(result instanceof OpenCodeError && isSessionNotFoundError(result.cause))) {
    logger.warn(`${what}, thread ${thread} not told yet`, result)
    return false
  }
  if (result instanceof Error) logger.warn(`${what}, and the session of thread ${thread} is gone`)
  return told()
}
