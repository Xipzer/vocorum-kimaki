import crypto from 'node:crypto'

import { oc, type Bot } from './bot.ts'
import { createKeySpend } from './key-spend.ts'
import { createLogger } from './logger.ts'
import { loginEmail } from './login-account.ts'

const logger = createLogger('USAGE')

export const PROVIDERS = new Set(['anthropic', 'openai'])

export type UsageWindow = { name: string; used: number; resets_at: string | null }
export type AccountUsage = {
  id: string
  kind: 'login' | 'key'
  provider: string
  label: string
  account?: string
  plan?: string
  active: boolean
  state: 'ok' | 'limited' | 'no_credit' | 'needs_login' | 'unreachable'
  until?: string
  model?: string
  limit?: string
  windows?: UsageWindow[]
  balance?: { amount: number; currency: string }
  extra?: { enabled: boolean; used: number | null; limit: number | null }
  spend?: { today: number; month: number; counter?: string }
  threads?: Array<{ id: string; working: boolean }>
  fingerprint: string
  copy?: string
  own?: { limit: number; reached: boolean; used?: number; until?: number }
  end?: { at: number; about?: true }
  last_limited?: { at: string; until?: string; model?: string; limit?: string }
  checked_at: string
}

type Json = Record<string, unknown>
export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
export const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const fraction = (percent: number) => Math.min(1, Math.max(0, Math.round(percent * 10) / 1000))

export function claudeWindows(usage: unknown): { windows: UsageWindow[]; extra?: AccountUsage['extra'] } {
  if (!isRecord(usage)) return { windows: [] }
  const windows = Object.entries(usage).flatMap(([name, value]): UsageWindow[] => {
    const used = isRecord(value) ? (number(value['utilization_precise']) ?? number(value['utilization'])) : undefined
    if (!isRecord(value) || used === undefined || name === 'extra_usage') return []
    return [{ name, used: fraction(used), resets_at: text(value['resets_at']) ? new Date(String(value['resets_at'])).toISOString() : null }]
  })
  const extra = isRecord(usage['extra_usage']) ? usage['extra_usage'] : null
  return { windows, ...(extra && typeof extra['is_enabled'] === 'boolean' && { extra: { enabled: extra['is_enabled'], used: number(extra['used_credits']) ?? null, limit: number(extra['monthly_limit']) ?? null } }) }
}

export function claudePlan(profile: unknown): { plan?: string; account?: string } {
  const organization = isRecord(profile) && isRecord(profile['organization']) ? profile['organization'] : {}
  const account = isRecord(profile) && isRecord(profile['account']) ? profile['account'] : {}
  const type = text(organization['organization_type'])
  const plan = text(organization['plan_display_name']) ?? (type === 'claude_max' ? 'Claude Max' : type === 'claude_pro' ? 'Claude Pro' : type)
  return { ...(plan && { plan }), ...(text(account['email']) && { account: text(account['email'])! }) }
}

export function chatgptUsage(usage: unknown): Pick<AccountUsage, 'plan' | 'account' | 'windows' | 'balance'> & { limited: boolean } {
  if (!isRecord(usage)) return { limited: false }
  const limits = isRecord(usage['rate_limit']) ? usage['rate_limit'] : {}
  const windows = [limits['primary_window'], limits['secondary_window']].flatMap((value): UsageWindow[] => {
    const used = isRecord(value) ? number(value['used_percent']) : undefined
    if (!isRecord(value) || used === undefined) return []
    const seconds = number(value['limit_window_seconds']) ?? 0
    const name = seconds === 604_800 ? 'seven_day' : seconds === 18_000 ? 'five_hour' : seconds ? `${Math.round(seconds / 3600)}_hour` : 'window'
    const reset = number(value['reset_at'])
    return [{ name, used: fraction(used), resets_at: reset ? new Date(reset * 1000).toISOString() : null }]
  })
  const credits = isRecord(usage['credits']) ? usage['credits'] : {}
  const amount = credits['has_credits'] === true ? Number(credits['balance']) : NaN
  const plan = text(usage['plan_type'])
  return {
    ...(plan && { plan: `ChatGPT ${plan.charAt(0).toUpperCase()}${plan.slice(1)}` }),
    ...(text(usage['email']) && { account: text(usage['email'])! }),
    ...(windows.length > 0 && { windows }),
    ...(Number.isFinite(amount) && { balance: { amount, currency: 'credits' } }),
    limited: limits['limit_reached'] === true,
  }
}

export function providerThreads(threads: Readonly<Record<string, { turn: { model: { providerID: string } | null } | null; recentModels?: readonly string[] }>>, provider: string): Array<{ id: string; working: boolean }> {
  return Object.entries(threads)
    .flatMap(([id, view]) => {
      if (view.turn?.model) return view.turn.model.providerID === provider ? [{ id, working: true }] : []
      return view.recentModels?.[0]?.startsWith(`${provider}/`) ? [{ id, working: view.turn !== null }] : []
    })
    .sort((a, b) => a.id.localeCompare(b.id))
}


const PROVIDER_NAMES: Record<string, { plan: string; key: string; prefix: string }> = {
  anthropic: { plan: 'Claude', key: 'Anthropic', prefix: 'claude' },
  openai: { plan: 'ChatGPT', key: 'OpenAI', prefix: 'chatgpt' },
}
const HOUR = 3_600_000
const WINDOWS: Record<string, { label: string; window: number }> = {
  five_hour: { label: '5-hour limit', window: 5 * HOUR },
  seven_day: { label: 'Weekly limit', window: 168 * HOUR },
  seven_day_opus: { label: 'Weekly limit, Opus', window: 168 * HOUR },
  seven_day_sonnet: { label: 'Weekly limit, Sonnet', window: 168 * HOUR },
}
const STATUS: Record<AccountUsage['state'], string> = { ok: 'ok', limited: 'limited', no_credit: 'credit', needs_login: 'login', unreachable: 'unreachable' }
const ms = (iso: string | undefined | null) => (iso ? Date.parse(iso) : undefined)
const defined = <T extends Record<string, unknown>>(value: T): Partial<T> => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>

export function accountId(row: Pick<AccountUsage, 'provider' | 'kind' | 'account' | 'fingerprint'> & { copy?: string }): string {
  const prefix = PROVIDER_NAMES[row.provider]?.prefix ?? row.provider
  const email = !row.copy && row.kind === 'login' && row.account && /^[A-Za-z0-9_.@+-]{3,100}$/.test(row.account) && !/[A-Za-z0-9_+-]{32,}/.test(row.account) ? row.account.toLowerCase() : null
  return email ? `${prefix}:${email}` : `${prefix}:${row.kind}:${crypto.createHash('sha256').update(row.copy ?? row.fingerprint).digest('hex').slice(0, 12)}`
}

export function apart(rows: readonly AccountUsage[]): AccountUsage[] {
  const rank = (row: AccountUsage) => (row.state === 'needs_login' ? 4 : row.state === 'unreachable' ? 2 : 0) + (row.active ? 0 : 1)
  const first = new Map<string, AccountUsage>()
  for (const row of rows.toSorted((a, b) => rank(a) - rank(b))) if (!first.has(accountId(row))) first.set(accountId(row), row)
  return rows.map((row) => (first.get(accountId(row)) === row ? row : { ...row, copy: row.id }))
}

export function toWire(row: AccountUsage): Record<string, unknown> {
  const names = PROVIDER_NAMES[row.provider]
  const limited = row.state === 'limited' || row.state === 'no_credit'
  return {
    id: accountId(row),
    provider: row.kind === 'key' ? (names?.key ?? row.provider) : (names?.plan ?? row.provider),
    kind: row.kind === 'key' ? 'key' : 'plan',
    name: row.kind === 'key' ? row.label.replace(/ …[^ ]*$/, '') : (row.plan ?? row.label),
    hint: row.kind === 'key' ? row.label.match(/…[^ ]*$/)?.[0] : (row.account ?? row.label),
    ...(row.account && { account: row.account }),
    active: row.active,
    status: STATUS[row.state],
    ...(row.state !== 'ok' && { until: ms(row.until) ?? null }),
    ...(limited && row.last_limited && { since: ms(row.last_limited.at) }),
    ...((row.limit || row.model) && { limited_by: defined({ limit: row.limit, model: row.model }) }),
    ...(row.own && { own_limit: row.own.limit, ...(row.own.reached && { at_own_limit: true }) }),
    ...(row.end && { ends_at: row.end.at, ...(row.end.about && { ends_about: true }) }),
    limits: (row.windows ?? []).map((window) => ({
      id: window.name,
      label: WINDOWS[window.name]?.label ?? window.name.replaceAll('_', ' '),
      used: Math.round(window.used * 1000) / 10,
      ...(WINDOWS[window.name] && { window: WINDOWS[window.name]!.window }),
      resets_at: ms(window.resets_at) ?? null,
    })),
    ...(row.balance && { balance: { amount: row.balance.amount, unit: row.balance.currency } }),
    ...(row.spend && { spend: row.spend }),
    ...(row.extra && { extra: defined({ enabled: row.extra.enabled, used: row.extra.used ?? undefined, limit: row.extra.limit ?? undefined }) }),
    ...(row.last_limited && { last_limited: defined({ at: ms(row.last_limited.at), until: ms(row.last_limited.until), limit: row.last_limited.limit, model: row.last_limited.model }) }),
    threads: row.threads ?? [],
    read_at: Date.parse(row.checked_at),
  }
}

export async function putAccounts(bot: Pick<Bot, 'hubGateway' | 'token'>, rows: readonly AccountUsage[]): Promise<Error | Response> {
  return fetch(`${bot.hubGateway}/hub/usage/plans`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ accounts: rows.map(toWire) }), signal: AbortSignal.timeout(20_000) }).catch((error: Error) => error)
}


async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) }).catch(() => null)
  return response?.ok ? response.json().catch(() => null) : null
}

export async function askLogin(provider: string, value: { access: string; metadata?: unknown }, checkedAt: string): Promise<Partial<AccountUsage>> {
  if (provider === 'anthropic') {
    const headers = { authorization: `Bearer ${value.access}`, 'anthropic-beta': 'oauth-2025-04-20' }
    const [profile, usage] = await Promise.all([getJson('https://api.anthropic.com/api/oauth/profile', headers), getJson('https://api.anthropic.com/api/oauth/usage', headers)])
    const { windows, extra } = claudeWindows(usage)
    return { ...claudePlan(profile), ...(usage !== null && { windows, checked_at: checkedAt }), ...(extra && { extra }) }
  }
  const account = isRecord(value.metadata) ? text(value.metadata['accountID']) : undefined
  const { limited: _limited, ...rest } = chatgptUsage(await getJson('https://chatgpt.com/backend-api/wham/usage', { authorization: `Bearer ${value.access}`, ...(account && { 'chatgpt-account-id': account }) }))
  return { ...rest, ...(rest.windows && { checked_at: checkedAt }) }
}

export async function atAnthropic(bot: Pick<Bot, 'opencode' | 'dataDir'>): Promise<boolean> {
  const found = await oc(bot, 'provider.get', (client) => client.provider.get({ providerID: 'anthropic', location: { directory: bot.dataDir } }))
  if (found instanceof Error) return false
  const urls = [found.data.settings?.['baseURL'], process.env['ANTHROPIC_BASE_URL']].filter((url) => url !== undefined && url !== '')
  return urls.every((url) => URL.canParse(String(url)) && new URL(String(url)).hostname === 'api.anthropic.com')
}

export function atFullWindow(windows: readonly UsageWindow[] | undefined): Pick<AccountUsage, 'state' | 'until' | 'limit'> {
  const full = windows?.filter((window) => window.used >= 1).sort((a, b) => (b.resets_at ?? '').localeCompare(a.resets_at ?? ''))[0]
  return full ? { state: 'limited', ...(full.resets_at && { until: full.resets_at }), limit: full.name } : { state: 'ok' }
}

export async function keyHasCredit(bot: Pick<Bot, 'opencode' | 'dataDir'>, key: string): Promise<boolean | null> {
  if (!(await atAnthropic(bot))) return null
  const response = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
    method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }), signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  if (!response) return null
  if (response.ok) return true
  return /credit balance/i.test(await response.text().catch(() => '')) ? false : null
}


export const ASK_EVERY_MS = 5 * 60_000
const REPORT_GAP_MS = 60_000

export function createReporter(bot: Pick<Bot, 'hubGateway' | 'token'>): (rows: readonly AccountUsage[], options: { at: number; now?: boolean }) => Promise<void> {
  let lastSent = '', lastSentAt = 0, missing = false
  return async (rows, { at, now = false }) => {
    const digest = JSON.stringify(rows.map(toWire).map(({ read_at: _at, ...row }) => row))
    if (!now && (digest === lastSent || at - lastSentAt < REPORT_GAP_MS)) return
    const response = await putAccounts(bot, rows)
    lastSentAt = at
    if (response instanceof Error || !response.ok) {
      if (!missing) logger.warn(`usage report not taken by the hub, trying again each minute: ${response instanceof Error ? response.message : `${response.status} ${(await response.text().catch(() => '')).slice(0, 200)}`}`)
      missing = true
      return
    }
    if (missing) logger.log('usage report taken by the hub again')
    missing = false
    lastSent = digest
    logger.log(`reported ${rows.length} account(s) to the hub`)
  }
}

export function keyRow(credential: { id: string; label: string; active: boolean; integrationID: string }, key: string): Pick<AccountUsage, 'id' | 'provider' | 'active' | 'kind' | 'fingerprint' | 'label'> {
  return { id: credential.id, provider: credential.integrationID, active: credential.active, kind: 'key', fingerprint: crypto.createHash('sha256').update(key).digest('hex'), label: `${credential.label} …${key.slice(-4)}` }
}

export function startPlanReport(bot: Bot, { tickMs = 30_000, askEveryMs = ASK_EVERY_MS, firstMs = 45_000 }: { tickMs?: number; askEveryMs?: number; firstMs?: number } = {}): () => void {
  if (!bot.hubGateway || process.env['KIMAKI_PLAN_REPORT'] === '0') return () => undefined
  const asked = new Map<string, { at: number; fields: Partial<AccountUsage> }>()
  const spend = createKeySpend({ dataDir: bot.dataDir, dbFile: bot.opencodeDbFile })
  const report = createReporter(bot)
  let busy = false

  async function look() {
    const at = Date.now(), checkedAt = new Date(at).toISOString()
    const saved = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (saved instanceof Error) return
    const credentials = saved.filter((credential) => PROVIDERS.has(credential.integrationID))
    await spend.count(at, new Map(credentials.filter((c) => c.active && c.value.type === 'key').map((c) => [c.integrationID, c.id])))
    const rows: AccountUsage[] = []
    for (const credential of credentials) {
      const { value } = credential, before = asked.get(credential.id)
      let fields = before?.fields ?? {}
      const due = !before || at - before.at >= askEveryMs
      const threads = credential.active ? { threads: providerThreads(bot.store.getState().threads, credential.integrationID) } : {}
      if (value.type === 'key') {
        if (credential.integrationID === 'anthropic' && due) {
          const credit = await keyHasCredit(bot, value.key)
          if (credit !== null) fields = { state: credit ? 'ok' : 'no_credit', checked_at: checkedAt }
          asked.set(credential.id, { at, fields })
        }
        const spent = spend.spendOf(credential.id, at)
        rows.push({ ...keyRow(credential, value.key), state: 'ok', checked_at: checkedAt, ...fields, ...(spent && { spend: spent }), ...threads })
      } else if (value.type === 'oauth') {
        if (due && value.expires > at) {
          fields = { ...fields, ...(await askLogin(credential.integrationID, value, checkedAt)) }
          asked.set(credential.id, { at, fields })
        }
        const account = loginEmail(credential)
        rows.push({ id: credential.id, provider: credential.integrationID, active: credential.active, kind: 'login', fingerprint: credential.id, label: credential.label, checked_at: checkedAt, ...(account && { account }), ...fields, ...atFullWindow(fields.windows), ...threads })
      }
    }
    await report(apart(rows), { at })
  }

  const tick = async () => {
    if (busy) return
    busy = true
    await look().catch((error: Error) => logger.warn('usage report', error))
    busy = false
  }
  const first = setTimeout(() => void tick(), firstMs), timer = setInterval(() => void tick(), tickMs)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
