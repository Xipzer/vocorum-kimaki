import { oc, type Bot } from './bot.ts'

export const FREE_PROVIDER = 'opencode'
export const PLAN_NOTICE = 'No AI plan is connected on this machine yet, so a free model with tight limits answers. Connect your AI plan with `/login`: a good model of it then answers, this question too.'

const told = new Set<string>()
const without = new Map<string, string>()
type Early = { directory: string; reply: (text: string) => Promise<unknown>; missing: boolean }
const early = new Map<string, Early>()
export const withoutPlan = {
  directory: () => without.values().next().value,
  lookAgain: (bot: Pick<Bot, 'opencode'>) => Promise.all([...early.keys()].map((channelId) => look(bot, channelId))),
  done: () => {
    for (const id of without.keys()) told.delete(id)
    without.clear()
  },
}

export async function planNotice(bot: Pick<Bot, 'opencode'>, { channelId, directory, reply }: { channelId: string; directory: string; reply: (text: string) => Promise<unknown> }) {
  if (told.has(channelId)) return
  told.add(channelId)
  early.set(channelId, { directory, reply, missing: false })
  await look(bot, channelId)
}

async function look(bot: Pick<Bot, 'opencode'>, channelId: string) {
  const one = early.get(channelId)
  if (!one) return
  const location = { directory: one.directory }
  const integrations = await oc(bot, 'integration.list', (client) => client.integration.list({ location }))
  if (integrations instanceof Error || integrations.data.length === 0) return
  const signedIn = new Set(integrations.data.filter((integration) => integration.connections.length > 0).map((integration) => String(integration.id)))
  if (!one.missing) {
    if (signedIn.size > 0) return void early.delete(channelId)
    const kept = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (kept instanceof Error || kept.length > 0) return
    one.missing = true
  }
  const models = await oc(bot, 'model.list', (client) => client.model.list({ location }))
  if (models instanceof Error) return
  const usable = models.data.filter((model) => model.enabled)
  const config = await oc(bot, 'config.get', (client) => client.config.get({ location }))
  if (config instanceof Error) return
  const brought = config.flatMap((entry) => (entry.type === 'document' ? Object.entries(entry.info.providers ?? {}) : [])).filter(([, provider]) => Object.keys(provider.models ?? {}).length > 0)
  if (brought.some(([id]) => !models.data.some((model) => model.providerID === id))) return
  if (usable.length === 0 || !early.delete(channelId)) return
  if (usable.some((model) => model.providerID !== FREE_PROVIDER && !signedIn.has(model.providerID))) return
  without.set(channelId, one.directory)
  if (signedIn.size === 0) await one.reply(PLAN_NOTICE).catch(() => undefined)
}
