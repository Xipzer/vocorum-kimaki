import type { Goke } from 'goke'

import type { Bot } from './bot.ts'
import { startPlanReport } from './plan-report.ts'

export const registerExtraCommands = (_cli: Goke) => {}
export const extraFeatures = (): string[] => []
export function startExtras(bot: Bot): Array<() => void | Promise<void>> {
  return [startPlanReport(bot)]
}
