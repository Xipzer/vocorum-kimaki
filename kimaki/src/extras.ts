import type { Goke } from 'goke'

import type { Bot } from './bot.ts'

export const registerExtraCommands = (_cli: Goke) => {}
export const extraFeatures = (): string[] => []
export function startExtras(_bot: Bot): Array<() => void | Promise<void>> {
  return []
}
