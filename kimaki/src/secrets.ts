import { oc, type Bot } from './bot.ts'
import { ConfigError } from './errors.ts'
import { callPeerBot } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { rememberSecret } from './secret-mask.ts'

const logger = createLogger('SECRETS')

export const SECRETS_INSTRUCTION_KEY = 'kimaki-secrets'
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/
const NAMES_FRESH_MS = 5 * 60_000

export async function callPeer(bot: Bot, route: string, input: Record<string, unknown>, timeoutMs = 20_000): Promise<Record<string, unknown> | null> {
  for (const dataDir of bot.peerDataDirs) {
    const answer = await callPeerBot({ dataDir, route, input, timeoutMs })
    if (!answer) continue
    if (!answer.ok) throw new ConfigError({ reason: answer.said ?? `the hub-side Kimaki did not answer: ${answer.reason}` })
    if (answer.data && typeof answer.data === 'object') return answer.data as Record<string, unknown>
  }
  return null
}

function hubOf(bot: Bot): string | null {
  return bot.hubGateway
}

const threadOf = (bot: Bot, asked: string, sessionId: string | undefined) => (sessionId && bot.store.getState().sessionThreads[sessionId]) || asked

export async function useSecrets(bot: Bot, { names, threadId: asked, forwarded = false, sessionId }: { names: readonly string[]; threadId: string; forwarded?: boolean; sessionId?: string }): Promise<Error | { values: Record<string, string> }> {
  const threadId = threadOf(bot, asked, sessionId)
  const bad = names.find((name) => !SECRET_NAME.test(name))
  if (bad) return new ConfigError({ reason: `Not a secret name: ${bad}` })
  const hub = hubOf(bot)
  if (!hub) {
    const answer = forwarded ? null : await callPeer(bot, 'secret.use', { names, threadId, ...(sessionId && { sessionId }), forwarded: true }).catch((error: Error) => error)
    if (answer instanceof Error) return answer
    if (!answer) return new ConfigError({ reason: 'No Vocorum hub on this machine: secrets come from the hub vault' })
    const values = Object.fromEntries(Object.entries(Object(answer['values'])).filter((v): v is [string, string] => typeof v[1] === 'string'))
    const missing = names.find((name) => !Object.hasOwn(values, name))
    if (missing) return new ConfigError({ reason: `The hub-side Kimaki gave no value for ${missing}` })
    for (const [name, value] of Object.entries(values)) rememberSecret(name, value)
    return { values }
  }
  const values: Record<string, string> = {}
  for (const name of names) {
    const response = await fetch(`${hub}/hub/secrets/use`, {
      method: 'POST',
      headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, thread: threadId }),
      signal: AbortSignal.timeout(15_000),
    }).catch((error: Error) => error)
    if (response instanceof Error) return new ConfigError({ reason: `The hub did not answer for ${name}: ${response.message}` })
    const body = (await response.json().catch(() => null)) as { value?: unknown; error?: unknown; reason?: unknown; message?: unknown } | null
    if (!response.ok || typeof body?.value !== 'string') {
      const reason = [body?.reason, body?.error, body?.message].find((part): part is string => typeof part === 'string' && part.length < 300)
      logger.warn(`secret ${name} for thread ${threadId}: hub answered ${response.status}`)
      return new ConfigError({ reason: `Secret ${name} is not available in this thread${reason ? `: ${reason}` : ` (hub answered ${response.status})`}` })
    }
    values[name] = body.value
    rememberSecret(name, body.value)
  }
  logger.log(`secret(s) ${names.join(', ')} used in thread ${threadId}`)
  void callPeer(bot, 'secret.remember', { values }).catch(() => undefined)
  return { values }
}

const askingHubs = new WeakMap<Bot, boolean>()
export const setHubAsksForSecrets = (bot: Bot, able: boolean) => void askingHubs.set(bot, able)
export const hubAsksForSecrets = (bot: Bot) => askingHubs.get(bot)

type Access = { names: string[]; ask: boolean }
const accessCache = new Map<string, Access & { at: number }>()
export function staleSecretNames(threadId: string) {
  const cached = accessCache.get(threadId)
  if (cached) cached.at = 0
}

export const secretNames = async (...of: Parameters<typeof secretAccess>): Promise<string[]> => (await secretAccess(...of)).names

export async function secretAccess(bot: Bot, asked: string, { forwarded = false, sessionId }: { forwarded?: boolean; sessionId?: string } = {}): Promise<Access> {
  const threadId = threadOf(bot, asked, sessionId)
  const cached = accessCache.get(threadId)
  if (cached && Date.now() - cached.at < NAMES_FRESH_MS) return cached
  const hub = hubOf(bot)
  const able = hubAsksForSecrets(bot)
  const peer = hub || forwarded ? null : await callPeer(bot, 'secret.names', { threadId, ...(sessionId && { sessionId }), forwarded: true }).catch(() => null)
  const ask = hub ? able === true && !!bot.store.getState().roots[threadId] : peer?.['ask'] === true
  const names = hub
    ? await fetch(`${hub}/hub/secrets?thread=${encodeURIComponent(threadId)}`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(10_000) })
      .then(async (response) => (response.ok ? ((await response.json()) as { names?: unknown }).names : null))
      .catch(() => null)
    : forwarded ? [] : peer?.['names'] ?? null
  if (!Array.isArray(names)) return cached ?? { names: [], ask }
  const valid = names.filter((name): name is string => typeof name === 'string' && SECRET_NAME.test(name)).sort()
  const known = hub ? able !== undefined : typeof peer?.['ask'] === 'boolean'
  const access = { names: valid, ask, at: known ? Date.now() : 0 }
  accessCache.set(threadId, access)
  return access
}

export function secretsInstructions(names: readonly string[], ask = false): string {
  return [
    names.length ? `Secrets from the Vocorum vault this thread may use: ${names.join(', ')}.` : 'This thread may use no secrets from the Vocorum vault yet.',
    'Use them only with `kimaki secret run NAME [NAME...] -- <command>`: that one command gets each as an environment',
    'variable of the same name, and its output shows `[secret: NAME]` in place of a value. Never ask the person for a',
    ...(ask ? [
      "secret's value, never print, echo or write one to a file, and never pass one on a command line. If you need a key",
      "that is not listed, or the person says they are about to paste one, run `kimaki secret ask NAME [NAME...] --for '<few words>'`",
      'at once, then end your turn: a card opens in this thread, the person puts the values in there, and you are woken with',
      'the names, or with the news that they dismissed it. Never ask them to type a key in the chat. `--new` asks for a new',
      'value of one that is listed and no longer works.',
    ] : [
      "secret's value, never print, echo or write one to a file, and never pass one on a command line. If a secret you",
      'need is not listed, ask the person to add it in Vocorum, Settings, Secrets.',
    ]),
  ].join('\n')
}

const written = new WeakMap<Bot, Map<string, string>>()
export async function syncSecretInstructions(bot: Bot, { sessionId, threadId }: { sessionId: string; threadId: string }): Promise<void> {
  if (!bot.hubGateway && bot.peerDataDirs.length === 0) return
  const { names, ask } = await secretAccess(bot, threadId, { sessionId })
  const value = names.length > 0 || ask ? secretsInstructions(names, ask) : ''
  const seen = written.get(bot) ?? new Map<string, string>()
  written.set(bot, seen)
  if (seen.get(sessionId) === value) return
  if (!seen.has(sessionId) && value === '') {
    seen.set(sessionId, '')
    const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
    if (listed instanceof Error || !listed.some((entry) => entry.key === SECRETS_INSTRUCTION_KEY)) return
  }
  const result = value
    ? await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: SECRETS_INSTRUCTION_KEY, value }))
    : await oc(bot, 'instructions.entry.remove', (client) => client.session.instructions.entry.remove({ sessionID: sessionId, key: SECRETS_INSTRUCTION_KEY }))
  if (result instanceof Error) return logger.warn(`secrets entry of ${sessionId}`, result)
  seen.set(sessionId, value)
}
