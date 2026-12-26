import { setTimeout as sleep } from 'node:timers/promises'

import { oc, type Bot } from './bot.ts'
import { channelDefaultModel } from './commands/preference-commands.ts'
import { firstPlan } from './first-plan.ts'
import { createLogger } from './logger.ts'
import { FREE_PROVIDER, withoutPlan } from './plan-notice.ts'

const logger = createLogger('LOGIN')

type Provider = { id: string; name: string }
type Attempt = { integrationID: string; attemptID: string; location: { directory: string } }

const POLL_MS = 2_000
const WATCH_MS = 14 * 60_000
const MODEL_MS = 10_000

async function modelHere(bot: Bot, { channelId, directory }: { channelId: string; directory: string }) {
  const sessionId = bot.store.getState().threads[channelId]?.sessionId
  if (sessionId) {
    const session = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
    if (session instanceof Error) return null
    if (session.model) return session.model
  }
  const model = await channelDefaultModel(bot, { channelId, directory })
  return model instanceof Error ? null : model
}

export async function whoAnswers(bot: Bot, { channelId, directory, provider, waitMs = MODEL_MS }: { channelId: string; directory: string; provider: Provider; waitMs?: number }): Promise<string> {
  for (const end = Date.now() + waitMs; ; await sleep(500)) {
    await firstPlan(bot)
    const late = Date.now() >= end
    if (withoutPlan.directory() && !late) continue
    const model = await modelHere(bot, { channelId, directory })
    if (model?.providerID === provider.id) {
      const models = await oc(bot, 'model.list', (client) => client.model.list({ location: { directory } }))
      const name = models instanceof Error ? undefined : models.data.find((one) => one.providerID === model.providerID && one.id === model.id)?.name
      return `${name ?? model.id} answers from now on.`
    }
    if (model?.providerID !== FREE_PROVIDER || late) return 'Use /model to select a model.'
  }
}

export async function watchSignIn(bot: Bot, { request, open, say, pollMs = POLL_MS }: {
  request: Attempt
  open: () => boolean
  say: (status: { status: string; message?: string }) => Promise<unknown>
  pollMs?: number
}): Promise<void> {
  const end = Date.now() + WATCH_MS
  while (Date.now() < end) {
    await sleep(pollMs, undefined, { ref: false })
    if (!open()) return
    const result = await oc(bot, 'integration.oauth.status', (client) => client.integration.oauth.status(request))
    if (result instanceof Error || result.data.status === 'pending') continue
    if (!open()) return
    await say(result.data).catch((error: Error) => logger.warn('the message with the sign-in link was not changed', error))
    return
  }
}
