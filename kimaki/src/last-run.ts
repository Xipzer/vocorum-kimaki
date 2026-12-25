import { oc, type Bot } from './bot.ts'
import type { Message } from './session-events.ts'

const RUN_PAGE_MESSAGES = 30
const MAX_RUN_PAGES = 10
const MANY_PAGES = 100

export async function lastRunMessages(bot: Bot, sessionId: string, begins?: (message: Message) => boolean) {
  const messages: Message[] = []
  let cursor: string | undefined
  for (let page = 0; page < (begins ? MANY_PAGES : MAX_RUN_PAGES); page++) {
    const result = await oc(bot, 'message.list', (client) =>
      client.message.list({ sessionID: sessionId, limit: RUN_PAGE_MESSAGES, ...(cursor ? { cursor } : { order: 'desc' as const }) }),
    )
    if (result instanceof Error) return result
    messages.push(...result.data)
    cursor = result.cursor.next ?? undefined
    if (!cursor || result.data.some(begins ?? ((message) => message.type === 'user'))) break
  }
  return messages.reverse()
}
