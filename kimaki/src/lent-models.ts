import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Events } from 'discord.js'

import type { Bot } from './bot.ts'
import { oc } from './bot.ts'
import { LENT_PROVIDER, type LentModel } from './lent-list.ts'
import { createLogger } from './logger.ts'
import { lentChanged } from './sessions.ts'

const logger = createLogger('LENT')
export const LENT_FEATURE = 'lent-models'
const RETRY_MS = 60_000
const readIds = (file: string): Promise<Record<string, string>> => fs.readFile(file, 'utf8').then((text) => Object.fromEntries(Object.entries(Object(JSON.parse(text))).filter((one): one is [string, string] => typeof one[1] === 'string')), () => ({}))
const slug = (name: string) => name.normalize('NFKD').replace(/[\p{M}'’]/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'model'

export type LentModels = ReturnType<typeof createLentModels>

export function createLentModels() {
  let models: LentModel[] | null = null, busy: Promise<unknown> = Promise.resolve(), retry: NodeJS.Timeout | undefined, stopped = false
  let had = false

  async function read(bot: Bot): Promise<LentModel[] | null> {
    const response = await fetch(`${bot.hubGateway}/hub/lent`, { headers: { authorization: `Bot ${bot.token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => null)
    if (response?.status === 404) return []
    const list: unknown = response?.ok ? Object(await response.json().catch(() => null))['models'] : null
    if (!Array.isArray(list)) return null
    const file = path.join(bot.dataDir, 'lent-ids.json'), before = await readIds(file), ids = { ...before }
    const found = list.flatMap((one: unknown) => {
      const { id, name, path, key, tokens } = Object(one) as Record<string, unknown>
      return typeof id === 'string' && typeof name === 'string' && typeof path === 'string' && path.startsWith('/hub/lent/') && typeof key === 'string' && typeof tokens === 'number' ? [{ id, name, url: `${bot.hubGateway}${path}`, key, tokens }] : []
    }).map((model) => {
      const short = `${slug(model.name)}-${model.id.slice(-4)}`
      const id = ids[model.id] ??= Object.values(ids).includes(short) ? `${slug(model.name)}-${model.id}` : short
      return { ...model, id }
    })
    if (JSON.stringify(ids) !== JSON.stringify(before)) await fs.writeFile(file, JSON.stringify(ids), { mode: 0o600 }).catch((error: Error) => logger.warn('lent models: their ids are not kept', error))
    return found
  }
  async function hand(bot: Bot) {
    if (!models) return
    const hub = crypto.createHash('sha256').update(bot.discord.user?.id ?? bot.dataDir).digest('hex').slice(0, 8)
    const call = () => oc(bot, 'lent models', (client) => client.rpc.call({ rpcID: 'kimaki-lent', method: 'set', location: { directory: bot.dataDir }, input: { hub, models: models! } }))
    const matters = had || models.length > 0
    let answer = await call()
    for (let attempt = 0; answer instanceof Error && matters && attempt < 5 && !stopped; attempt++) {
      await sleep(1_000, undefined, { ref: false })
      answer = await call()
    }
    if (!matters) return
    if (answer instanceof Error) return again(bot)
    lentChanged(bot, models.length > 0 ? `${LENT_PROVIDER}${hub}` : null)
    had = models.length > 0
  }
  function again(bot: Bot) {
    clearTimeout(retry)
    if (!stopped) retry = setTimeout(() => void look(bot), RETRY_MS).unref()
  }
  function look(bot: Bot) {
    if (stopped || !bot.hubGateway) return busy
    busy = busy.then(async () => {
      const list = await read(bot)
      if (!list) return again(bot)
      if (JSON.stringify(list) !== JSON.stringify(models ?? [])) logger.log(`${list.length} model(s) lent by friends`)
      models = list
      await hand(bot)
    }).catch((error: Error) => logger.warn('lent models', error))
    return busy
  }
  return {
    look,
    read,
    handAgain: (bot: Bot) => { if (models?.length) busy = busy.then(() => hand(bot)).catch(() => undefined) },
    settled: () => busy,
    any: () => Boolean(models?.length),
    start(bot: Bot) {
      const onRaw = (packet: { t?: string }) => { if (packet.t === 'LENT_CHANGED') void look(bot) }
      bot.discord.on(Events.Raw, onRaw)
      return () => { stopped = true; clearTimeout(retry); bot.discord.off(Events.Raw, onRaw) }
    },
  }
}
