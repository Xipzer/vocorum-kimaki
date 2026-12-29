import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type MessageActionRowComponentBuilder, type ModalSubmitInteraction, type StringSelectMenuInteraction,
} from 'discord.js'

import { isSessionNotFoundError } from '@opencode/client'
import type { Bot } from './bot.ts'
import {
  BRIEFING_CAPS, answerOf, answersOf, answersPrompt, answersText, askItems, briefingPlain, checkBriefing, checkPicks,
  type Answer, type Briefing, type Item, type Pick, type Picks,
} from './briefing.ts'
import { ConfigError, OpenCodeError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { pressedLate } from './late-press.ts'
import { createLogger } from './logger.ts'
import { arrived, send } from './prompt.ts'
import { recordAnswers } from './briefing-outbox.ts'
import { choiceKind } from './choice-kinds.ts'
import { copyOf } from './discord-copy.ts'
import { choiceNote, closeChoice, freeReceipt, freeReceipts, holdReceipt, keepReceipt, receiptDone, saveChoiceNote, type ChoiceInput } from './mirror-choice.ts'

const logger = createLogger('BRIEFING')
const refuse = (reason: string) => new ConfigError({ reason })

export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const KEYS = ['id', 'title', 'subtitle', 'send', 'stats', 'callouts', 'sections', 'timeline']
const PICTURE_BYTES = Math.floor((BRIEFING_CAPS.picture - 64) * 3 / 4)
const PLACEHOLDER = 'data:image/png;base64,AA=='

type Resolve = (file: string) => Promise<Error | { absolute: string; type: string; size: number }>

export function looksLikeBriefing(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>)['sections'])
    && Object.keys(value).every((key) => KEYS.includes(key))
}

const run = promisify(execFile)
const SIDES = [2400, 2000, 1600]
const PILLOW = [
  'import sys',
  'from PIL import Image, ImageOps',
  'src, out, side = sys.argv[1], sys.argv[2], int(sys.argv[3])',
  'im = Image.open(src)',
  'im.seek(0)',
  'im = ImageOps.exif_transpose(im).convert("RGB")',
  'im.thumbnail((side, side))',
  'im.save(out, "JPEG", quality=82)',
].join('\n')
const SMALL_JPEG = fileURLToPath(new URL(`./small-jpeg-run${path.extname(import.meta.url)}`, import.meta.url))
export async function shrink(absolute: string, sides = SIDES, most = PICTURE_BYTES): Promise<Buffer | null> {
  const out = path.join(os.tmpdir(), `kimaki-picture-${crypto.randomUUID()}.jpg`)
  const source = /\.gif$/i.test(absolute) ? `${absolute}[0]` : absolute
  try {
    for (const side of sides) {
      const tries: [string, string[]][] = [
        ...(process.platform === 'darwin' ? [['sips', ['-Z', String(side), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', absolute, '--out', out]] as [string, string[]]] : []),
        ['python3', ['-c', PILLOW, absolute, out, String(side)]],
        ['magick', [source, '-auto-orient', '-resize', `${side}x${side}>`, '-quality', '82', out]],
        ...(process.platform === 'win32' ? [] : [['convert', [source, '-auto-orient', '-resize', `${side}x${side}>`, '-quality', '82', out]] as [string, string[]]]),
        ...(/\.webp$/i.test(absolute) ? [['ffmpeg', ['-v', 'error', '-y', '-f', 'webp_pipe', '-i', absolute, '-frames:v', '1', '-vf', `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`, '-q:v', '3', out]] as [string, string[]]] : []),
        [process.execPath, [SMALL_JPEG, absolute, out, String(side)]],
      ]
      let bytes: Buffer | null = null
      for (const [command, args] of tries) {
        if (await run(command, args, { timeout: 60_000, windowsHide: true }).then(() => true, () => false)) bytes = await fs.promises.readFile(out).catch(() => null)
        if (bytes) break
      }
      if (!bytes) return null
      if (bytes.length <= most) return bytes
    }
    return null
  } finally {
    await fs.promises.rm(out, { force: true })
  }
}

async function inline(picture: Record<string, unknown>, where: string, resolve: Resolve, pictures: 'inline' | 'count'): Promise<Error | Record<string, unknown>> {
  const named = typeof picture['path'] === 'string' ? picture['path'] : typeof picture['file'] === 'string' ? picture['file'] : null
  if (named === null) return picture
  const { path: _path, file: _file, ...rest } = picture
  const found = await resolve(named)
  if (found instanceof Error) return refuse(`${where}: ${found.message}`)
  const type = IMAGE_TYPES[path.extname(found.absolute).toLowerCase()]
  if (!type) return refuse(`${where}: a picture is a PNG, JPEG, GIF or WebP file.`)
  if (pictures === 'count') return { ...rest, src: PLACEHOLDER }
  const small = found.size > PICTURE_BYTES ? await shrink(found.absolute) : null
  if (found.size > PICTURE_BYTES && !small) return refuse(`${where}: the picture is over ${Math.floor(PICTURE_BYTES / 1024 / 1024)} MB and could not be made smaller here. Make it smaller and publish again.`)
  return { ...rest, src: small ? `data:image/jpeg;base64,${small.toString('base64')}` : `data:${type};base64,${(await fs.promises.readFile(found.absolute)).toString('base64')}` }
}

export async function readBriefing({ absolute, said, resolve, pictures }: { absolute: string; said: boolean; resolve: Resolve; pictures: 'inline' | 'count' }): Promise<Error | Briefing | null> {
  let value: unknown
  try {
    value = JSON.parse(await fs.promises.readFile(absolute, 'utf8'))
  } catch {
    return said ? refuse('A Briefing is one JSON object, and this file does not parse as JSON.') : null
  }
  if (!said && !looksLikeBriefing(value)) return null
  const sections = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)['sections'] : undefined
  for (const [s, section] of (Array.isArray(sections) ? sections : []).entries()) {
    const items = section && typeof section === 'object' ? (section as Record<string, unknown>)['items'] : undefined
    for (const [i, item] of (Array.isArray(items) ? items : []).entries()) {
      if (!item || typeof item !== 'object') continue
      const where = `section ${s + 1} item ${i + 1}`
      const fields = item as Record<string, unknown>
      if (Array.isArray(fields['pictures'])) {
        for (const [k, p] of fields['pictures'].entries()) {
          if (!p || typeof p !== 'object') continue
          const done = await inline(p as Record<string, unknown>, `${where} picture ${k + 1}`, resolve, pictures)
          if (done instanceof Error) return done
          fields['pictures'][k] = done
        }
      }
      if (Array.isArray(fields['pairs'])) {
        for (const [k, pair] of fields['pairs'].entries()) {
          if (!Array.isArray(pair)) continue
          for (const [j, p] of pair.entries()) {
            if (!p || typeof p !== 'object') continue
            const done = await inline(p as Record<string, unknown>, `${where} pair ${k + 1} picture ${j + 1}`, resolve, pictures)
            if (done instanceof Error) return done
            pair[j] = done
          }
        }
      }
    }
  }
  const checked = checkBriefing(value)
  return 'invalid' in checked ? refuse(checked.invalid) : checked.briefing
}

export function briefingTurn(item: string, data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { text, answers } = data as Record<string, unknown>
  if (typeof text !== 'string') return null
  return answersPrompt({ item, text, answers: Array.isArray(answers) ? answers.filter((a): a is Answer => !!a && typeof a === 'object' && !Array.isArray(a)) : [] })
}


type Kept = { form: Briefing; v: number; message: string; at?: number }
const kept = new Map<string, Map<string, Kept>>()
const keptFile = (dataDir: string) => path.join(dataDir, 'workspace-briefings.json')
function forms(dataDir: string): Map<string, Kept> {
  let all = kept.get(dataDir)
  if (all) return all
  all = new Map()
  kept.set(dataDir, all)
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(keptFile(dataDir), 'utf8'))
    for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
      const { form, v, message, at } = (entry ?? {}) as Partial<Kept>
      const checked = checkBriefing(form)
      if ('briefing' in checked && typeof v === 'number' && typeof message === 'string') all.set(key, { form: checked.briefing, v, message, ...(typeof at === 'number' && { at }) })
    }
  } catch {
  }
  return all
}
const stripped = (b: Briefing): Briefing => ({
  ...b,
  sections: b.sections.map((s) => ({ ...s, items: s.items.map((item) => ({ ...item, pictures: item.pictures.map((p) => ({ ...p, src: PLACEHOLDER })), pairs: item.pairs.map((pair) => pair.map((p) => ({ ...p, src: PLACEHOLDER }))) })) })),
})
function keep(dataDir: string, key: string, entry: Kept | null) {
  const all = forms(dataDir)
  if (entry) all.set(key, { ...entry, form: stripped(entry.form) })
  else if (!all.delete(key)) return
  for (const draft of [...drafts.keys()]) if (draft.startsWith(`${key}/`)) drafts.delete(draft)
  try {
    const temp = `${keptFile(dataDir)}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 })
    fs.renameSync(temp, keptFile(dataDir))
  } catch (error) {
    logger.warn('could not keep the Briefings posted', error)
  }
}
export const forgetBriefing = (dataDir: string, key: string) => keep(dataDir, key, null)
export const postedBriefing = (dataDir: string, key: string, entry: Kept) => keep(dataDir, key, entry)

const posting = new Set<string>()
export async function whilePosting<T>(key: string, post: () => Promise<T>): Promise<T> {
  posting.add(key)
  try {
    return await post()
  } finally {
    posting.delete(key)
  }
}

type Ended = { answered: boolean; text?: string }
const ENDED = 200
const endedFile = (dataDir: string) => path.join(dataDir, 'workspace-briefings-ended.json')
function fromFile<T>(file: string): Record<string, T> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, T>) : {}
  } catch {
    return {}
  }
}
export function endedBriefing(dataDir: string, key: string, ended: Ended) {
  const { [key]: _, ...others } = fromFile<Ended>(endedFile(dataDir))
  try {
    const temp = `${endedFile(dataDir)}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries([...Object.entries(others), [key, ended]].slice(-ENDED))), { mode: 0o600 })
    fs.renameSync(temp, endedFile(dataDir))
  } catch (error) {
    logger.warn('could not keep how a Briefing ended', error)
  }
}

export function whereNow({ dataDirs, thread, item, message, card, guild, onHub }: { dataDirs: readonly string[]; thread: string; item: string; message?: string; card: string; guild?: string | null; onHub: boolean }): string {
  const open = dataDirs.flatMap((dir) => Object.entries(fromFile<Kept>(keptFile(dir))))
  const here = open.find(([key]) => key === `${thread}/${item}`)?.[1]
  if (here && here.message !== message) return onHub || !guild ? 'There is a newer one: open it in the Workspace' : `There is a newer one: https://discord.com/channels/${guild}/${thread}/${here.message}`
  const ended = dataDirs.map((dir) => fromFile<Ended>(endedFile(dir))[`${thread}/${item}`]).find(Boolean)
  if (ended?.answered) return ended.text ? `Answered: ${clip(ended.text.replace(/\s*\n\s*/g, ' · '), 600)}` : 'Answered'
  const moved = open.filter(([key, entry]) => key.endsWith(`/${item}`) && key !== `${thread}/${item}` && card.includes(entry.form.title)).sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0))[0]
  return moved ? `Answer it in <#${moved[0].split('/')[0]}>` : 'Closed'
}

export const drafts = new Map<string, { v: number; picks: Picks }>()
function draftOf(key: string, user: string, v: number, kept: () => Picks | undefined) {
  const id = `${key}/${user}`
  let draft = drafts.get(id)
  if (!draft || draft.v !== v) {
    draft = { v, picks: kept() ?? {} }
    drafts.set(id, draft)
    if (drafts.size > 500) drafts.delete(drafts.keys().next().value!)
  }
  return draft
}

const NOTE = '-# Send once from either chat.'

export function briefingChoice({ sessionId, item, v, briefing }: { sessionId: string; item: string; v: number; briefing: string }): ChoiceInput {
  return { kind: 'briefing', sessionId, id: JSON.stringify([sessionId, item, v, briefing]), label: 'Sent' }
}

export async function sendOnce(bot: Bot, { sessionId, item, v, briefing }: { sessionId: string; item: string; v: number; briefing: string }, give: () => ReturnType<typeof send>, given?: () => void) {
  const choice = briefingChoice({ sessionId, item, v, briefing })
  if (!holdReceipt(bot, choice).chosen) return null
  const result = await give().catch((error: Error) => error)
  if (result instanceof Error) freeReceipt(bot, choice)
  else {
    const kept = keepReceipt(bot, choice)
    given?.()
    if (kept) await closeChoice(bot, choice)
  }
  return result
}

export function freshBriefing(bot: Bot, sessionId: string, item: string) {
  for (const kind of ['briefing', TRY]) freeReceipts(bot, kind, `${JSON.stringify([sessionId, item]).slice(0, -1)},`)
}

const TRY = 'briefing-try'
export type Try = { messageId: string; at?: number; answers: string; prompt: string; body?: AnswersBody; first?: Try }
type AnswersBody = { v: number; briefing: string; picks: Picks; answers: Answer[]; text: string; user_id: string }
type Version = Parameters<typeof briefingChoice>[0]
export const lastTry = (bot: Bot, version: Version) => choiceNote<Try>(bot, { ...briefingChoice(version), kind: TRY })
export function settleTry(bot: Bot, version: Version, tried: Try) {
  if (lastTry(bot, version)?.messageId === tried.messageId) saveTry(bot, version, tried)
}
export const saveTry = (bot: Bot, version: Version, tried: Try) => saveChoiceNote(bot, { ...briefingChoice(version), kind: TRY }, tried)

async function whichArrived(bot: Bot, sessionId: string, tried: Try): Promise<Try | false | Error> {
  const text = await arrived(bot, { sessionId, messageId: tried.messageId, since: tried.at ?? 0 })
  if (text instanceof Error) return text
  return text !== null && whose(tried, text)
}

export function whose(tried: Try, text: string): Try {
  const { first, ...own } = tried
  return first && text !== tried.prompt ? whose(first, text) : own
}

export function answersKey(answers: unknown): string {
  const rows = (Array.isArray(answers) ? answers : []).map((a: Partial<Answer> | null) => [String(a?.id), a?.state ?? null, a?.answer ?? null])
  return JSON.stringify(rows.sort((a, b) => (a[0]! < b[0]! ? -1 : 1)))
}

choiceKind('briefing', async (bot, { sessionId, id, label, away }) => {
  const [session, item, v, briefing] = JSON.parse(id)
  const thread = sessionId && bot.store.getState().sessionThreads[sessionId]
  const key = `${thread}/${item}`
  const entry = thread && session === sessionId ? forms(bot.dataDir).get(key) : undefined
  if (!thread || !entry || entry.v !== v || entry.form.id !== briefing) return { chosen: true, label }
  const text = lastTry(bot, { sessionId: session, item, v, briefing })?.body?.text?.split('\n').slice(1).join('\n')
  endedBriefing(bot.dataDir, key, { answered: true, ...(text && { text }) })
  forgetBriefing(bot.dataDir, key)
  const channel = await bot.discord.channels.fetch(thread).catch(() => null)
  if (channel?.isTextBased()) {
    const card = await channel.messages.fetch(entry.message).catch(() => null)
    const words = text && !(away && copyOf(bot, thread) === 'own') ? `**Answered**\n${clip(text, 900)}` : '**Answered**'
    await channel.messages.edit(entry.message, { ...(card && { content: `${clip(card.content.replace(NOTE, '').trimEnd(), 1990 - words.length)}\n\n${words}` }), components: [], allowedMentions: { parse: [] } }).catch((error) => logger.warn('could not close a Briefing that was sent', error))
  }
  return { chosen: true, label }
})

const SKIP = '__skip'
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const asSelects = (b: Briefing) => {
  const asks = askItems(b)
  return asks.length <= 4 && asks.every((item) => !item.free && (item.choices.length > 0) !== (item.multi.length > 0))
}
const sendLabel = (b: Briefing) => clip(b.send ?? 'Send all answers', 80)
const row = (...components: MessageActionRowComponentBuilder[]) => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...components)

function choiceSelect(item: Item, index: number, customId: string, pick: Pick | undefined) {
  const chosen = pick && 'choice' in pick ? pick.choice : undefined
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(clip(`${index + 1}. ${item.title}`, 150)).setMinValues(0).setMaxValues(1).addOptions(
    ...item.choices.map((c, n) => ({ label: clip(c.label, 100), value: `c${n}`, default: c.label === chosen })),
    { label: 'Skip this one', value: SKIP, default: !!pick && 'skip' in pick },
  )
}
function boxesSelect(item: Item, index: number, customId: string, pick: Pick | undefined) {
  const ticked = pick && 'ticked' in pick ? (pick.ticked ?? []) : []
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(clip(`${index + 1}. ${item.title} (tick any)`, 150)).setMinValues(0).setMaxValues(item.multi.length).addOptions(
    ...item.multi.map((m, n) => ({ label: clip(m, 100), value: `m${n}`, default: ticked.includes(m) })),
  )
}

export function briefingFiles(form: Briefing, maxBytes: number): { files: Array<{ attachment: Buffer; name: string }>; left: number } {
  const files: Array<{ attachment: Buffer; name: string }> = []
  let left = 0
  let total = 0
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  for (const item of form.sections.flatMap((section) => section.items)) {
    const all = [...item.pairs.flat(), ...item.pictures]
    for (const [n, picture] of all.entries()) {
      const found = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(picture.src)
      const bytes = found ? Buffer.from(found[2]!, 'base64') : null
      if (!bytes || bytes.length < 16 || files.length >= 10 || total + bytes.length > maxBytes) {
        if (bytes && bytes.length >= 16) left++
        continue
      }
      total += bytes.length
      const ext = found![1] === 'jpeg' ? 'jpg' : found![1]
      files.push({ attachment: bytes, name: `${slug(item.id)}-${n + 1}${picture.caption ? `-${slug(picture.caption)}` : ''}.${ext}` })
    }
  }
  return { files, left }
}

export function briefingMessage({ item, title, v, form, attached }: { item: string; title: string; v: number; form: Briefing; attached?: { files: number; left: number } }) {
  const head = `Workspace · ${title} · v${v}`
  const plain = attached?.files
    ? `${briefingPlain(form).replace(/(\d+) (pictures?) in the Workspace/g, '$1 $2 attached')}${attached.left ? `\n\n${attached.left} more ${attached.left === 1 ? 'picture' : 'pictures'} did not fit on Discord` : ''}`
    : briefingPlain(form)
  const room = 2000 - head.length - NOTE.length - 8
  const content = `${head}\n\n${plain.length > room ? `${plain.slice(0, room - 40)}…\n(the rest: open it in Vocorum)` : plain}\n\n${NOTE}`
  const asks = askItems(form)
  if (asks.length === 0) return { content, components: [] }
  const send = new ButtonBuilder().setCustomId(`brief:send:${item}`).setLabel(sendLabel(form)).setStyle(ButtonStyle.Success)
  const components = asSelects(form)
    ? [...asks.map((it, index) => row(it.choices.length ? choiceSelect(it, index, `brief:pick:${item}:${index}`, undefined) : boxesSelect(it, index, `brief:pick:${item}:${index}`, undefined))), row(send)]
    : [row(new ButtonBuilder().setCustomId(`brief:step:${item}:0`).setLabel('Answer here').setStyle(ButtonStyle.Success))]
  return { content, components }
}

function step(form: Briefing, item: string, index: number, picks: Picks) {
  const asks = askItems(form)
  const it = asks[index]!
  const pick = picks[it.id]
  const lines = [`**${index + 1}/${asks.length}. ${it.title}**${it.badge ? ` (${it.badge})` : ''}`]
  for (const p of it.text) lines.push(clip(p.replace(/<\/?(b|i|code)>/g, ''), 600))
  if (it.free) lines.push(`${it.choices.length || it.multi.length ? 'You can also write' : 'Write'}: ${it.free_hint ?? 'anything to add'}`)
  const pictures = it.pictures.length + it.pairs.length * 2
  if (pictures) lines.push(`${pictures} ${pictures === 1 ? 'picture' : 'pictures'} in the Workspace`)
  lines.push(pick && 'skip' in pick ? 'Your answer: skipped' : answerOf(pick) ? `Your answer: ${answerOf(pick)}` : 'Not answered yet')
  const last = index === asks.length - 1
  const buttons = [
    ...(index > 0 ? [new ButtonBuilder().setCustomId(`brief:back:${item}:${index}`).setLabel('Back').setStyle(ButtonStyle.Secondary)] : []),
    new ButtonBuilder().setCustomId(`brief:skip:${item}:${index}`).setLabel('Skip').setStyle(ButtonStyle.Secondary),
    ...(it.free ? [new ButtonBuilder().setCustomId(`brief:write:${item}:${index}`).setLabel('Write an answer').setStyle(ButtonStyle.Secondary)] : []),
    last
      ? new ButtonBuilder().setCustomId(`brief:send:${item}`).setLabel(sendLabel(form)).setStyle(ButtonStyle.Success)
      : new ButtonBuilder().setCustomId(`brief:next:${item}:${index}`).setLabel('Next').setStyle(ButtonStyle.Secondary),
  ]
  return {
    content: `${clip(lines.join('\n\n'), 1900)}\n\n${NOTE}`,
    components: [
      ...(it.choices.length ? [row(choiceSelect(it, index, `brief:choose:${item}:${index}`, pick))] : []),
      ...(it.multi.length ? [row(boxesSelect(it, index, `brief:tick:${item}:${index}`, pick))] : []),
      row(...buttons),
    ],
  }
}

type Pressed = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
function context(bot: Bot, interaction: Pressed) {
  const [, action = '', item = '', at = '0'] = interaction.customId.split(':')
  const key = `${interaction.channelId}/${item}`
  const kept = forms(bot.dataDir).get(key)
  const other = interaction.message && !interaction.message.flags.has(MessageFlags.Ephemeral) && interaction.message.id !== kept?.message
  const entry = other ? undefined : kept
  const index = Number(at)
  const asks = entry ? askItems(entry.form) : []
  if (!entry || !Number.isInteger(index) || index < 0 || index >= asks.length) return null
  return { action, item, key, entry, index, ask: asks[index]!, draft: draftOf(key, interaction.user.id, entry.v, () => {
    const sessionId = interaction.channelId && bot.store.getState().roots[interaction.channelId]
    const tried = !sessionId ? undefined : lastTry(bot, { sessionId, item, v: entry.v, briefing: entry.form.id })
    const body = tried?.body ?? tried?.first?.body
    return body && body.user_id === interaction.user.id ? body.picks : undefined
  }) }
}
type Context = NonNullable<ReturnType<typeof context>>
const gone = (bot: Bot, interaction: Pressed) => {
  const item = interaction.customId.split(':')[2] ?? ''
  if (posting.has(`${interaction.channelId}/${item}`)) return interaction.reply({ content: 'This Briefing is still on its way. Press again in a moment.', flags: MessageFlags.Ephemeral })
  return pressedLate(interaction, whereNow({
    dataDirs: [bot.dataDir, ...bot.peerDataDirs], thread: interaction.channelId ?? '', item,
    message: interaction.message?.id, card: interaction.message?.content ?? '', guild: interaction.guildId, onHub: bot.hubGateway !== null,
  }), { drop: NOTE })
}

function change(c: Context, part: { choice?: string | null; ticked?: string[]; text?: string | null }) {
  const before = c.draft.picks[c.ask.id]
  const was = before && !('skip' in before) ? before : {}
  const next: { choice?: string; ticked?: string[]; text?: string } = { ...was }
  if (part.choice !== undefined) part.choice === null ? delete next.choice : (next.choice = part.choice)
  if (part.ticked !== undefined) part.ticked.length ? (next.ticked = part.ticked) : delete next.ticked
  if (part.text !== undefined) part.text === null ? delete next.text : (next.text = part.text)
  if (next.choice || next.ticked?.length || next.text) c.draft.picks[c.ask.id] = next
  else delete c.draft.picks[c.ask.id]
}
function picked(c: Context, values: readonly string[], kind: 'choice' | 'boxes') {
  if (values.includes(SKIP)) return void (c.draft.picks[c.ask.id] = { skip: true })
  if (kind === 'choice') change(c, { choice: c.ask.choices[Number(values[0]?.slice(1))]?.label ?? null })
  else change(c, { ticked: c.ask.multi.filter((_, n) => values.includes(`m${n}`)) })
}

function refused(bot: Bot, version: Version, answers: string): string {
  const other = lastTry(bot, version)
  const done = receiptDone(bot, briefingChoice(version))
  if (other?.answers === answers) return done ? 'The agent already has these answers.' : 'The agent is getting these answers now.'
  return `**These answers were not sent.** The agent ${done ? 'already has' : 'is getting'} the ones ${other?.body ? 'sent here first' : 'from the page'}. Please write any change here.`
}

async function sendAnswers(bot: Bot, interaction: ButtonInteraction, c: Context) {
  const { form } = c.entry
  const checked = checkPicks(form, c.draft.picks)
  if ('invalid' in checked) return interaction.reply({ content: /nothing is answered/.test(checked.invalid) ? 'Nothing is answered yet.' : checked.invalid, flags: MessageFlags.Ephemeral })
  const picks = checked.picks
  const body: AnswersBody = { v: c.entry.v, briefing: form.id, picks, answers: answersOf(form, picks), text: answersText(form, picks), user_id: interaction.user.id }
  const prompt = answersPrompt({ item: c.item, text: body.text, answers: body.answers })
  const ephemeral = interaction.message.flags.has(MessageFlags.Ephemeral)
  await (ephemeral ? interaction.update({ content: `Sending your answers…\n\n${NOTE}`, components: [] }) : interaction.deferReply({ flags: MessageFlags.Ephemeral }))
  const sessionId = bot.store.getState().roots[interaction.channelId]
  if (!sessionId) {
    const lost = '**Your answers did not reach the agent: this thread has no session here.** Please write them in the chat.'
    return interaction.editReply({ content: lost, ...(ephemeral && { components: [] }) })
  }
  const version = { sessionId, item: c.item, v: c.entry.v, briefing: form.id }
  const answers = answersKey(body.answers)
  let has: Try | null = null
  const give = async () => {
    const at = { threadId: interaction.channelId, sessionId }
    const before = lastTry(bot, version)
    const messageId = before?.messageId ?? crypto.randomUUID()
    if (before) {
      const there = await whichArrived(bot, sessionId, before)
      if (there instanceof Error) return there
      if (there) {
        has = there
        settleTry(bot, version, there)
        return at
      }
    }
    const first = before?.prompt === prompt ? before.first : before
    const mine: Try = { messageId, at: before ? before.at ?? 0 : Date.now(), answers, prompt, body, ...(first && { first }) }
    if (before) settleTry(bot, version, mine)
    else saveTry(bot, version, mine)
    const sent = await send(bot, { threadId: at.threadId, prompt, user: [interaction.user.id] }, { localOnly: true, messageId, username: interaction.user.username }).catch((error: Error) => error)
    if (!(sent instanceof Error) && !before) return sent
    const there = await whichArrived(bot, sessionId, mine)
    if (there instanceof Error || !there) return sent instanceof Error || !there ? sent : there
    if (there.answers !== answers) has = there
    settleTry(bot, version, there)
    return at
  }
  const result = await sendOnce(bot, version, give, () => {
    const told = has ? has.body : body
    if (told) recordAnswers(bot, { sessionId, item: c.item, at: c.entry.at ?? Date.now(), body: told })
  })
  if (result instanceof Error) logger.warn(`answers of Briefing ${form.id} in thread ${interaction.channelId}`, result)
  else if (result) {
    drafts.delete(`${c.key}/${interaction.user.id}`)
    logger.log(`Briefing ${form.id} of item ${c.item} in thread ${interaction.channelId}: answers sent from Discord`)
  }
  const said = result instanceof Error
    ? result instanceof OpenCodeError && isSessionNotFoundError(result.cause)
      ? '**Your answers did not reach the agent: this session no longer exists.**'
      : '**Your answers may not have reached the agent.** They are kept. Press Send again; the agent gets them only once.'
    : result === null ? refused(bot, version, answers)
      : has ? `${(has as Try).answers === answers ? 'The agent already has your answers.' : '**The agent has your first answers. What you changed since then was not sent.** Please write the change here.'}\n\n${NOTE}`
        : `Sent to the agent.\n\n${NOTE}`
  return ephemeral ? interaction.editReply({ content: said, components: [] }) : interaction.editReply({ content: said })
}

async function button(bot: Bot, interaction: ButtonInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(bot, interaction)
  const { form } = c.entry
  if (c.action === 'send') return sendAnswers(bot, interaction, c)
  if (c.action === 'step') return interaction.reply({ ...step(form, c.item, 0, c.draft.picks), flags: MessageFlags.Ephemeral })
  if (c.action === 'write') {
    const before = c.draft.picks[c.ask.id]
    const input = new TextInputBuilder().setCustomId('text').setLabel(clip(c.ask.free_hint ?? 'Your answer', 45)).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(BRIEFING_CAPS.answer)
    if (before && 'text' in before && before.text) input.setValue(before.text)
    return interaction.showModal(new ModalBuilder().setCustomId(`brief:note:${c.item}:${c.index}`).setTitle(clip(`${c.index + 1}. ${c.ask.title}`, 45)).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)))
  }
  if (c.action === 'skip') c.draft.picks[c.ask.id] = { skip: true }
  const last = askItems(form).length - 1
  const next = c.action === 'back' ? Math.max(0, c.index - 1) : c.action === 'skip' || c.action === 'next' ? Math.min(last, c.index + 1) : c.index
  return interaction.update(step(form, c.item, next, c.draft.picks))
}

async function chosen(bot: Bot, interaction: StringSelectMenuInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(bot, interaction)
  const kind = c.action === 'tick' || (c.action === 'pick' && c.ask.choices.length === 0) ? 'boxes' : 'choice'
  picked(c, interaction.values, kind)
  return c.action === 'pick' ? interaction.deferUpdate() : interaction.update(step(c.entry.form, c.item, c.index, c.draft.picks))
}

async function written(bot: Bot, interaction: ModalSubmitInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(bot, interaction)
  const text = interaction.fields.getTextInputValue('text').replace(/\r\n?/g, '\n').trim()
  change(c, { text: text || null })
  if (interaction.isFromMessage()) return interaction.update(step(c.entry.form, c.item, c.index, c.draft.picks))
  return interaction.reply({ content: 'Noted.', flags: MessageFlags.Ephemeral })
}

export const briefingRoutes: InteractionRoutes = { buttons: { 'brief:': button }, selects: { 'brief:': chosen }, modals: { 'brief:': written } }
