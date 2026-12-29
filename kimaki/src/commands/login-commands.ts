import crypto from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import * as errore from 'errore'
import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
  type ModalSubmitInteraction,
  type ButtonInteraction,
  ButtonStyle,
} from 'discord.js'
import type { IntegrationInfo } from '@opencode/client'

import { oc, type Bot } from '../bot.ts'
import { ConfigError, DbError } from '../errors.ts'
import { button, buttonRow, linkButton, paginate, SELECT_PAGE_SIZE, selectedPage, selectRow } from '../format-parts.ts'
import { tokenProfile, type Profile } from '../login-account.ts'
import { loginFinished } from '../login-finished.ts'
import { everywhereButton, EVERYWHERE, wrongAnswer } from '../sign-ins.ts'
import { watchSignIn, whoAnswers } from '../signed-in.ts'
import { replyError, resolveTarget, type InteractionRoutes } from '../interaction-context.ts'
import { handleTranscriptionKeyModal, TRANSCRIPTION_KEY_MODAL, transcriptionKeyModal } from '../voice.ts'

type LoginWizard = { userId: string; directory: string; provider: IntegrationInfo | null; expires: number; attempt?: string; url?: string; left?: Left; close?: () => Promise<unknown> }

const TTL = 10 * 60_000
// Fills the first page (SELECT_PAGE_SIZE): common logins, then high-usage model providers.
const POPULAR = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'github-copilot',
  'openrouter',
  'vercel',
  'opencode',
  'opencode-go',
  'deepseek',
  'tencent-tokenhub',
  'zai',
  'zai-coding-plan',
  'minimax',
  'moonshotai',
  'kimi-code-plan-global',
  'nvidia',
  'mistral',
  'groq',
  'alibaba',
  'amazon-bedrock',
  'google-vertex',
  'azure',
]

function textModal({ customId, title, inputId, label }: { customId: string; title: string; inputId: string; label: string }) {
  const input = new TextInputBuilder().setCustomId(inputId).setLabel(label).setStyle(TextInputStyle.Short).setRequired(true)
  return new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input))
}

const PLANS: Record<string, string> = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok' }
const known = ({ id, name }: { id: string; name: string }) => (PLANS[id] ? `${PLANS[id]} (${name})` : name)

const plan = ({ id, name }: { id: string; name: string }) => PLANS[id] ?? name
const FIRST_PLANS = ['anthropic', 'openai']

type Kind = 'page' | 'address' | 'code'
const KINDS: Record<string, Kind> = {
  'claude-pro-max': 'page',
  'claude-pro-max-headless': 'address',
  'chatgpt-token-sharing': 'page',
  'chatgpt-browser': 'page',
  'chatgpt-headless': 'code',
}
type Left = { methodID: string; paste: boolean }

async function providers(bot: Bot, directory: string) {
  const result = await oc(bot, 'integration.list', (client) => client.integration.list({ location: { directory } }))
  if (result instanceof Error) return result
  const rank = (key: string) => (POPULAR.includes(key) ? POPULAR.indexOf(key) : 100)
  return [...result.data]
    .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
    .map((provider) => ({ label: known(provider).slice(0, 100), value: provider.id }))
}

export function methods(provider: Pick<IntegrationInfo, 'id' | 'name' | 'methods' | 'connections'>, left?: Left) {
  const ways = planWays(provider), name = plan(provider)
  const own = (left ? otherWays(ways, left) : ways).filter((way) => left || !KINDS[way.id]).map((way) => ({ label: wayLabel(way, { name, left }), value: `oauth:${way.id}` }))
  const press = !left && ways.some((way) => KINDS[way.id]) ? [{ label: `With my ${name} plan`, value: 'plan' }] : []
  const credentials = provider.connections.flatMap((connection) =>
    connection.type === 'credential' ? [{ label: `Use ${connection.label}`.slice(0, 100), value: `credential:${connection.id}` }] : [],
  )
  const keys = provider.methods.flatMap((method) => (method.type === 'key' ? [{ label: 'With an API key', value: 'key' }] : []))
  return [...press, ...own, ...credentials, ...keys]
}

const onlyKey = (ways: Array<{ value: string }>) => ways.length === 1 && ways[0]!.value === 'key'

function otherWays(ways: Way[], left: Left) {
  const seen = new Set<Kind | undefined>([KINDS[left.methodID], ...(left.paste ? ['address' as const] : [])])
  return ways.filter((way) => {
    const kind = KINDS[way.id]
    if (way.id === left.methodID || (kind && seen.has(kind))) return false
    seen.add(kind)
    return true
  })
}

function wayLabel(way: Way, { name, left }: { name: string; left?: Left | undefined }) {
  const kind = KINDS[way.id]
  if (kind === 'code') return `With a code to type on ${name}'s page`
  if (kind === 'address') return 'With the address of the page it ends on'
  if (kind === 'page') return left && KINDS[left.methodID] === 'code' ? 'Without a code' : 'In a browser on the computer your agent runs on'
  return way.label
}

type Way = Extract<IntegrationInfo['methods'][number], { type: 'oauth' }>
function planWays(provider: Pick<IntegrationInfo, 'methods'>): Way[] {
  const oauth = provider.methods.filter((method): method is Way => method.type === 'oauth')
  const last = (method: Way) => (/legacy/i.test(method.label) ? 2 : method.id.endsWith('-headless') ? 1 : 0)
  return [...oauth].sort((a, b) => last(a) - last(b))
}

class LoginFinishedError extends ConfigError {
  constructor() {
    super({ reason: 'This login needs a new sign-in (/login). The one in use stays.' })
  }
}

async function connectKey(bot: Bot, { provider, key, directory }: { provider: string; key: string; directory: string }) {
  const result = await oc(bot, 'integration.connect.key', (client) =>
    client.integration.connect.key({ integrationID: provider, key, location: { directory } }),
  )
  if (result instanceof Error) return result
  return { message: `Connected ${provider}` }
}

const COMPLETE_POLL_MS = 500
const COMPLETE_POLLS = 40

// Completes an attempt and waits for its result: a pasted redirect settles in the background.
async function finishOAuth(bot: Bot, { request, code }: { request: { integrationID: string; attemptID: string; location: { directory: string } }; code: string }) {
  const done = await oc(bot, 'integration.oauth.complete', (client) => client.integration.oauth.complete({ ...request, code }))
  if (done instanceof Error) return done
  for (let poll = 0; poll < COMPLETE_POLLS; poll++) {
    const result = await oc(bot, 'integration.oauth.status', (client) => client.integration.oauth.status(request))
    if (result instanceof Error) return result
    if (result.data.status !== 'pending') return result.data
    await sleep(COMPLETE_POLL_MS)
  }
  return new ConfigError({ reason: 'Not signed in yet. Check again in a moment.' })
}

async function overWith(bot: Bot, input: Parameters<typeof statusText>[1]) {
  const [content, components] = await Promise.all([statusText(bot, input), input.status.status === 'complete' ? everywhereButton(bot, input.provider.id) : []])
  return { content, components }
}

async function statusText(bot: Bot, { provider, channelId, directory, status }: { provider: IntegrationInfo; channelId: string; directory: string; status: { status: string; message?: string } }) {
  if (status.status === 'complete') return `Signed in to ${known(provider)}. ${await whoAnswers(bot, { channelId, directory, provider })}`
  if (status.status === 'failed') return [`${plan(provider)} did not accept the sign-in. Begin again with /login.`, ...(status.message ? [`-# ${status.message.replace(/\s+/g, ' ').slice(0, 300)}`] : [])].join('\n')
  return 'This sign-in has run out. Begin again with /login.'
}

export async function credential(bot: Bot, input: { id: string; operation: 'activate' | 'remove' | 'label'; label?: string }) {
  if (input.operation === 'activate' && (await loginFinished(bot, input.id, { now: true })).finished) return new LoginFinishedError()
  const result = await oc(bot, `credential.${input.operation}`, (client) =>
    input.operation === 'label'
      ? client.credential.update({ credentialID: input.id, label: input.label ?? '' })
      : client.credential[input.operation]({ credentialID: input.id }),
  )
  if (result instanceof Error) return result
  return { message: `Credential ${input.operation} complete` }
}

// `kimaki login`: one step of the same flow as /login, driven by flags.
export async function loginCli(
  bot: Bot,
  input: { provider: string; method?: string; attempt?: string; code?: string; key?: string; operation?: string },
) {
  const project = await bot.db.query.channel_directories
    .findFirst()
    .catch((cause) => new DbError({ operation: 'find login directory', cause }))
  if (project instanceof Error) return project
  const directory = project?.directory
  if (!directory) return new ConfigError({ reason: 'Pass a login directory or add a project first' })
  const location = { directory }
  const { provider: integrationID, attempt } = input
  if (input.key) return connectKey(bot, { provider: integrationID, key: input.key, directory })
  if (attempt) {
    const attemptID = attempt
    if (input.operation === 'cancel') {
      const result = await oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel({ integrationID, attemptID, location }))
      if (result instanceof Error) return result
      return { cancelled: true }
    }
    const code = input.code
    if (code) {
      const result = await finishOAuth(bot, { request: { integrationID, attemptID, location }, code })
      if (result instanceof Error) return result
      return result.status === 'complete' ? { connected: true } : result
    }
    const result = await oc(bot, 'integration.oauth.status', (client) => client.integration.oauth.status({ integrationID, attemptID, location }))
    if (result instanceof Error) return result
    return result.data
  }
  const methodID = input.method
  if (methodID) {
    const result = await oc(bot, 'integration.oauth.connect', (client) => client.integration.oauth.connect({ integrationID, methodID, location }))
    if (result instanceof Error) return result
    return result.data
  }
  const info = await oc(bot, 'integration.get', (client) => client.integration.get({ integrationID, location }))
  if (info instanceof Error) return info
  return {
    provider: info.data.name,
    methods: info.data.methods,
    connections: info.data.connections,
    instructions: 'Use --key, or --method <oauth method ID>. Complete with --attempt <id> --code <code>; when the attempt has paste: true, --code also takes the redirect URL the browser ended on. Check or cancel with --attempt <id> [--cancel].',
  }
}

// --- /accounts: every saved OAuth login, its email, and whether it can serve requests.
//
//   credential.list ─┬▶ email: metadata.email, JWT claims, else the provider profile API
//   fallback RPC ────┘   state: active, blocked by @kimaki/plugin-fallback, token expired
//
// credential.list returns token values: they are read here and never shown.

const PROFILE_TIMEOUT_MS = 5_000
const MESSAGE_LIMIT = 1_900

type OAuthEntry = { id: string; integrationID: string; label: string; active: boolean; access: string; expires: number; metadata: Record<string, unknown> }
type FallbackBlock = { credentialID: string; modelID: string; until: number; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown) {
  return typeof value === 'string' && value ? value : undefined
}

// Claude tokens are opaque: the email comes from the profile API Claude Code uses.
async function claudeProfile(access: string): Promise<Profile> {
  const response = await fetch('https://api.anthropic.com/api/oauth/profile', {
    headers: { authorization: `Bearer ${access}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
  }).catch(() => undefined)
  const body: unknown = response?.ok ? await response.json().catch(() => undefined) : undefined
  const account = isRecord(body) && isRecord(body.account) ? body.account : {}
  const organization = isRecord(body) && isRecord(body.organization) ? body.organization : {}
  return { email: text(account.email), plan: text(organization.organization_type) }
}

async function profileOf({ entry, now }: { entry: OAuthEntry; now: number }) {
  const profile = tokenProfile(entry)
  if (profile.email || entry.integrationID !== 'anthropic' || entry.expires <= now) return profile
  return { ...profile, ...(await claudeProfile(entry.access)) }
}

function fallbackBlocks(output: unknown): FallbackBlock[] {
  const blocks = isRecord(output) && Array.isArray(output.blocks) ? output.blocks : []
  return blocks.flatMap((block) => {
    if (!isRecord(block) || typeof block.credentialID !== 'string' || typeof block.until !== 'number') return []
    return [{ credentialID: block.credentialID, modelID: String(block.modelID ?? '*'), until: block.until, reason: String(block.reason ?? '') }]
  })
}

const BLOCK_REASON: Record<string, string> = { quota: 'usage limit', 'rate-limit': 'rate limit', auth: 'login failed' }

function renderAccounts({
  entries,
  profiles,
  blocks,
  names,
  now,
}: {
  entries: OAuthEntry[]
  profiles: Map<string, Profile>
  blocks: FallbackBlock[] | null
  names: Map<string, string>
  now: number
}) {
  if (entries.length === 0) return 'No OAuth logins are saved in OpenCode. Use /login to add one.'
  const integrations = [...new Set(entries.map((entry) => entry.integrationID))]
  const lines = integrations.flatMap((integrationID) => {
    const group = entries.filter((entry) => entry.integrationID === integrationID).sort((a, b) => Number(b.active) - Number(a.active))
    return [`**${names.get(integrationID) ?? integrationID}**`, ...group.map((entry) => {
      const profile = profiles.get(entry.id) ?? {}
      const twin = !profile.email && profile.user
        ? group.find((other) => other.id !== entry.id && profiles.get(other.id)?.user === profile.user)
        : undefined
      const who = profile.email ?? (twin ? `email unknown, same user as ${twin.label}` : 'email unknown')
      const states = [
        ...(entry.active ? ['**active**'] : []),
        ...(blocks ?? [])
          .filter((block) => block.credentialID === entry.id && block.until > now)
          .map((block) => `${BLOCK_REASON[block.reason] ?? block.reason}${block.modelID === '*' ? '' : ` on ${block.modelID}`} until <t:${Math.floor(block.until / 1000)}:f>`),
        ...(entry.expires > 0 && entry.expires <= now ? [`token expired <t:${Math.floor(entry.expires / 1000)}:R>`] : []),
      ]
      return `- ${entry.label} ⋅ ${who}${profile.plan ? ` ⋅ ${profile.plan}` : ''}${states.length ? ` ⋅ ${states.join(', ')}` : ''}`
    })]
  })
  const notes = [
    '-# Expired tokens refresh on next use unless the login was revoked.',
    ...(blocks === null ? ['-# Fallback blocks unknown: the fallback plugin is not loaded.'] : []),
  ]
  const message = [...lines, ...notes].join('\n')
  return message.length <= MESSAGE_LIMIT ? message : `${message.slice(0, message.lastIndexOf('\n', MESSAGE_LIMIT))}\n…`
}

async function accounts(bot: Bot, directory: string) {
  const location = { directory }
  const [credentials, integrations, rpc] = await Promise.all([
    oc(bot, 'credential.list', (client) => client.credential.list()),
    oc(bot, 'integration.list', (client) => client.integration.list({ location })),
    oc(bot, 'rpc.fallback.blocks', (client) => client.rpc.call({ rpcID: 'fallback', method: 'blocks', input: {}, location })),
  ])
  if (credentials instanceof Error) return credentials
  const entries = credentials.flatMap((entry): OAuthEntry[] => {
    if (entry.value.type !== 'oauth') return []
    const { access, expires, metadata } = entry.value
    return [{ id: entry.id, integrationID: entry.integrationID, label: entry.label, active: entry.active, access, expires, metadata: metadata ?? {} }]
  })
  const now = Date.now()
  const profiles = new Map(await Promise.all(entries.map(async (entry) => [entry.id, await profileOf({ entry, now })] as const)))
  const names = new Map(integrations instanceof Error ? [] : integrations.data.map((integration) => [integration.id, integration.name]))
  return renderAccounts({ entries, profiles, blocks: rpc instanceof Error ? null : fallbackBlocks(rpc.output), names, now })
}

// --- /login

// The login wizard: provider select ─▶ method select ─▶ key modal or OAuth buttons. One per bot.
export function createLoginRoutes(): InteractionRoutes {
  const wizards = new Map<string, LoginWizard>()
  const told = new Set<string>()

  function remember(wizard: LoginWizard) {
    for (const [id, existing] of wizards) if (existing.expires < Date.now()) wizards.delete(id)
    const id = crypto.randomBytes(8).toString('hex')
    wizards.set(id, wizard)
    return id
  }

  function lookup({ id, userId }: { id: string; userId: string }) {
    const wizard = wizards.get(id)
    if (!wizard || wizard.expires < Date.now() || wizard.userId !== userId) {
      return new ConfigError({ reason: 'Login menu expired or belongs to another user. Run /login again.' })
    }
    return wizard
  }

  // The wizard of a select, or null after an error reply. A previous/next entry shows that page.
  async function selected({ interaction, options }: { interaction: StringSelectMenuInteraction; options: (wizard: LoginWizard) => Promise<Error | Array<{ label: string; value: string }>> }) {
    const id = interaction.customId.split(':')[1] ?? ''
    const wizard = lookup({ id, userId: interaction.user.id })
    if (wizard instanceof Error) {
      await replyError(interaction, wizard)
      return null
    }
    const value = interaction.values[0] ?? ''
    const page = selectedPage(value)
    if (page === null) return { id, wizard, value }
    await interaction.deferUpdate()
    const all = await options(wizard)
    if (all instanceof Error) {
      await replyError(interaction, all)
      return null
    }
    if (page < 0 || page * SELECT_PAGE_SIZE >= all.length) {
      await replyError(interaction, new ConfigError({ reason: 'Login page no longer exists. Run /login again.' }))
      return null
    }
    const row = selectRow({ customId: interaction.customId, placeholder: `Page ${page + 1}`, options: paginate(all, page) })
    await interaction.editReply({ components: [...(interaction.customId.startsWith('login_provider:') ? planRow(id, all) : []), row] })
    return null
  }

  const planRow = (id: string, all: Array<{ value: string }>) => {
    const plans = FIRST_PLANS.filter((one) => all.some((option) => option.value === one))
    return plans.length ? [buttonRow(plans.map((one) => button({ customId: `login_plan:${id}:${one}`, label: PLANS[one]! })))] : []
  }

  async function loginCommand(bot: Bot, interaction: ChatInputCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const target = await resolveTarget(bot, interaction.channelId)
    if (target instanceof Error) return replyError(interaction, target)
    const options = await providers(bot, target.directory)
    if (options instanceof Error) return replyError(interaction, options)
    const id = remember({ userId: interaction.user.id, directory: target.directory, provider: null, expires: Date.now() + TTL })
    await interaction.editReply({
      content: 'Which AI plan do you have? Your login stays on the computer your agent runs on.',
      components: [...planRow(id, options), selectRow({ customId: `login_provider:${id}`, placeholder: 'Another AI, or a key', options: paginate(options, 0) })],
    })
  }

  async function providerSelect(bot: Bot, interaction: StringSelectMenuInteraction) {
    const picked = await selected({ interaction, options: (wizard) => providers(bot, wizard.directory) })
    if (!picked) return
    const { id, wizard, value } = picked
    await interaction.deferUpdate()
    const provider = await oc(bot, 'integration.get', (client) =>
      client.integration.get({ integrationID: value, location: { directory: wizard.directory } }),
    )
    if (provider instanceof Error) return replyError(interaction, provider)
    const { left: _left, ...fresh } = wizard
    return showWays(interaction, { id, wizard: fresh, provider: provider.data })
  }

  async function showWays(interaction: StringSelectMenuInteraction | ButtonInteraction, { id, wizard, provider }: { id: string; wizard: LoginWizard; provider: IntegrationInfo }) {
    const { attempt: _attempt, url: _url, close: _close, ...rest } = wizard
    wizards.set(id, { ...rest, provider })
    const options = methods(provider, wizard.left)
    if (!options.length) return replyError(interaction, new ConfigError({ reason: `${known(provider)} has no sign-in here: it takes its key from a variable on that computer.` }))
    await interaction.editReply({
      content: `How do you want to sign in to ${known(provider)}?`,
      components: [selectRow({ customId: `login_method:${id}`, placeholder: 'Choose a way', options: paginate(options, 0) })],
    })
  }

  async function providerWithPlan(bot: Bot, { integrationID, directory }: { integrationID: string; directory: string }) {
    for (let poll = 0; ; poll++) {
      const found = await oc(bot, 'integration.get', (client) => client.integration.get({ integrationID, location: { directory } }))
      const there = !(found instanceof Error) && planWays(found.data).length > 0
      if (there || poll >= COMPLETE_POLLS) return found instanceof Error ? found : found.data
      await sleep(COMPLETE_POLL_MS)
    }
  }

  async function planClick(bot: Bot, interaction: ButtonInteraction) {
    const [, id = '', integrationID = ''] = interaction.customId.split(':')
    const wizard = lookup({ id, userId: interaction.user.id })
    if (wizard instanceof Error) return replyError(interaction, wizard)
    await interaction.deferUpdate()
    const provider = await providerWithPlan(bot, { integrationID, directory: wizard.directory })
    if (provider instanceof Error) return replyError(interaction, provider)
    return startPlan(bot, interaction, { id, wizard, provider })
  }

  async function waysClick(bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (!found) return
    await interaction.deferUpdate()
    told.add(found.request.attemptID)
    await oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel(found.request))
    const wizard = wizards.get(found.id)
    if (wizard) return showWays(interaction, { id: found.id, wizard, provider: found.provider })
  }

  async function methodSelect(bot: Bot, interaction: StringSelectMenuInteraction) {
    const picked = await selected({ interaction, options: async (wizard) => (wizard.provider ? methods(wizard.provider, wizard.left) : []) })
    if (!picked) return
    const { id, wizard, value } = picked
    const provider = wizard.provider
    if (!provider) return
    if (value.startsWith('credential:')) {
      await interaction.deferUpdate()
      const credentialId = value.slice('credential:'.length)
      if (!provider.connections.some((connection) => connection.type === 'credential' && connection.id === credentialId)) {
        return replyError(interaction, new ConfigError({ reason: 'Unknown credential' }))
      }
      const result = await credential(bot, { id: credentialId, operation: 'activate' })
      if (result instanceof LoginFinishedError && planWays(provider).length) return startPlan(bot, interaction, { id, wizard, provider })
      if (result instanceof Error) return replyError(interaction, result)
      wizards.delete(id)
      return interaction.editReply({ content: `${known(provider)} now uses this login.`, components: [] })
    }
    if (value === 'plan') {
      await interaction.deferUpdate()
      return startPlan(bot, interaction, { id, wizard, provider })
    }
    if (value.startsWith('oauth:')) {
      await interaction.deferUpdate()
      return startOAuth(bot, interaction, { id, wizard, provider, methodID: value.slice(6) })
    }
    if (value === 'key') {
      await interaction.showModal(keyWindow(id, provider))
    }
  }

  const keyWindow = (id: string, provider: IntegrationInfo) => textModal({ customId: `login_key:${id}`, title: `Sign in to ${known(provider)}`.slice(0, 45), inputId: 'key', label: 'API key' })

  async function ownKeyClick(_bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (found) return interaction.showModal(keyWindow(found.id, found.provider))
  }

  const connect = (bot: Bot, { wizard, provider, methodID }: { wizard: LoginWizard; provider: IntegrationInfo; methodID: string }) =>
    oc(bot, 'integration.oauth.connect', (client) => client.integration.oauth.connect({ integrationID: provider.id, methodID: methodID as Way['id'], location: { directory: wizard.directory } }))
  type Page = Exclude<Awaited<ReturnType<typeof connect>>, Error>['data']
  const pastes = (page: Page) => page.mode !== 'code' && 'paste' in page && page.paste === true

  async function startPlan(bot: Bot, interaction: StringSelectMenuInteraction | ButtonInteraction, at: { id: string; wizard: LoginWizard; provider: IntegrationInfo }) {
    let held: { page: Page; methodID: string } | null = null, failed: Error | null = null
    const drop = (attemptID: string) => oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel({ integrationID: at.provider.id, attemptID, location: { directory: at.wizard.directory } }))
    for (const way of planWays(at.provider)) {
      if (held && /legacy/i.test(way.label)) break
      const made = await connect(bot, { ...at, methodID: way.id })
      if (made instanceof Error) { failed ??= made; continue }
      if (held) await drop(held.page.attemptID)
      held = { page: made.data, methodID: way.id }
      if (made.data.mode === 'code' || pastes(made.data)) break
    }
    if (held) return showPage(bot, interaction, { ...at, ...held })
    if (failed) return replyError(interaction, failed)
    return showWays(interaction, at)
  }

  async function startOAuth(bot: Bot, interaction: StringSelectMenuInteraction | ButtonInteraction, { id, wizard, provider, methodID }: { id: string; wizard: LoginWizard; provider: IntegrationInfo; methodID: string }) {
    const method = provider.methods.find((candidate) => candidate.type === 'oauth' && candidate.id === methodID)
    if (!method || method.type !== 'oauth') return replyError(interaction, new ConfigError({ reason: 'Unknown login method' }))
    const result = await connect(bot, { wizard, provider, methodID: method.id })
    if (result instanceof Error) return replyError(interaction, result)
    return showPage(bot, interaction, { id, wizard, provider, page: result.data, methodID: method.id })
  }

  async function showPage(bot: Bot, interaction: StringSelectMenuInteraction | ButtonInteraction, { id, wizard, provider, page, methodID }: { id: string; wizard: LoginWizard; provider: IntegrationInfo; page: Page; methodID: string }) {
    const code = page.mode === 'code', paste = pastes(page), left = { methodID, paste }, rest = methods(provider, left)
    wizards.set(id, { ...wizard, provider, attempt: page.attemptID, url: page.url, left, close: () => interaction.editReply({ content: 'Signed in with an API key instead.', components: [] }) })
    const open = linkButton({ url: page.url, label: `Open ${plan(provider)}`, ...(bot.hubGateway && { most: Infinity }) })
    const says = paste
      ? ['Sign in on the page that opens. This message says when it is done.', '-# The last page does not load? Copy its address and press Paste address.']
      : [page.instructions]
    void watchSignIn(bot, {
      request: { integrationID: provider.id, attemptID: page.attemptID, location: { directory: wizard.directory } },
      open: () => !told.has(page.attemptID),
      say: async (status) => interaction.editReply(await overWith(bot, { provider, channelId: interaction.channelId, directory: wizard.directory, status })),
    })
    return interaction.editReply({
      content: [`**Sign in to ${plan(provider)}**`, ...(open ? [] : [`[Open ${plan(provider)}](<${page.url}>)`]), ...says].join('\n'),
      components: [
        buttonRow([
          ...(open ? [open] : []),
          ...(code ? [button({ customId: `login_code:${id}`, label: 'Enter code', style: ButtonStyle.Success })] : []),
          ...(paste ? [button({ customId: `login_paste:${id}`, label: 'Paste address' })] : []),
          ...(!code && !paste ? [button({ customId: `login_check:${id}`, label: 'Check login', style: ButtonStyle.Success })] : []),
          ...(onlyKey(rest) ? [button({ customId: `login_own_key:${id}`, label: 'Use an API key' })] : rest.length ? [button({ customId: `login_ways:${id}`, label: 'Another way' })] : []),
          button({ customId: `login_cancel:${id}`, label: 'Cancel' }),
        ]),
      ],
    })
  }

  async function startClick(bot: Bot, interaction: ButtonInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const target = await resolveTarget(bot, interaction.channelId)
    if (target instanceof Error) return replyError(interaction, target)
    const provider = await providerWithPlan(bot, { integrationID: interaction.customId.split(':')[1] ?? '', directory: target.directory })
    if (provider instanceof Error) return replyError(interaction, provider)
    if (!planWays(provider).length) return replyError(interaction, new ConfigError({ reason: 'No sign-in for this provider. Use /login.' }))
    const wizard = { userId: interaction.user.id, directory: target.directory, provider, expires: Date.now() + TTL }
    return startPlan(bot, interaction, { id: remember(wizard), wizard, provider })
  }

  // The wizard of a modal, or null after an error reply.
  async function modalWizard(interaction: ModalSubmitInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const id = interaction.customId.split(':')[1] ?? ''
    const wizard = lookup({ id, userId: interaction.user.id })
    if (wizard instanceof Error) {
      await replyError(interaction, wizard)
      return null
    }
    const provider = wizard.provider
    if (!provider) {
      await replyError(interaction, new ConfigError({ reason: 'Run /login first and choose your AI' }))
      return null
    }
    return { id, wizard, provider }
  }

  async function keyModal(bot: Bot, interaction: ModalSubmitInteraction) {
    const found = await modalWizard(interaction)
    if (!found) return
    const { id, wizard, provider } = found
    const result = await connectKey(bot, { provider: provider.id, key: interaction.fields.getTextInputValue('key'), directory: wizard.directory })
    if (result instanceof Error) return replyError(interaction, result)
    wizards.delete(id)
    if (wizard.attempt) {
      told.add(wizard.attempt)
      await oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel({ integrationID: provider.id, attemptID: wizard.attempt!, location: { directory: wizard.directory } }))
      await wizard.close?.().catch(() => undefined)
    }
    await interaction.editReply({ content: `Connected ${known(provider)}. ${await whoAnswers(bot, { channelId: interaction.channelId ?? '', directory: wizard.directory, provider })}` })
  }

  async function codeModal(bot: Bot, interaction: ModalSubmitInteraction) {
    const found = await modalWizard(interaction)
    if (!found) return
    const { id, wizard, provider } = found
    const attemptID = wizard.attempt
    if (!attemptID) return replyError(interaction, new ConfigError({ reason: 'No pending login attempt' }))
    const code = interaction.fields.getTextInputValue('code')
    const wrong = wrongAnswer({ url: wizard.url ?? '', answer: code })
    if (wrong) return replyError(interaction, new ConfigError({ reason: wrong }))
    const request = { integrationID: provider.id, attemptID, location: { directory: wizard.directory } }
    const result = await finishOAuth(bot, { request, code })
    if (result instanceof Error) return replyError(interaction, result)
    wizards.delete(id)
    return interaction.editReply(await overWith(bot, { provider, channelId: interaction.channelId ?? '', directory: wizard.directory, status: result }))
  }

  // The OAuth attempt of a button, or null after an error reply.
  async function attemptOf(interaction: ButtonInteraction) {
    const id = interaction.customId.split(':')[1] ?? ''
    const wizard = lookup({ id, userId: interaction.user.id })
    if (wizard instanceof Error) {
      await replyError(interaction, wizard)
      return null
    }
    const { provider, attempt: attemptID } = wizard
    if (!provider || !attemptID) {
      await replyError(interaction, new ConfigError({ reason: 'No pending login attempt' }))
      return null
    }
    return { id, provider, request: { integrationID: provider.id, attemptID, location: { directory: wizard.directory } } }
  }

  async function codeClick(_bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (!found) return
    return interaction.showModal(textModal({ customId: `login_code:${found.id}`, title: 'Enter code', inputId: 'code', label: 'The code, or the address of the last page' }))
  }

  // The pasted redirect URL goes through the same modal: OpenCode completes it like a code.
  async function pasteClick(_bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (!found) return
    return interaction.showModal(textModal({ customId: `login_code:${found.id}`, title: 'Paste address', inputId: 'code', label: 'Address of the page that did not load' }))
  }

  async function cancelClick(bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (!found) return
    await interaction.deferUpdate()
    const result = await oc(bot, 'integration.oauth.cancel', (client) => client.integration.oauth.cancel(found.request))
    if (result instanceof Error) return replyError(interaction, result)
    wizards.delete(found.id)
    told.add(found.request.attemptID)
    return interaction.editReply({ content: 'Login cancelled', components: [] })
  }

  async function checkClick(bot: Bot, interaction: ButtonInteraction) {
    const found = await attemptOf(interaction)
    if (!found) return
    await interaction.deferUpdate()
    const result = await oc(bot, 'integration.oauth.status', (client) => client.integration.oauth.status(found.request))
    if (result instanceof Error) return replyError(interaction, result)
    const status = result.data
    if (status.status === 'pending') {
      return interaction.followUp({ content: 'Not signed in yet. Finish on that page, then check again.', flags: MessageFlags.Ephemeral })
    }
    wizards.delete(found.id)
    told.add(found.request.attemptID)
    return interaction.editReply(await overWith(bot, { provider: found.provider, channelId: interaction.channelId, directory: found.request.location.directory, status }))
  }

  return {
    admin: true,
    commands: {
      login: { definition: new SlashCommandBuilder().setName('login').setDescription('Sign in to your AI plan, or add a key'), run: loginCommand },
      accounts: {
        definition: new SlashCommandBuilder().setName('accounts').setDescription('Show saved OAuth logins: email, active account, fallback blocks, expired tokens'),
        run: async (bot, interaction) => {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral })
          const target = await resolveTarget(bot, interaction.channelId)
          if (target instanceof Error) return replyError(interaction, target)
          const content = await accounts(bot, target.directory)
          if (content instanceof Error) return replyError(interaction, content)
          await interaction.editReply({ content })
        },
      },
      'transcription-key': {
        definition: new SlashCommandBuilder().setName('transcription-key').setDescription('Set the OpenAI or Gemini API key for voice transcription and speech'),
        run: (_bot, interaction) => interaction.showModal(transcriptionKeyModal()),
      },
    },
    selects: { 'login_provider:': providerSelect, 'login_method:': methodSelect },
    buttons: { 'login_start:': startClick, 'login_plan:': planClick, 'login_ways:': waysClick, 'login_own_key:': ownKeyClick, 'login_code:': codeClick, 'login_paste:': pasteClick, 'login_check:': checkClick, 'login_cancel:': cancelClick, [EVERYWHERE]: async (_bot, interaction) => void (await interaction.deferUpdate()) },
    modals: {
      'login_key:': keyModal,
      'login_code:': codeModal,
      [TRANSCRIPTION_KEY_MODAL]: (bot, interaction) => handleTranscriptionKeyModal({ interaction, db: bot.db }),
    },
  }
}
