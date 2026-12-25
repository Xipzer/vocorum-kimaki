import { oc, type Bot } from './bot.ts'

export const FREE_PROVIDER = 'opencode'
export const PLAN_NOTICE = 'No AI plan is connected on this machine yet, so a free model with tight limits answers. Connect your AI plan with /login: a good model of it then answers, this question too.'

const told = new Set<string>()
const without = new Map<string, string>()
export const withoutPlan = {
  directory: () => without.values().next().value,
  done: () => {
    for (const id of without.keys()) told.delete(id)
    without.clear()
  },
}

export async function planNotice(bot: Pick<Bot, 'opencode'>, { channelId, directory, reply }: { channelId: string; directory: string; reply: (text: string) => Promise<unknown> }) {
  if (told.has(channelId)) return
  told.add(channelId)
  const location = { directory }
  const integrations = await oc(bot, 'integration.list', (client) => client.integration.list({ location }))
  if (integrations instanceof Error || integrations.data.some((integration) => integration.connections.length > 0)) return
  const models = await oc(bot, 'model.list', (client) => client.model.list({ location }))
  if (models instanceof Error) return
  const usable = models.data.filter((model) => model.enabled)
  if (usable.length === 0 || usable.some((model) => model.providerID !== FREE_PROVIDER)) return
  without.set(channelId, directory)
  await reply(PLAN_NOTICE).catch(() => undefined)
}
