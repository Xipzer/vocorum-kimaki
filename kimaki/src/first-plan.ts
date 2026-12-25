import type { ModelInfo } from '@opencode/client'

import { globalModel, oc, type Bot, type ModelChoice } from './bot.ts'
import { setGlobalModel } from './commands/preference-commands.ts'
import { createLogger } from './logger.ts'
import { FREE_PROVIDER, withoutPlan } from './plan-notice.ts'
import { carryOn } from './run-resume-press.ts'
import { switchModel } from './sessions.ts'

const logger = createLogger('PLAN')

export const PLAN_FEATURE = 'first-plan-goes-on'

const FAMILIES = ['claude-sonnet', 'gpt-sol', 'gemini', 'grok', 'glm', 'kimi-pro', 'kimi', 'deepseek-pro', 'deepseek-flash', 'minimax-m']
const SPECIAL = /healthcare|fast|speed|lite|flash|mini|nano|image|video|audio|live|embed|preview|:free|latest/i

export function goodModel(models: readonly ModelInfo[], fallback?: { providerID: string; id: string } | null): ModelInfo | null {
  const usable = models.filter((model) => model.enabled && model.status !== 'deprecated')
  const newest = (from: readonly ModelInfo[]) =>
    [...from].sort((a, b) => Number(SPECIAL.test(a.id)) - Number(SPECIAL.test(b.id)) || Number(b.status === 'active') - Number(a.status === 'active') || b.time.released - a.time.released || a.id.length - b.id.length)[0] ?? null
  for (const family of FAMILIES) {
    const found = newest(usable.filter((model) => model.family === family))
    if (found) return found
  }
  return usable.find((model) => model.providerID === fallback?.providerID && model.id === fallback.id) ?? newest(usable)
}

const DAY_MS = 86_400_000

let busy: Promise<unknown> = Promise.resolve()
export function firstPlan(bot: Bot): Promise<unknown> {
  busy = busy.then(() => take(bot)).catch((error: Error) => logger.warn('first plan', error))
  return busy
}

async function take(bot: Bot) {
  await withoutPlan.lookAgain(bot)
  const directory = withoutPlan.directory()
  if (!directory) return
  const location = { directory }
  const integrations = await oc(bot, 'integration.list', (client) => client.integration.list({ location }))
  if (integrations instanceof Error) return
  const signedIn = new Set(integrations.data.filter((one) => one.connections.length > 0).map((one) => String(one.id)))
  if (signedIn.size === 0) return
  const [models, fallback] = await Promise.all([
    oc(bot, 'model.list', (client) => client.model.list({ location })),
    oc(bot, 'model.default', (client) => client.model.default({ location })),
  ])
  if (models instanceof Error) return
  const info = goodModel(models.data.filter((model) => signedIn.has(model.providerID)), fallback instanceof Error ? null : fallback.data)
  if (!info) return
  withoutPlan.done()
  const model: ModelChoice = { providerID: info.providerID, id: info.id, variant: null }
  const chosen = await globalModel(bot)
  if (!(chosen instanceof Error) && (!chosen || chosen.providerID === FREE_PROVIDER)) {
    const saved = await setGlobalModel(bot, { model })
    if (saved instanceof Error) logger.warn('default model', saved)
  }
  logger.log(`first plan signed in: ${model.providerID}/${model.id} answers from now on`)
  for (const [threadId, view] of Object.entries(bot.store.getState().threads)) {
    const session = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: view.sessionId }))
    if (session instanceof Error || (session.model && session.model.providerID !== FREE_PROVIDER)) continue
    const switched = await switchModel(bot, { sessionId: view.sessionId, model })
    if (switched instanceof Error) {
      logger.warn(`model of ${view.sessionId}`, switched)
      continue
    }
    afterFailure(bot, { threadId, sessionId: view.sessionId, model: `${model.providerID}/${model.id}` })
  }
}

function afterFailure(bot: Bot, { threadId, sessionId, model }: { threadId: string; sessionId: string; model: string }) {
  let off = () => {}
  const look = () => {
    const now = bot.store.getState().threads[threadId]
    if (now?.sessionId === sessionId && now.turn && !now.waiting) return false
    off()
    const failure = now?.sessionId === sessionId ? (now.waiting ?? now.failure) : null
    if (!now || !failure || Date.now() - parseInt(failure.attempt, 36) > DAY_MS) return true
    if (failure.model && !failure.model.startsWith(`${FREE_PROVIDER}/`)) return true
    void carryOn(bot, { sessionId, failure, waiting: failure === now.waiting, by: 'the new sign-in', model }).then((went) => {
      if (went instanceof Error) logger.warn(`resume of ${sessionId}`, went)
    })
    return true
  }
  if (!look()) off = bot.store.subscribe(() => void look())
}
