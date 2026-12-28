import { setTimeout as sleep } from 'node:timers/promises'

import { ButtonStyle, Events } from 'discord.js'
import type { IntegrationInfo } from '@opencode/client'
import { oc, type Bot } from './bot.ts'
import { button, buttonRow } from './format-parts.ts'
import { loginAccount, loginEmail } from './login-account.ts'
import { loginFinished } from './login-finished.ts'
import { createLogger } from './logger.ts'
import { isRecord, text } from './plan-report.ts'

const logger = createLogger('SIGN-IN')

export const SIGN_IN_FEATURE = 'sign-in'
export const BUTTON_FEATURE = 'sign-in-all'
const MAKERS: Record<string, string> = { Claude: 'anthropic', ChatGPT: 'openai' }
const LIVES_MS = 10 * 60_000
const LOOK_MS = 1_000
const METHOD_MS = 20_000

const REFUSED = 'The sign-in was not accepted. Begin it again.'
const OTHERS = 'That is the answer to another sign-in. Begin it again.'
const EMPTY = 'There is no code in that. Copy the whole address of the last page.'
const NO_PAGE = 'No sign-in for another device here. Sign in with /login.'
const QUIET = 'OpenCode does not answer on this computer.'
const FORGOTTEN = 'Kimaki started again on this computer. Begin the sign-in again.'

type Report = { report: () => Promise<void>; idOf: (credentialID: string) => { id: string; account?: string } | undefined }
const reports = new WeakMap<Bot, Report>()
const offering = new WeakMap<Bot, boolean>()
export const hubSignsIn = (bot: Bot, able: boolean) => void offering.set(bot, able)

export const EVERYWHERE = 'vocorum:sign-in-all:'
export const everywhereButton = (bot: Bot, integrationID: string, waitMs = 5_000) =>
  Promise.race([buttonFor(bot, integrationID).catch(() => []), sleep(waitMs, undefined, { ref: false }).then(() => [])])

async function buttonFor(bot: Bot, integrationID: string) {
  const known = reports.get(bot)
  if (!known || !offering.get(bot) || !Object.values(MAKERS).includes(integrationID)) return []
  const all = await oc(bot, 'credential.list', (client) => client.credential.list())
  const made = all instanceof Error ? undefined : all.find((c) => c.integrationID === integrationID && c.active)
  if (made?.value.type !== 'oauth') return []
  await known.report()
  const line = known.idOf(made.id), customId = line?.account && EVERYWHERE + line.id
  return customId && customId.length <= 100 ? [buttonRow([button({ customId, label: 'Sign in on all computers', style: ButtonStyle.Success })])] : []
}

type Result = { state: 'done' | 'other' | 'failed' | 'expired'; account?: string; error?: string }
type Attempt = { integrationID: string; attemptID: string; location: { directory: string } }
type Open = { request: Attempt; expected?: string; known: Set<string>; used?: string; page: { url: string }; stopped?: true }

export function pasteMethod(provider: Pick<IntegrationInfo, 'methods'>): string | undefined {
  const oauth = provider.methods.filter((method) => method.type === 'oauth')
  return (oauth.find((method) => method.id.endsWith('-headless') && !/legacy/i.test(method.label)) ?? oauth.find((method) => !/legacy/i.test(method.label) && !/browser/i.test(method.label)))?.id
}

export function wrongAnswer({ url, answer }: { url: string; answer: string }): string | null {
  const asked = URL.parse(url)?.searchParams.get('state')
  const given = URL.parse(answer), [bare = '', after] = answer.trim().split('#', 2)
  const page = given && /^https?:$/.test(given.protocol)
  const code = page ? given.searchParams.get('code') : bare, state = page ? given.searchParams.get('state') : after
  if (page && given.searchParams.get('error')) return REFUSED
  if (!code) return EMPTY
  return asked && state && state !== asked ? OTHERS : null
}

export function startSignIns(bot: Bot, { report, idOf, lookMs = LOOK_MS, methodMs = METHOD_MS }: Report & {
  lookMs?: number
  methodMs?: number
}): () => void {
  const open = new Map<string, Open>()
  let over = false
  reports.set(bot, { report, idOf })

  const hub = (method: 'GET' | 'PUT', ref: string, body?: object) =>
    fetch(`${bot.hubGateway}/hub/usage/sign-ins/${ref}`, { method, headers: { authorization: `Bot ${bot.token}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) }).catch(() => null)
  const tell = async (ref: string, body: Result | { url: string; paste: boolean }) => {
    const response = await hub('PUT', ref, body)
    if (!response?.ok) logger.warn(`the hub did not take a step of a sign-in: ${response?.status ?? 'not reached'}`)
    return response?.ok === true
  }
  const saved = async (provider: string) => {
    const all = await oc(bot, 'credential.list', (client) => client.credential.list())
    return all instanceof Error ? null : all.filter((c) => c.integrationID === provider)
  }

  async function methodOf(integrationID: string, location: { directory: string }) {
    for (const end = Date.now() + methodMs; ; await sleep(500)) {
      const info = await oc(bot, 'integration.get', (client) => client.integration.get({ integrationID, location }))
      const method = info instanceof Error ? undefined : pasteMethod(info.data)
      if (method || Date.now() >= end) return method
    }
  }

  async function begin(ref: string, step: Record<string, unknown>): Promise<string | null> {
    const integrationID = MAKERS[text(step['provider']) ?? ''], location = { directory: bot.dataDir }
    const methodID = integrationID && (await methodOf(integrationID, location))
    if (!integrationID || !methodID) return NO_PAGE
    const before = await saved(integrationID)
    if (!before) return QUIET
    const made = await oc(bot, 'integration.oauth.connect', (client) => client.integration.oauth.connect({ integrationID, methodID, location }))
    if (made instanceof Error) return QUIET
    const request = { integrationID, attemptID: made.data.attemptID, location }
    if (made.data.mode !== 'code' && !('paste' in made.data && made.data.paste === true)) {
      await cancel(request)
      return NO_PAGE
    }
    const it: Open = { request, expected: text(step['account'])?.toLowerCase(), known: new Set(before.map((c) => c.id)), used: before.find((c) => c.active)?.id, page: { url: made.data.url } }
    open.set(ref, it)
    if (await tell(ref, { url: made.data.url, paste: true })) void watch(ref, it)
    else await end(ref, it)
    return null
  }

  const cancel = (request: Attempt) => oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel(request))
  async function end(ref: string, it: Open) {
    it.stopped = true
    open.delete(ref)
    await cancel(it.request)
  }

  async function watch(ref: string, it: Open) {
    const end = Date.now() + LIVES_MS
    while (!it.stopped && !over) {
      await sleep(lookMs, undefined, { ref: false })
      if (it.stopped || over) return
      const now = await saved(it.request.integrationID)
      const used = now?.find((c) => c.active && it.known.has(c.id))
      if (used) it.used = used.id
      const status = await oc(bot, 'integration.oauth.status', (client) => client.integration.oauth.status(it.request))
      if (it.stopped) return
      const said = status instanceof Error ? 'pending' : status.data.status
      if (said === 'pending' && Date.now() < end) continue
      it.stopped = true
      open.delete(ref)
      if (said === 'pending') await cancel(it.request)
      const result: Result = said === 'complete' ? await settle(it) : said === 'failed' ? { state: 'failed', error: REFUSED } : { state: 'expired' }
      logger.log(`a sign-in to ${it.request.integrationID} from the app: ${result.state}`)
      return tell(ref, result)
    }
  }

  async function settle(it: Open): Promise<Result> {
    const now = await saved(it.request.integrationID)
    const fresh = now?.filter((c) => !it.known.has(c.id)) ?? []
    const made = fresh.find((c) => it.expected !== undefined && loginEmail(c)?.toLowerCase() === it.expected) ?? fresh.at(-1)
    const used = now?.find((c) => c.id === it.used)
    if (!made) {
      await report()
      return { state: 'done' }
    }
    const account = loginAccount(made)
    if (used && made.active && !(account && loginAccount(used) === account)) {
      await use(used.id)
      if ((await loginFinished(bot, used.id, { now: true })).finished && (await saved(it.request.integrationID))?.some((c) => c.id === used.id && c.active)) await use(made.id)
    }
    await report()
    const known = idOf(made.id), whose = (known?.account ?? loginEmail(made))?.toLowerCase()
    const other = it.expected !== undefined && whose !== undefined && whose !== it.expected
    if (!other && (await removeEnded(made.id, it.request.integrationID))) await report()
    const id = (idOf(made.id) ?? known)?.id
    return { state: other ? 'other' : 'done', ...(id && { account: id }) }
  }

  async function use(credentialID: string) {
    const done = await oc(bot, 'credential.activate', (client) => client.credential.activate({ credentialID }))
    if (done instanceof Error) logger.warn('after a sign-in the login in use was not changed', done)
  }

  async function removeEnded(made: string, provider: string) {
    const now = await saved(provider), account = loginAccount(now?.find((c) => c.id === made) ?? { integrationID: provider, label: '', value: { type: 'none' } })
    let gone = 0
    for (const old of now ?? []) {
      if (!account || old.id === made || old.active || old.value.type !== 'oauth' || old.value.expires > Date.now() || loginAccount(old) !== account) continue
      if (!(await loginFinished(bot, old.id, { now: true })).finished) continue
      const removed = await oc(bot, 'credential.remove', (client) => client.credential.remove({ credentialID: old.id }))
      if (!(removed instanceof Error)) gone++
    }
    return gone > 0
  }

  async function finish(it: Open, answer: string): Promise<string | null> {
    const wrong = wrongAnswer({ url: it.page.url, answer })
    if (wrong) return wrong
    const done = await oc(bot, 'integration.oauth.complete', (client) => client.integration.oauth.complete({ ...it.request, code: answer }))
    return done instanceof Error ? REFUSED : null
  }

  async function step(ref: string) {
    const response = await hub('GET', ref)
    const next: unknown = response?.ok ? await response.json().catch(() => null) : null
    if (!isRecord(next)) return
    const it = open.get(ref)
    if (next['step'] === 'cancel') {
      if (it) await end(ref, it)
      return
    }
    const error = next['step'] === 'begin' ? await begin(ref, next) : next['step'] === 'finish' && typeof next['answer'] === 'string' ? (it ? await finish(it, next['answer']) : FORGOTTEN) : null
    if (!error) return
    if (it) await end(ref, it)
    logger.log(`a sign-in from the app did not go on: ${error}`)
    await tell(ref, { state: 'failed', error })
  }

  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'SIGN_IN' || !isRecord(packet.d)) return
    const { ref } = packet.d
    if (typeof ref === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(ref)) void step(ref)
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => {
    over = true
    reports.delete(bot)
    bot.discord.off(Events.Raw, onRaw)
    for (const it of open.values()) void cancel(it.request)
    open.clear()
  }
}
