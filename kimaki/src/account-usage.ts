import fs from 'node:fs'
import { readState, saveState } from './fork-state.ts'
import path from 'node:path'

import { Events } from 'discord.js'
import { oc, type Bot } from './bot.ts'
import { credential as credentialAction } from './commands/login-commands.ts'
import { createLogger } from './logger.ts'
import { createKeySpend } from './key-spend.ts'
import { loginEmail } from './login-account.ts'
import { loginKnown } from './login-keepalive.ts'
import {
  accountId, apart, ASK_EVERY_MS, askLogin, atFullWindow, createReporter, isRecord, keyHasCredit, keyRow, PROVIDERS, providerThreads, text, type AccountUsage,
} from './plan-report.ts'
import { BUTTON_FEATURE, SIGN_IN_FEATURE, startSignIns } from './sign-ins.ts'

const logger = createLogger('USAGE')

export type Block = { credentialID: string; modelID: string; until: number; reason: string; claim?: string }

export function blockState({ blocks, credentialID, kind, now }: { blocks: readonly Block[]; credentialID: string; kind: AccountUsage['kind']; now: number }): Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'> | null {
  const mine = blocks.filter((block) => block.credentialID === credentialID && block.until > now)
  const pick = [...mine].sort((a, b) => Number(b.modelID === '*') - Number(a.modelID === '*') || b.until - a.until)[0]
  if (!pick) return null
  const until = new Date(pick.until).toISOString()
  if (pick.reason === 'auth') return { state: 'needs_login', until }
  if (kind === 'key' && pick.reason === 'quota') return { state: 'no_credit', until }
  return { state: 'limited', until, ...(pick.modelID !== '*' && { model: pick.modelID }), ...(pick.claim && { limit: pick.claim }) }
}

export type LastLimited = Record<string, NonNullable<AccountUsage['last_limited']>>
export function noteLimited({ before, id, state, now }: { before: LastLimited; id: string; state: Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'>; now: number }): LastLimited {
  if (state.state !== 'limited' && state.state !== 'no_credit') return before
  const known = before[id]
  if (known && known.until === state.until && known.model === state.model && known.limit === state.limit) return before
  return { ...before, [id]: { at: new Date(now).toISOString(), ...(state.until && { until: state.until }), ...(state.model && { model: state.model }), ...(state.limit && { limit: state.limit }) } }
}

export async function planAccount({ account, action, find, act, report, movedTo }: {
  account: string
  action: 'activate' | 'remove'
  find: (account: string) => Promise<string | null>
  act: (credentialID: string, action: 'activate' | 'remove') => Promise<Error | unknown>
  report: () => Promise<void>
  movedTo?: (account: string) => string | undefined
}): Promise<{ ok: boolean; error?: string; moved_to?: string }> {
  const credentialID = await find(account)
  if (!credentialID) {
    if (action === 'activate') return { ok: false, error: 'gone' }
    await report()
    return { ok: true }
  }
  const done = await act(credentialID, action)
  if (done instanceof Error) return { ok: false, error: done.message.replace(/\s+/g, ' ').slice(0, 200) }
  await report()
  const moved = action === 'activate' ? movedTo?.(account) : undefined
  return { ok: true, ...(moved && { moved_to: moved }) }
}

const ASK_SOON_MS = 60_000
const TICK_MS = 30_000
const FIRST_MS = 45_000

export type Beside = {
  heard: (packet: { t?: string; d?: unknown }) => boolean
  soon: (login: Pick<AccountUsage, 'id' | 'provider' | 'account' | 'windows'>, now: number) => boolean
  read: (rows: AccountUsage[], options: { now: number; rotation: boolean }) => Promise<void>
  changed: (rows: readonly AccountUsage[], now: number) => Promise<boolean>
  movedTo: (account: string, rows: readonly AccountUsage[]) => string | undefined
}

const reports = () => process.env['KIMAKI_PLAN_REPORT'] !== '0'
export const accountFeatures = (): string[] => (reports() ? ['plan-account', SIGN_IN_FEATURE, BUTTON_FEATURE] : [])

export function startAccountUsage(bot: Bot, { firstMs = FIRST_MS, tickMs = TICK_MS, askEveryMs = ASK_EVERY_MS, beside }: { firstMs?: number; tickMs?: number; askEveryMs?: number; beside?: Beside } = {}): () => void {
  if (!bot.hubGateway || !reports()) return () => undefined
  const asked = new Map<string, { at: number; fields: Partial<AccountUsage> }>()
  const limitedFile = path.join(bot.dataDir, 'account-limits.json')
  const readLimited = (): LastLimited => {
    try {
      const value: unknown = readState(limitedFile)
      return isRecord(value) ? (value as LastLimited) : {}
    } catch {
      return {}
    }
  }
  let limited = readLimited()
  const spend = createKeySpend({ dataDir: bot.dataDir, dbFile: bot.opencodeDbFile })
  const send = createReporter(bot)
  let running: Promise<void> | null = null
  let reported = new Map<string, string>()
  let lastRows: readonly AccountUsage[] = []

  async function collect(now: number): Promise<AccountUsage[] | null> {
    const credentials = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (credentials instanceof Error) return null
    const rpc = await oc(bot, 'rpc.fallback.blocks', (client) => client.rpc.call({ rpcID: 'fallback', method: 'blocks', input: {}, location: { directory: bot.dataDir } }))
    const output = rpc instanceof Error ? null : rpc.output
    const blocks: Block[] = isRecord(output) && Array.isArray(output['blocks']) ? output['blocks'].flatMap((block): Block[] => (isRecord(block) && typeof block['credentialID'] === 'string' && typeof block['until'] === 'number' ? [{ credentialID: block['credentialID'], modelID: String(block['modelID'] ?? '*'), until: block['until'], reason: String(block['reason'] ?? ''), ...(text(block['claim']) && { claim: text(block['claim'])! }) }] : []))
      : []
    const rows: AccountUsage[] = []
    const activeKeys = new Map(credentials.filter((c) => c.active && c.value.type === 'key').map((c) => [c.integrationID, c.id] as const))
    await spend.count(now, activeKeys)
    for (const credential of credentials) {
      if (!PROVIDERS.has(credential.integrationID)) continue
      const value = credential.value
      const base = { id: credential.id, provider: credential.integrationID, active: credential.active, checked_at: new Date(now).toISOString() }
      if (value.type === 'key') {
        const key = value.key
        const before = asked.get(credential.id)
        let fields = before?.fields ?? {}
        if (credential.integrationID === 'anthropic' && (!before || now - before.at >= askEveryMs)) {
          const credit = await keyHasCredit(bot, key)
          fields = credit === null ? fields : { state: credit ? 'ok' : 'no_credit', checked_at: base.checked_at }
          asked.set(credential.id, { at: now, fields })
        }
        const state = blockState({ blocks, credentialID: credential.id, kind: 'key', now }) ?? { state: fields.state ?? ('ok' as const) }
        limited = noteLimited({ before: limited, id: credential.id, state, now })
        rows.push({ ...base, ...keyRow(credential, key), ...(fields.checked_at && { checked_at: fields.checked_at }), ...((s) => (s ? { spend: s } : {}))(spend.spendOf(credential.id, now)), ...state, ...(credential.active && { threads: providerThreads(bot.store.getState().threads, credential.integrationID) }), ...(limited[credential.id] && { last_limited: limited[credential.id] }) })
        continue
      }
      if (value.type !== 'oauth') continue
      const before = asked.get(credential.id)
      let fields = before?.fields ?? {}
      const soon = credential.active && beside?.soon({ provider: credential.integrationID, account: fields.account ?? loginEmail(credential), id: credential.id, windows: fields.windows }, now)
      if (value.expires > now && (!before || now - before.at >= (soon ? Math.min(askEveryMs, ASK_SOON_MS) : askEveryMs))) {
        fields = { ...fields, ...(await askLogin(credential.integrationID, value, base.checked_at)) }
        asked.set(credential.id, { at: now, fields })
      }
      const login = loginKnown(bot.dataDir, credential.id), health = login?.state
      const blocked = blockState({ blocks, credentialID: credential.id, kind: 'login', now }) ?? (health === 'dead' ? { state: 'needs_login' as const } : health === 'unreachable' ? { state: 'unreachable' as const } : null)
      const state: Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'> = blocked ?? atFullWindow(fields.windows)
      limited = noteLimited({ before: limited, id: credential.id, state, now })
      rows.push({ ...base, kind: 'login', fingerprint: credential.id, label: credential.label, ...((account) => account && { account })(loginEmail(credential)), ...fields, ...state, ...(login?.ends && { end: { at: login.ends, ...(login.estimated && { about: true }) } }), ...(credential.active && { threads: providerThreads(bot.store.getState().threads, credential.integrationID) }), ...(limited[credential.id] && { last_limited: limited[credential.id] }) })
    }
    const kept = Object.fromEntries(Object.entries(limited).filter(([id]) => rows.some((row) => row.id === id)))
    if (JSON.stringify(kept) !== JSON.stringify(readLimited())) saveState(limitedFile, kept)
    limited = kept
    await beside?.read(rows, { now, rotation: Boolean(output) })
    const told = apart(rows)
    reported = new Map(told.map((row) => [accountId(row), row.id]))
    lastRows = told
    return told
  }

  async function tick({ now: force = false }: { now?: boolean } = {}) {
    if (running && !force) return
    while (running) await running
    let finish = () => {}
    running = new Promise<void>((resolve) => (finish = resolve))
    try {
      const now = Date.now()
      let rows = await collect(now)
      if (!rows) return
      if (await beside?.changed(rows, now)) {
        rows = (await collect(now)) ?? rows
        force = true
      }
      await send(rows, { at: now, now: force })
    } finally {
      running = null
      finish()
    }
  }

  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (beside?.heard(packet)) return void tick({ now: true })
    if (packet.t !== 'PLAN_ACCOUNT' || !isRecord(packet.d)) return
    const { request, account, action } = packet.d
    if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(request) || typeof account !== 'string' || (action !== 'activate' && action !== 'remove')) return
    void (async () => {
      const answer = await planAccount({
        account,
        action,
        find: async (id) => reported.get(id) ?? ((await collect(Date.now())) && reported.get(id)) ?? null,
        act: (credentialID, operation) => credentialAction(bot, { id: credentialID, operation }),
        report: () => tick({ now: true }),
        movedTo: (id) => beside?.movedTo(id, lastRows),
      })
      logger.log(`${action} of ${account} for the hub: ${answer.ok ? 'done' : answer.error}`)
      const response = await fetch(`${bot.hubGateway}/hub/usage/plans/actions/${request}`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(answer), signal: AbortSignal.timeout(15_000) }).catch((error: Error) => error)
      if (response instanceof Error || !response.ok) logger.warn(`account action answer not taken: ${response instanceof Error ? response.message : response.status}`)
    })()
  }
  bot.discord.on(Events.Raw, onRaw)
  const endSignIns = startSignIns(bot, {
    report: () => tick({ now: true }),
    idOf: (credentialID) => ((row) => row && { id: accountId(row), account: row.account })(lastRows.find((row) => row.id === credentialID)),
  })

  const first = setTimeout(() => void tick(), firstMs)
  const timer = setInterval(() => void tick(), tickMs)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
    bot.discord.off(Events.Raw, onRaw)
    endSignIns()
  }
}
