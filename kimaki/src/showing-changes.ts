import { oc, type Bot } from './bot.ts'
import { SHOWING_CHANGES } from './edition.ts'
import { createLogger } from './logger.ts'
import { INSTRUCTION_KEY } from './system-prompt.ts'

const logger = createLogger('CHANGES')

export const CHANGES_INSTRUCTION_KEY = 'kimaki-showing-diffs'

const told = new WeakMap<object, Set<string>>()
export async function syncShowingChanges(bot: Bot, sessionId: string): Promise<void> {
  if (SHOWING_CHANGES === null) return
  const seen = told.get(bot) ?? new Set<string>()
  told.set(bot, seen)
  if (seen.has(sessionId)) return
  seen.add(sessionId)
  const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
  if (listed instanceof Error) return void seen.delete(sessionId)
  const text = (key: string) => String(listed.find((entry) => entry.key === key)?.value ?? '')
  const value = `The section "showing diffs" of your first instructions no longer holds, in any part. In its place:\n\n${SHOWING_CHANGES}`
  if (!text(INSTRUCTION_KEY).includes('run critique before your final message') || text(CHANGES_INSTRUCTION_KEY) === value) return
  const put = await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: CHANGES_INSTRUCTION_KEY, value }))
  if (put instanceof Error) {
    seen.delete(sessionId)
    logger.warn(`how changes are shown, for ${sessionId}`, put)
  }
}
