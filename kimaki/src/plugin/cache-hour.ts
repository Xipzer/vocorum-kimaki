import type { Plugin } from '@opencode/plugin'

export type CacheWindows = { intervalMs: number; maxMs: number; sleepMs: number }
type Settings = Readonly<Record<string, unknown>> | undefined
type Ref = { providerID: string; id: string }

const MINUTE = 60_000
const FIVE_MINUTES: CacheWindows = { intervalMs: 4 * MINUTE, maxMs: 90 * MINUTE, sleepMs: 45 * MINUTE }
const HOUR: CacheWindows = { intervalMs: 54 * MINUTE, maxMs: 8 * 60 * MINUTE, sleepMs: 8 * 60 * MINUTE }

const ttl = (settings: Settings): unknown => Object(settings?.['cache']).ttl

export function wantsHour(settings: Settings): boolean {
  if (settings?.['cache'] !== undefined) return false
  const url = settings?.['baseURL']
  return url === undefined || (typeof url === 'string' && URL.canParse(url) && new URL(url).hostname === 'api.anthropic.com')
}

export async function registerCacheHour(ctx: Plugin.Context): Promise<(model: Ref) => CacheWindows> {
  const hour = new Set<string>()
  await ctx.model.transform((editor) => {
    hour.clear()
    for (const { provider } of editor.provider.list()) {
      for (const model of editor.list(provider.id)) {
        const id = String(model.id)
        const settings = { ...provider.settings, ...model.settings }
        const set = provider.id === 'anthropic' && wantsHour(settings)
        if (set) editor.update(provider.id, id, (one) => { one.settings = { ...one.settings, cache: { ttl: '1h' } } })
        if (set || ttl(settings) === '1h') hour.add(`${provider.id}/${id}`)
      }
    }
  })
  return ({ providerID, id }) => (hour.has(`${providerID}/${id}`) ? HOUR : FIVE_MINUTES)
}
