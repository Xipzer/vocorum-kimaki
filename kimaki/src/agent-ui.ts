// Agent UI: `kimaki buttons` and `kimaki upload-request` prompts in a session
// thread, their buttons and the file upload modal.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ChannelType, FileUploadBuilder, LabelBuilder, ModalBuilder, MessageFlags, PermissionFlagsBits, type Attachment, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js'
import { sessionDirectory, type Bot } from './bot.ts'
import { ConfigError, DiscordError, OpenCodeUnavailableError } from './errors.ts'
import { noAnswer } from './opencode-server.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { arrived, send } from './prompt.ts'
import { sameQuestion, shellCallShown, type AgentButton, type AgentPrompt, type ThreadView } from './thread-reducer.ts'
import { action, actionsWith, saveAction, closeJournal } from './delivery-store.ts'
import { pressedLate, tooLate } from './late-press.ts'
import { createLogger } from './logger.ts'
import { choiceKind } from './choice-kinds.ts'
import { takeChoice, undoChoice, type Claim } from './mirror-choice.ts'
import { askPeers, fanOutToPeers } from './mirror.ts'
import { ASK_KEY, HELD, createQueueLines } from './queue-lines.ts'

export function parseButton(value: string): ConfigError | AgentButton {
  const match = value.match(/:(white|blue|green|red)$/)
  const color = match?.[1] ?? 'white'
  const label = match ? value.slice(0, -match[0].length) : value
  if (!label.trim() || label.length > 80) return new ConfigError({ reason: 'Button labels must have 1 to 80 characters' })
  if (color !== 'white' && color !== 'blue' && color !== 'green' && color !== 'red') return new ConfigError({ reason: 'Unknown button color' })
  return { label, color }
}

type UploadResult = { paths: string[] } | { cancelled: true }

const logger = createLogger('ASKED')
const WAITS_MS = 6 * 60_000, OPENED_MS = 30 * 60_000
export const filesSent = (count: number) => `${count} ${count === 1 ? 'file' : 'files'} sent`
export const WAITS_NO_MORE = 'the agent no longer waits for files'
const UPLOAD = 'upload:'

// A `kimaki upload-request` call waiting for the user's files.
type UploadWait = {
  mirrored: boolean
  resolve: (value: UploadResult) => void
  waits: (ms: number | null) => void
  controller: AbortController
}

type AgentUiInput = {
  sessionId: string
  content: { buttons: AgentButton[] } | { prompt: string; maxFiles: number }
  fromShell?: boolean
  toolCall?: string
  id?: string
  mirrored?: boolean
  signal: AbortSignal
}

export type AgentUi = {
  // Lock routes `buttons` and `upload-request` (lock-routes.ts). Buttons answer
  // at once; an upload request waits until the user uploads or it is dismissed.
  request: (input: AgentUiInput) => Promise<ConfigError | { shown: true } | UploadResult>
  // The upload modal: saves the files under <session cwd>/uploads/<id>/ and answers the waiting call.
  submitUpload: (bot: Bot, interaction: ModalSubmitInteraction) => Promise<unknown>
  finishUpload: (id: string, paths: string[]) => boolean
  opened: (id: string) => void
  // Cancels the calls still waiting.
  stop: () => void
  resumeHeld: (find?: (threadId: string) => Promise<void>) => Promise<void>
}

const HELD_FOR_MS = 24 * 60 * 60_000

function cancelUpload(pending: UploadWait) {
  pending.waits(null)
  pending.controller.abort()
  pending.resolve({ cancelled: true })
}

function promptShown(threads: Readonly<Record<string, ThreadView>>, id: string): boolean {
  return Object.values(threads).some((view) => view.agentUi.some((prompt) => prompt.id === id))
}

function shownPrompt(bot: Pick<Bot, 'store'>, { id, threadId }: { id: string; threadId: string }) {
  return bot.store.getState().threads[threadId]?.agentUi.find((prompt) => prompt.id === id)
}

// `kimaki buttons --from-shell` must post after its shell's tool line.
async function waitForShellCall(
  bot: Pick<Bot, 'store'>,
  { toolCall, signal }: { toolCall: string; signal: AbortSignal },
): Promise<ConfigError | void> {
  const seen = () => Object.values(bot.store.getState().threads).some((view) => shellCallShown(view, toolCall))
  if (seen()) return
  return new Promise((resolve) => {
    const finish = (value?: ConfigError) => {
      clearTimeout(timer)
      off()
      signal.removeEventListener('abort', abort)
      resolve(value)
    }
    const off = bot.store.subscribe(() => {
      if (seen()) finish()
    })
    const abort = () => finish(new ConfigError({ reason: 'Agent UI request cancelled' }))
    const timer = setTimeout(() => {
      finish(new ConfigError({ reason: 'No running shell call observed. Run this command from the session shell.' }))
    }, 10_000)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else if (seen()) finish()
  })
}

// One per bot (bot.features.agentUi). The upload waits stay in this closure.
export function createAgentUi(bot: Pick<Bot, 'store' | 'eventLoop' | 'opencode' | 'dataDir' | 'peerDataDirs'>): AgentUi {
  // Agent UI upload id -> the `kimaki upload-request` call waiting for files.
  const uploads = new Map<string, UploadWait>()

  const held = new Map<string, { threadId: string; seen: boolean }>()
  const unsubscribe = bot.store.subscribe((state, previous) => {
    for (const [id, entry] of held) {
      const view = state.threads[entry.threadId]
      const holding = view?.heldUi?.includes(id) ?? false
      if (holding || (!entry.seen && !view?.agentUi.some((prompt) => prompt.id === id))) {
        if (holding) entry.seen = true
        continue
      }
      held.delete(id)
      if (!view?.agentUi.some((prompt) => prompt.id === id)) saveAction(bot, `${HELD}${entry.threadId}:${id}`)
    }
    if (state.threads !== previous.threads) for (const [threadId, view] of Object.entries(previous.threads)) {
      const now = state.threads[threadId]
      if (!now || now.agentUi === view.agentUi) continue
      for (const { id } of view.agentUi) if (!now.agentUi.some((prompt) => prompt.id === id) && action(bot, `${HELD}${threadId}:${id}`)) saveAction(bot, `${HELD}${threadId}:${id}`)
    }
    for (const [id, pending] of uploads) {
      if (!promptShown(previous.threads, id) || promptShown(state.threads, id)) continue
      cancelUpload(pending)
      uploads.delete(id)
    }
  })

  async function request({ sessionId, content, fromShell, toolCall, id, mirrored = false, signal }: AgentUiInput) {
    const threadId = bot.store.getState().sessionThreads[sessionId]
    if (!threadId) return new ConfigError({ reason: 'This session has no local Discord thread' })
    const prompt: AgentPrompt = { id: id ?? crypto.randomBytes(8).toString('hex'), sessionId, ...content }
    if (fromShell) {
      if (!toolCall) {
        return new ConfigError({
          reason: 'The Kimaki plugin did not run for this shell command (no KIMAKI_TOOL_CALL). If `opencode plugin list` shows the kimaki plugin as failed, the user must run `opencode service restart`',
        })
      }
      const waited = await waitForShellCall(bot, { toolCall, signal })
      if (waited instanceof Error) return waited
    }
    if (prompt.buttons) {
      if (action(bot, `buttons:${threadId}:${prompt.id}`) === 'answered') return { shown: true as const }
      saveAction(bot,`buttons:${threadId}:${prompt.id}`,prompt)
      saveAction(bot, `${HELD}${threadId}:${prompt.id}`, Date.now())
      held.set(prompt.id, { threadId, seen: false })
    }
    bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui', prompt })
    if (prompt.buttons) return { shown: true as const }
    return new Promise<UploadResult>((resolve) => {
      const note = `${UPLOAD}${threadId}:${prompt.id}`
      saveAction(bot, note, prompt)
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: UploadResult, result = 'paths' in value ? filesSent(value.paths.length) : WAITS_NO_MORE) => {
        signal.removeEventListener('abort', abort)
        clearTimeout(timer)
        saveAction(bot, note, { ...prompt, result })
        resolve(value)
      }
      const over = (result: string) => {
        bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id: prompt.id, result })
        finish({ cancelled: true }, result)
      }
      const abort = () => over(WAITS_NO_MORE)
      const waits = (ms: number | null) => {
        clearTimeout(timer)
        timer = ms === null ? undefined : setTimeout(over, ms, 'the time to send files was over')
      }
      waits(WAITS_MS)
      uploads.set(prompt.id, { mirrored, resolve: finish, waits, controller: new AbortController() })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  function finishUpload(id: string, paths: string[]) {
    const pending = uploads.get(id)
    if (!pending || pending.mirrored) return false
    uploads.delete(id)
    pending.resolve({ paths })
    return true
  }

  function opened(id: string) {
    uploads.get(id)?.waits(OPENED_MS)
  }

  async function submitUpload(owner: Bot, interaction: ModalSubmitInteraction) {
    const id = interaction.customId.split(':')[1] ?? '', waiting = uploads.get(id)
    if (!waiting) {
      const names = [...interaction.fields.getUploadedFiles('files', true).values()].map(({ name }) => name).join(', ')
      return tooLate(owner, interaction, `The agent no longer waits for files. Send them in the chat.`, `You picked: ${names}`)
    }
    waiting.waits(null)
    try {
      return await takeFiles(owner, interaction, id)
    } finally {
      if (uploads.get(id) === waiting) waiting.waits(OPENED_MS)
    }
  }

  async function takeFiles(owner: Bot, interaction: ModalSubmitInteraction, id: string) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const { channelId, guildId, user } = interaction
    if (!channelId) return interaction.editReply({ content: 'Use this upload in its session thread' })
    const threadId = await askedIn(owner, { channelId, guildId, user }, id)
    const prompt = shownPrompt(bot, { id, threadId })
    const pending = uploads.get(id)
    if (!prompt || !pending) return interaction.editReply({ content: 'Upload request expired' })
    const active = () => uploads.get(id) === pending && !pending.controller.signal.aborted
    const directory = await sessionDirectory(bot, prompt.sessionId)
    if (!active()) return interaction.editReply({ content: 'Upload cancelled' })
    if (directory instanceof Error) return interaction.editReply({ content: directory.message })
    const files = [...interaction.fields.getUploadedFiles('files', true).values()]
    if (files.length < 1 || files.length > (prompt.maxFiles ?? 5)) return interaction.editReply({ content: 'Too many files' })
    const base = path.join(directory, 'uploads', id)
    const own = await fs.promises.mkdir(path.dirname(base), { recursive: true }).then(() => fs.promises.mkdir(base)).then(() => base, () => `${base}-${crypto.randomBytes(4).toString('hex')}`)
    const created = await fs.promises
      .mkdir(own, { recursive: true })
      .catch((cause) => new DiscordError({ operation: 'create upload directory', cause }))
    if (created instanceof Error) return interaction.editReply({ content: created.message })
    const { said, keep = false } = await receive(owner, { id, prompt, pending, files, output: own })
    if (!keep) await fs.promises.rm(own, { recursive: true, force: true }).catch(() => undefined)
    return interaction.editReply({ content: said })
  }

  async function receive(owner: Bot, { id, prompt, pending, files, output }: { id: string; prompt: AgentPrompt; pending: UploadWait; files: Attachment[]; output: string }): Promise<{ said: string; keep?: boolean }> {
    const active = () => uploads.get(id) === pending && !pending.controller.signal.aborted
    const paths: string[] = []
    for (const [index, file] of files.entries()) {
      const signal = AbortSignal.any([pending.controller.signal, AbortSignal.timeout(30000)])
      const response = await fetch(file.url, { signal }).catch((cause) => new DiscordError({ operation: 'download upload', cause }))
      if (!active()) return { said: 'Upload cancelled' }
      if (response instanceof Error || !response.ok) return { said: 'Upload download failed. Try again.' }
      const bytes = await response.arrayBuffer().catch((cause) => new DiscordError({ operation: 'read upload', cause }))
      if (!active()) return { said: 'Upload cancelled' }
      if (bytes instanceof Error) return { said: bytes.message }
      const destination = path.join(output, `${index}-${path.basename(file.name)}`)
      const written = await fs.promises
        .writeFile(destination, Buffer.from(bytes), { signal: pending.controller.signal })
        .catch((cause) => new DiscordError({ operation: 'save upload', cause }))
      if (!active()) return { said: 'Upload cancelled' }
      if (written instanceof Error) return { said: written.message }
      paths.push(destination)
    }
    const taken = pending.mirrored
      ? await askPeers<Claim>(owner, 'choice.claim', { kind: 'upload', id, sessionId: prompt.sessionId, label: filesSent(paths.length), paths })
      : { chosen: finishUpload(id, paths) }
    if (!taken) return { said: 'Could not hand the files to the agent. Try again.', keep: true }
    const threadId = bot.store.getState().sessionThreads[prompt.sessionId]
    if (threadId) bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id, result: taken.chosen ? filesSent(paths.length) : WAITS_NO_MORE })
    if (!taken.chosen) return { said: 'This request was answered already, or the agent stopped waiting.' }
    return { said: `Uploaded ${paths.length} file(s)`, keep: true }
  }

  async function resumeHeld(find?: (threadId: string) => Promise<void>) {
    const lines = createQueueLines(bot)
    const live = (threadId: string, id: string) => uploads.has(id) || bot.store.getState().threads[threadId]?.agentUi.some((prompt) => prompt.id === id)
    for (const threadId of new Set(lines.asked().map((one) => one.threadId))) if ([...lines.of(threadId)].some(([key, ids]) => key.startsWith(ASK_KEY) && !ids.length)) await find?.(threadId)
    const standing = new Set(lines.asked().map(({ threadId, id }) => `${threadId}:${id}`))
    for (const { threadId, id } of lines.asked()) {
      const key = `buttons:${threadId}:${id}`, label = action<string>(bot, `${key}:label`)
      if (action(bot, key) !== 'answered' || label === undefined || action(bot, `${PRESS}${threadId}:${id}`)) continue
      bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id, result: closedLine(label) })
      const sessionId = bot.store.getState().roots[threadId]
      if (sessionId) fanOutToPeers(bot, 'choice.claim', { kind: 'buttons', sessionId, id, label })
    }
    for (const { id: key, value: prompt } of actionsWith<AgentPrompt & { result?: string }>(bot, UPLOAD)) {
      const [threadId = '', id = ''] = key.slice(UPLOAD.length).split(':')
      if (live(threadId, id)) continue
      saveAction(bot, key)
      if (standing.has(`${threadId}:${id}`)) bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id, result: prompt?.result ?? WAITS_NO_MORE, asked: prompt?.prompt })
    }
    for (const { id: key, value: at } of actionsWith<number>(bot, HELD)) {
      const [threadId = '', id = ''] = key.slice(HELD.length).split(':')
      const prompt = action<AgentPrompt | 'answered'>(bot, `buttons:${threadId}:${id}`)
      if (typeof prompt !== 'object' || !prompt.buttons || !(typeof at === 'number' && Date.now() - at <= HELD_FOR_MS)) {
        saveAction(bot, key)
        continue
      }
      if (lines.of(threadId).get(`${ASK_KEY}${id}`)?.some(Boolean)) {
        saveAction(bot, key)
        continue
      }
      held.set(id, { threadId, seen: false })
      bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui', prompt })
    }
  }

  return {
    request,
    submitUpload,
    finishUpload,
    opened,
    resumeHeld,
    stop() {
      unsubscribe()
      for (const pending of uploads.values()) cancelUpload(pending)
      uploads.clear()
      closeJournal(bot)
    },
  }
}

async function askedIn(bot: Bot, { channelId, guildId, user }: { channelId: string; guildId: string | null; user: { id: string } }, id: string): Promise<string> {
  const { roots, threads } = bot.store.getState()
  if (!/^\w+$/.test(id) || roots[channelId]) return channelId
  const open = Object.keys(threads).find((threadId) => shownPrompt(bot, { id, threadId }))
  const other = open ?? actionsWith(bot, 'buttons:').find(({ id: key }) => key.endsWith(`:${id}`))?.id.split(':')[1]
  const thread = other && other !== channelId ? await bot.discord.channels.fetch(other).catch(() => null) : null
  if (!thread?.isThread() || thread.guildId !== guildId) return channelId
  const can = thread.permissionsFor(await thread.guild.members.fetch(user.id).catch(() => user.id))
  const sees = can?.has(PermissionFlagsBits.ViewChannel) &&
    (thread.type !== ChannelType.PrivateThread || can.has(PermissionFlagsBits.ManageThreads) || Boolean(await thread.members.fetch(user.id).catch(() => null)))
  return sees ? thread.id : channelId
}

type Press = { threadId: string; sessionId: string; btw?: string; id: string; label: string; user: string; shownIn: string; at: number }
const PRESS = 'button-press:'
const onTheirWay = new WeakMap<object, Set<string>>()
const sending = (bot: object) => onTheirWay.get(bot) ?? onTheirWay.set(bot, new Set()).get(bot)!

async function whetherArrived(bot: Bot, { sessionId, shownIn, at }: Press) {
  for (let attempt = 0; ; attempt++) {
    const there = await arrived(bot, { sessionId, messageId: shownIn, since: at })
    if (!(there instanceof Error) || !noAnswer(there) || attempt >= 30) return there
    await sleep(2_000, undefined, { ref: false })
  }
}

async function give(bot: Bot, press: Press, again = false): Promise<Error | boolean | 'another'> {
  const { threadId, sessionId, btw, id, label } = press, note = `${PRESS}${threadId}:${id}`, key = `buttons:${threadId}:${id}`
  if (sending(bot).has(key)) return 'another'
  if (!again) saveAction(bot, note, press)
  sending(bot).add(key)
  try {
    const taken = await takeChoice(bot, { kind: 'buttons', sessionId, id, label, later: true })
    const own = again && taken.label === label
    if (!taken.chosen && !own) return false
    const there = again ? await whetherArrived(bot, press) : null
    const result = there instanceof Error ? there : there !== null ? true : await send(bot, { threadId, ...(btw && { sessionId: btw }), prompt: `User clicked: ${label}`, user: [press.user] }, { shownIn: press.shownIn, clicked: true, buttons: id })
    const has = result instanceof Error && !(result instanceof OpenCodeUnavailableError) && !again ? await whetherArrived(bot, press) : null
    if (result instanceof Error && typeof has !== 'string') {
      if (taken.undo) taken.undo()
      else {
        reopenButtons(bot, { threadId, id })
        undoChoice(bot, { kind: 'buttons', sessionId, id, label })
      }
      return result
    }
    if (taken.close) taken.close()
    else {
      closeButtons(bot, { threadId, copies: [id], label })
      fanOutToPeers(bot, 'choice.claim', { kind: 'buttons', sessionId, id, label })
    }
    return true
  } finally {
    sending(bot).delete(key)
    saveAction(bot, note)
  }
}

export async function resumePresses(bot: Bot): Promise<void> {
  for (const { value: press } of actionsWith<Press>(bot, PRESS)) {
    const result = await give(bot, press, true).catch((error: Error) => error)
    if (result instanceof Error) logger.warn(`the press on "${press.label}" in thread ${press.threadId} did not reach its agent: the question is open again`, result)
  }
}

// Buttons of an agent prompt: an action button sends `User clicked: <label>`; the
// upload button opens the file modal.
async function clickAgentButton(bot: Bot, interaction: ButtonInteraction) {
  const [, id = '', index = '0'] = interaction.customId.split(':')
  const threadId=await askedIn(bot,interaction,id)
  const key=`buttons:${threadId}:${id}`
  const live=shownPrompt(bot, { id, threadId })
  const stored=action<AgentPrompt | 'answered'>(bot,key)
  const late=()=>{
    const label=action<string>(bot,`${key}:label`)
    const line=label===undefined?'Answered':closedLine(label)
    if(label==='') return pressedLate(interaction,`${line}: the agent took this question back`,{drop:`-# ${line}`})
    return pressedLate(interaction,line)
  }
  if (stored==='answered') return sending(bot).has(key) ? interaction.deferUpdate() : late()
  const prompt=live ?? stored
  if (interaction.customId.startsWith('action_button:')) {
    const component=interaction.component
    const label=prompt?.buttons?.[Number(index)]?.label ?? ('label' in component ? component.label : null)
    const { roots, btws }=bot.store.getState()
    const btw=prompt && btws[prompt.sessionId]===threadId ? prompt.sessionId : undefined
    const sessionId=btw ?? roots[threadId]
    if (!sessionId || (prompt && prompt.sessionId!==sessionId) || !label || interaction.message.author.id!==bot.discord.user?.id) {
      return interaction.reply({content:'This button is not attached to its original session.',flags:MessageFlags.Ephemeral})
    }
    await interaction.deferUpdate()
    const press: Press={threadId,sessionId,...(btw && {btw}),id,label,user:interaction.user.id,shownIn:interaction.message.id,at:Date.now()}
    const result=await give(bot,press)
    if(result==='another') return
    if(result===false) return late()
    if(result instanceof Error) return interaction.followUp({content:`This did not reach the agent. Press again. (${result.message})`,flags:MessageFlags.Ephemeral})
    if(!live || threadId!==interaction.channelId) await interaction.message.edit({content:`-# ${closedLine(label)}`,components:[],allowedMentions:{parse:[]}}).catch(()=>undefined)
    return
  }
  if (!prompt) return pressedLate(interaction, 'Closed: the agent no longer waits for files')
  if (!prompt.buttons) {
    const files = new FileUploadBuilder().setCustomId('files').setMinValues(1).setMaxValues(prompt.maxFiles ?? 5).setRequired(true)
    const modal = new ModalBuilder()
      .setCustomId(`file_upload_modal:${id}`)
      .setTitle('Upload files')
      .addLabelComponents(new LabelBuilder().setLabel('Files').setFileUploadComponent(files))
    await interaction.showModal(modal)
    bot.features.agentUi.opened(id)
    return fanOutToPeers(bot, 'choice.claim', { kind: 'upload-open', id, label: '' })
  }
}

const closedLine = (label: string) => (label ? `clicked "${label}"` : 'no longer needed')

function openIn(bot: Pick<Bot, 'store' | 'dataDir'>, threadId: string): Set<string> {
  const held = `${HELD}${threadId}:`
  return new Set([
    ...(bot.store.getState().threads[threadId]?.agentUi ?? []).map((prompt) => prompt.id),
    ...actionsWith(bot, held).map(({ id }) => id.slice(held.length)),
    ...[...createQueueLines(bot).of(threadId).keys()].flatMap((key) => (key.startsWith(ASK_KEY) ? [key.slice(ASK_KEY.length)] : [])),
  ])
}

export function claimButtons(bot: Pick<Bot, 'store' | 'eventLoop' | 'dataDir'>, { sessionId, id, label, away }: { sessionId: string; id: string; label: string; away?: true }): { chosen: boolean; label: string; copies?: string[]; close?: () => void; undo?: () => void } {
  const threadId = bot.store.getState().sessionThreads[sessionId]
  if (!threadId) return { chosen: true, label }
  const key = `buttons:${threadId}:${id}`
  if (action(bot, key) === 'answered') return { chosen: false, label: action<string>(bot, `${key}:label`) ?? label }
  const shown = bot.store.getState().threads[threadId]?.agentUi ?? []
  const asked = actionsWith<AgentPrompt | string>(bot, `buttons:${threadId}:`).flatMap(({ value }) => (value && typeof value === 'object' && value.buttons ? [value] : []))
  const open = sameQuestion(shown, id).filter((copy) => copy !== id)
  const all = [...new Set([id, ...sameQuestion(shown, id), ...sameQuestion(asked, id)])]
  const before = all.map((copy) => ({ copy, prompt: action<AgentPrompt>(bot, `buttons:${threadId}:${copy}`) ?? shown.find((prompt) => prompt.id === copy) }))
  for (const copy of all) {
    saveAction(bot, `buttons:${threadId}:${copy}`, 'answered')
    saveAction(bot, `buttons:${threadId}:${copy}:label`, label)
  }
  saveAction(bot, `${WAS}${threadId}:${id}`, before)
  return {
    chosen: true, label, copies: open,
    close: () => closeButtons(bot, { threadId, copies: all, label, ...(away && { away }) }),
    undo: () => reopenButtons(bot, { threadId, id }),
  }
}

const WAS = 'buttons-were:'
function closeButtons(bot: Pick<Bot, 'store' | 'eventLoop' | 'dataDir'>, { threadId, copies, label, away }: { threadId: string; copies: readonly string[]; label: string; away?: true }) {
  const stands = openIn(bot, threadId), kept = actionsWith<Array<{ copy: string }>>(bot, `${WAS}${threadId}:`).filter(({ id }) => copies.some((copy) => id.endsWith(`:${copy}`)))
  for (const copy of new Set([...copies, ...kept.flatMap(({ value }) => value.map((one) => one.copy))])) {
    if (stands.has(copy)) bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id: copy, result: closedLine(label), ...(away && { away }) })
  }
  for (const { id } of kept) saveAction(bot, id)
}
function reopenButtons(bot: Pick<Bot, 'dataDir'>, { threadId, id }: { threadId: string; id: string }) {
  for (const { copy, prompt } of action<Array<{ copy: string; prompt?: AgentPrompt }>>(bot, `${WAS}${threadId}:${id}`) ?? []) {
    saveAction(bot, `buttons:${threadId}:${copy}`, prompt)
    saveAction(bot, `buttons:${threadId}:${copy}:label`)
  }
  saveAction(bot, `${WAS}${threadId}:${id}`)
}

export async function takeBackButtons(bot: Bot, { sessionId, mirrored }: { sessionId: string; mirrored?: boolean }): Promise<ConfigError | number> {
  const threadId = bot.store.getState().sessionThreads[sessionId]
  if (!threadId) return new ConfigError({ reason: 'This session has no local Discord thread' })
  const own = [...openIn(bot, threadId)].filter((id) => {
    const prompt = action<AgentPrompt | 'answered'>(bot, `buttons:${threadId}:${id}`)
    return typeof prompt === 'object' && prompt.sessionId === sessionId
  })
  const taken = await Promise.all(own.map((id) => takeChoice(bot, { kind: 'buttons', sessionId, id, label: '' })))
  const here = taken.filter(({ chosen }) => chosen).length
  if (mirrored) return here
  const there = await askPeers<{ takenBack?: number }>(bot, 'buttons', { sessionId, buttons: [], takeBack: true, mirrored: true })
  return here + (there?.takenBack ?? 0)
}

choiceKind('buttons', (bot, { sessionId, id, label, away, later }) => {
  const { copies = [], close: closeHere, undo, ...claim } = claimButtons(bot, { sessionId: sessionId ?? '', id, label, ...(away && { away }) })
  const close = () => {
    closeHere?.()
    for (const copy of copies) fanOutToPeers(bot, 'choice.claim', { kind: 'buttons', sessionId, id: copy, label })
  }
  if (later && claim.chosen) return { ...claim, close, ...(undo && { undo }) }
  close()
  return claim
})

export const agentUiRoutes: InteractionRoutes = {
  buttons: { 'action_button:': clickAgentButton, 'file_upload_btn:': clickAgentButton },
  modals: { 'file_upload_modal:': (bot, interaction) => bot.features.agentUi.submitUpload(bot, interaction) },
}

choiceKind('upload', (bot, { id, sessionId, label, paths }) => {
  const chosen = !paths || bot.features.agentUi.finishUpload(id, paths)
  const threadId = sessionId && bot.store.getState().sessionThreads[sessionId]
  if (threadId) bot.eventLoop.dispatch(threadId, { type: 'kimaki.agent-ui-dismiss', id, result: label })
  return { chosen, label }
})
choiceKind('upload-open', (bot, { id }) => {
  bot.features.agentUi.opened(id)
  return { chosen: true, label: '' }
})
