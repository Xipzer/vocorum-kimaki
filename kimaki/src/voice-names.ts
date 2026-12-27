import type { Bot } from './bot.ts'
import { hubJson } from './hub-sender.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('VOICE')
const NAMES_MS = 1_500

export async function spelledByHub(bot: Pick<Bot, 'hubGateway' | 'token'>, { messageId, text }: { messageId: string; text: string }): Promise<string> {
  if (!bot.hubGateway || !text.trim()) return text
  const response = await hubJson(bot.token, `${bot.hubGateway}/hub/voice-names`, { message_id: messageId, text }, 'POST', NAMES_MS).catch(() => null)
  if (!response?.ok) {
    if (response?.status !== 404) logger.warn(`voice message ${messageId}: names left as heard (${response?.status ?? 'no answer'})`)
    return text
  }
  const spelled = ((await response.json().catch(() => null)) as { text?: unknown } | null)?.text
  return typeof spelled === 'string' && spelled.trim() ? spelled : text
}
