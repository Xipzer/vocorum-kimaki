import type { Plugin } from '@opencode/plugin'
import { Model, Provider, Rpc } from '@opencode/plugin'
import { Schema } from 'effect'

import { LENT_PROVIDER, type LentModel } from '../lent-list.ts'

const [decodeProvider, decodeModel] = [Schema.decodeUnknownSync(Provider.Info), Schema.decodeUnknownSync(Model.Info)]
const OBJECT = { type: 'object' } as const
export const LentRpc = Rpc.define({ id: 'kimaki-lent', methods: { set: { input: OBJECT, output: OBJECT } }, events: {} })

type Shared = { hubs: Map<string, LentModel[]>; reloads: Set<() => Promise<void>> }
const SHARED = Symbol.for('kimaki.lent')
const shared = (): Shared => Reflect.get(globalThis, SHARED) ?? (Reflect.set(globalThis, SHARED, { hubs: new Map(), reloads: new Set() }), Reflect.get(globalThis, SHARED))

const isModel = (value: unknown): value is LentModel => {
  const { id, name, url, key, tokens } = Object(value) as Record<string, unknown>
  return [id, name, url, key].every((one) => typeof one === 'string' && one) && URL.canParse(String(url)) && Number.isInteger(tokens) && Number(tokens) > 0
}

export async function registerLent(ctx: Plugin.Context): Promise<void> {
  const { hubs, reloads } = shared()
  await ctx.provider.transform((editor) => {
    for (const [hub, models] of hubs) {
      const providerID = `${LENT_PROVIDER}${hub}`
      if (models.length === 0) continue
      editor.add({
        info: decodeProvider({ id: providerID, name: 'Lent by friends', activation: 'enabled', package: '@opencode/ai/providers/openai-compatible' }),
        models: models.map((model) => decodeModel({
          id: model.id, modelID: 'model', providerID, name: model.name, status: 'active', enabled: true, time: { released: 0 }, cost: [], variants: [], settings: { baseURL: model.url },
          capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: model.tokens, output: Math.min(8_192, Math.floor(model.tokens / 4)) },
        })),
      })
    }
  })
  await ctx.session.hook('http.request', (event) => {
    if (!event.model.providerID.startsWith(LENT_PROVIDER)) return
    const lent = hubs.get(event.model.providerID.slice(LENT_PROVIDER.length))?.find((model) => model.id === event.model.id)
    if (!lent || !event.request.url.startsWith(`${lent.url}/`)) return
    const headers = new Headers(event.request.headers)
    headers.set('authorization', `Bearer ${lent.key}`)
    event.request = new Request(event.request, { headers, redirect: 'error' })
  })
  const reload = () => ctx.provider.reload()
  reloads.add(reload)
  await ctx.rpc.register(LentRpc, {
    set: async (input: unknown) => {
      const { hub, models } = Object(input) as { hub?: unknown; models?: unknown }
      if (typeof hub !== 'string' || !/^[a-z0-9]{1,16}$/.test(hub) || !Array.isArray(models)) return { taken: 0 }
      const next = models.filter(isModel)
      if (JSON.stringify(hubs.get(hub) ?? []) === JSON.stringify(next)) return { taken: next.length }
      hubs.set(hub, next)
      await Promise.all([...reloads].map((one) => one().catch(() => reloads.delete(one))))
      return { taken: next.length }
    },
  }).catch(() => undefined)
}
