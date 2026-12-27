import type { Beside } from './account-usage.ts'
import type { Bot } from './bot.ts'

export const extraFeatures = (): string[] => []
export const besideLogins = (_bot: Bot): Beside | undefined => undefined
