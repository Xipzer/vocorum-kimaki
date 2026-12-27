import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Events, MessageFlags } from 'discord.js'
import { isSessionNotFoundError } from '@opencode/client'

import { fetchConversation, type Bot } from './bot.ts'
import { ConfigError, DiscordError, OpenCodeError } from './errors.ts'
import { hubJson, hubRequest, hubSender, transient } from './hub-sender.ts'
import { createLogger } from './logger.ts'
import { showsRun } from './discord-copy.ts'
import { fanOutToPeers } from './mirror.ts'
import { arrived, send } from './prompt.ts'
import { HUB_SECRET_NAME } from './secret-name.ts'
import { callPeer, hubAsksForSecrets, setHubAsksForSecrets, staleSecretNames } from './secrets.ts'

const logger = createLogger('SECRETS')
export const SECRET_ASK_FEATURE = 'secret-ask'
const SETTLED = 'SECRET_ASK_SETTLED'

const isId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
const namesOf = (list: unknown) => (Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string' && HUB_SECRET_NAME.test(name)) : [])
const line = (text: string) => text.replace(/\s+/g, ' ').trim()

type AskInput = { names: readonly string[]; why?: string; renew?: boolean; threadId: string; sessionId?: string; forwarded?: boolean }
export type Asked = { id: string | null; names: string[]; had: string[] }

export async function askSecrets(bot: Bot, { forwarded = false, ...input }: AskInput): Promise<Error | Asked> {
  if (!bot.hubGateway) {
    const answer = forwarded ? null : await callPeer(bot, 'secret.ask', { ...input, forwarded: true }).catch((error: Error) => error)
    if (answer instanceof Error) return answer
    if (!answer) return new ConfigError({ reason: 'No Vocorum hub on this machine: secrets come from the hub vault' })
    return { id: isId(answer['id']) ? answer['id'] : null, names: namesOf(answer['names']), had: namesOf(answer['had']) }
  }
  const able = hubAsksForSecrets(bot)
  if (able === undefined) return new ConfigError({ reason: 'The hub is not connected yet. Try again in a minute' })
  if (!able) return new ConfigError({ reason: 'This hub is too old to ask for keys. Ask the person to add them in Vocorum, Settings, Secrets' })
  const { sessionThreads, roots } = bot.store.getState()
  const thread = (input.sessionId && sessionThreads[input.sessionId]) || input.threadId
  if (!roots[thread]) return new ConfigError({ reason: 'This thread is not in Vocorum. Ask the person to add the keys in Vocorum, Settings, Secrets' })
  const response = await hubJson(bot.token, `${bot.hubGateway}/hub/secret-asks`, { thread, names: input.names, ...(input.why && { for: input.why }), ...(input.renew && { new: true }) }, 'POST', 15_000).catch((error: Error) => error)
  if (response instanceof Error) return new ConfigError({ reason: `The hub did not answer: ${response.message}` })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok || !body) {
    const reason = [body?.['reason'], body?.['error'], body?.['message']].find((part): part is string => typeof part === 'string' && part.length < 300)
    logger.warn(`keys for thread ${thread}: hub answered ${response.status}`)
    return new ConfigError({ reason: `The hub did not take the request: ${reason ?? response.status}` })
  }
  const asked: Asked = { id: isId(body['id']) ? body['id'] : null, names: namesOf(body['names']), had: namesOf(body['had']) }
  if (asked.id) {
    logger.log(`${asked.names.join(', ')} asked for in thread ${thread}`)
    fanOutToPeers(bot, 'secret.asked', { sessionId: roots[thread], names: asked.names, ...(input.why && { why: input.why }), ...(typeof body['url'] === 'string' && { url: body['url'] }) })
  }
  return asked
}

export async function showAsked(bot: Bot, { sessionId, names, why, url }: { sessionId: string; names: readonly string[]; why?: string; url?: string }): Promise<Error | { shown: boolean }> {
  const threadId = bot.store.getState().sessionThreads[sessionId]
  if (bot.hubGateway || !threadId || !showsRun(bot, threadId)) return { shown: false }
  const thread = await fetchConversation(bot, threadId)
  if (thread instanceof Error) return thread
  const reason = why ? ` ${/^(for|to)\b/i.test(why) ? '' : 'for '}${line(why)}` : ''
  const listed = names.map((name) => `\`${name}\``).join(', ').replace(/, (?=[^,]*$)/, ' and ')
  const link = url && /^https?:\/\//.test(url) ? new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open in Vocorum').setURL(url)) : null
  const sent = await thread.send({
    content: `Needs ${names.length > 1 ? `${names.length} keys` : 'a key'}${reason}: ${listed}${link ? '' : '\n-# Put them in on the card in Vocorum, in this thread.'}`,
    allowedMentions: { parse: [] },
    flags: MessageFlags.SuppressEmbeds,
    ...(link && { components: [link] }),
  }).catch((cause) => new DiscordError({ operation: `say in ${threadId} which keys are asked for`, cause }))
  return sent instanceof Error ? sent : { shown: true }
}

type Ended = { id: string; thread: string; state: 'saved' | 'dismissed'; saved: Array<{ asked: string | null; name: string }>; missing: string[]; user: { id: string | null; name: string } }

function endedOf(given: unknown): Ended | null {
  const row = Object(given) as Record<string, unknown>
  if (!isId(row['id']) || typeof row['thread'] !== 'string' || (row['state'] !== 'saved' && row['state'] !== 'dismissed')) return null
  const user = Object(row['user']) as Record<string, unknown>
  const saved = (Array.isArray(row['saved']) ? row['saved'] : []).flatMap((one) => {
    const { asked, name } = Object(one) as Record<string, unknown>
    return namesOf([name]).map((valid) => ({ asked: namesOf([asked])[0] ?? null, name: valid }))
  })
  return {
    id: row['id'], thread: row['thread'], state: row['state'], saved, missing: namesOf(row['missing']),
    user: { id: typeof user['id'] === 'string' && /^\d{1,20}$/.test(user['id']) ? user['id'] : null, name: typeof user['name'] === 'string' ? line(user['name']).slice(0, 80) : '' },
  }
}

export function endedWords({ state, saved, missing, user }: Pick<Ended, 'state' | 'saved' | 'missing' | 'user'>): string {
  if (state === 'dismissed') return `The request for ${missing.join(', ')} was dismissed by ${user.name || 'the person'}. Do not ask again unless they say so.`
  const names = saved.map(({ asked, name }) => (asked && asked !== name ? `${name} (you asked for ${asked})` : name))
  return `Saved in the vault: ${names.join(', ')}.${missing.length ? ` Not given: ${missing.join(', ')}.` : ''} Use them with \`kimaki secret run\`.`
}

const unknown = new Map<string, number>()
const UNKNOWN_MS = 2 * 60_000

async function wake(bot: Bot, ask: Ended): Promise<boolean> {
  const sessionId = bot.store.getState().roots[ask.thread]
  if (!sessionId) {
    if (!unknown.has(ask.id)) unknown.set(ask.id, Date.now())
    if (Date.now() - unknown.get(ask.id)! < UNKNOWN_MS) return false
    logger.warn(`keys asked for in thread ${ask.thread} are ${ask.state}, and it has no session here`)
    return true
  }
  unknown.delete(ask.id)
  staleSecretNames(ask.thread)
  fanOutToPeers(bot, 'secret.stale', { sessionId })
  const messageId = `secret_ask_${ask.id}`
  const before = await arrived(bot, { sessionId, messageId })
  const result = before !== null ? before : await send(
    bot,
    { threadId: ask.thread, prompt: `${endedWords(ask)}\n. queue`, ...(ask.user.id && { user: [ask.user.id] }) },
    { localOnly: true, messageId, ...(ask.user.name && { username: ask.user.name }) },
  ).catch((error: Error) => error)
  if (result instanceof Error && !(result instanceof OpenCodeError && isSessionNotFoundError(result.cause))) {
    logger.warn(`thread ${ask.thread} not told yet that its keys are ${ask.state}`, result)
    return false
  }
  if (result instanceof Error) logger.warn(`keys asked for in thread ${ask.thread} are ${ask.state}, and its session is gone`)
  const told = await hubRequest(bot.token, `${bot.hubGateway}/hub/secret-asks/${ask.id}/told`, { method: 'POST' }).catch(() => null)
  return told !== null && !transient(told.status)
}

async function takeEnded(bot: Bot): Promise<boolean> {
  if (!hubAsksForSecrets(bot)) return true
  const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/secret-asks/ended`).catch(() => null)
  if (!response || transient(response.status)) return false
  if (!response.ok) return true
  const body = (await response.json().catch(() => null)) as { asks?: unknown } | null
  if (!Array.isArray(body?.asks)) return false
  let all = true
  for (const given of body.asks) {
    const ask = endedOf(given)
    if (ask && !(await wake(bot, ask))) all = false
  }
  return all
}

const look = (bot: Bot) => hubSender(bot).submit('secret-asks', { latest: true, send: () => takeEnded(bot) })

export function hubSaidSecretAsks(bot: Bot, able: boolean) {
  setHubAsksForSecrets(bot, able)
  if (able) look(bot)
}

export function startSecretAsks(bot: Bot) {
  if (!bot.hubGateway) return () => undefined
  const onRaw = (packet: { t?: string }) => {
    if (packet.t === SETTLED) look(bot)
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
