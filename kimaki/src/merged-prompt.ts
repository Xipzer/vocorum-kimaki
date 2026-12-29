import { closedCode } from './apostrophes.ts'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import { resubmission, type Source, type Submission } from './queue-plan.ts'
import { discordMessageId } from './queue.ts'
import { smallPictureOf } from './remote-send.ts'
import { repliedLine } from './replied.ts'
import { sourceLine } from './session-links.ts'
import { attachmentsBlock, localTimestamp, senderThread, stripTurnContext, type PromptAttachment } from './system-prompt.ts'

export const OPENCODE_MAX_PROMPT_BYTES = 10 * 1024 * 1024
export const NO_CAPTION = '[Attachment without a caption]'

export const filesNamed = (files: readonly { name: string }[]): string => `(with ${files.map(({ name }) => name).join(', ')})`

type StoredPart = { id: string; home?: string; from: string; name: string; at: number; messageId?: string; start: number; end: number; files: PromptAttachment[]; agent?: true; script?: true; thread?: string; replied?: unknown }
type CarriedFile = { uri: string; name?: string; bytes: number }
export type PromptPart = Omit<StoredPart, 'start' | 'end'> & { text: string; carried: CarriedFile[] }
type Prompt = { id: string; time: { created: number }; payload: Source['payload'] }

export const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})

export const firstId = (id: string) => id.replace(/_f\d+$/, '')

export function storedParts(metadata: unknown): StoredPart[] | null {
  const { merged, corrects } = record(metadata)
  const parts = Array.isArray(merged) ? merged : corrects ? [corrects] : []
  return parts.length > 0 && parts.every((part) => typeof record(part)['end'] === 'number') ? (parts as StoredPart[]) : null
}

export function wordsSent(prompt: { id: string; text: string; metadata?: unknown }, id: string): string | null {
  if (firstId(prompt.id) === firstId(id)) return prompt.text
  const part = storedParts(prompt.metadata)?.find((one) => firstId(one.id) === firstId(id))
  return part ? prompt.text.slice(part.start, part.end) : null
}

export function promptParts(item: Prompt): PromptPart[] {
  const { text, metadata } = item.payload
  const files = (item.payload.files ?? []).map((file): CarriedFile => ({
    uri: file.source.type === 'uri' ? file.source.uri : `data:${file.mime};base64,${file.data}`, ...(file.name && { name: file.name }), bytes: file.data.length * 0.75,
  }))
  const stored = storedParts(metadata)
  if (stored) {
    const parts = stored.map(({ start, end, ...part }): PromptPart => ({ ...part, text: text.slice(start, end), carried: [] }))
    const open = parts.flatMap((part) => part.files.map((file) => ({ part, file })))
    for (const file of files) {
      const local = file.uri.startsWith('file:') ? fileURLToPath(file.uri) : null
      const byPath = open.findIndex((entry) => entry.file.path === local || smallPictureOf(entry.file.path) === local)
      const at = byPath < 0 ? open.findIndex((entry) => entry.file.name === file.name) : byPath
      const owner = at < 0 ? parts[0]! : open.splice(at, 1)[0]!.part
      owner.carried.push(file)
    }
    return parts
  }
  const discord = record(record(metadata)['discord'])
  const sender = record(metadata)['sender'] ? record(record(metadata)['sender']) : null
  const name = typeof discord['username'] === 'string' ? discord['username'] : 'someone'
  const kind = typeof sender?.['kind'] === 'string' ? sender['kind'] : sender ? 'agent' : 'person'
  const { fromThread, threadId: at } = senderThread(metadata)
  const thread = fromThread || at ? ` from thread${fromThread ? ` "${fromThread}"` : ''}${at ? ` ${at}` : ''}` : ''
  const messageId = typeof discord['messageId'] === 'string' ? discordMessageId(discord['messageId']) : null
  const here = sender?.['fromThreadId']
  return [{
    id: item.id, ...(typeof discord['home'] === 'string' && { home: discord['home'] }), from: kind === 'agent' ? `(${kind}${thread})` : `${name} (${kind}${thread})`, name, at: item.time.created, ...(messageId && { messageId }), ...(kind === 'agent' && !isQuestion(item) && { agent: true as const }), ...(sender?.['script'] === true && { script: true as const }), ...(typeof here === 'string' && here !== discord['threadId'] && { thread: here }), ...(discord['replied'] !== undefined && { replied: discord['replied'] }),
    files: Array.isArray(discord['attachments']) ? (discord['attachments'] as PromptAttachment[]) : [], text: stripTurnContext(text), carried: files,
  }]
}

export function personOf({ payload: { metadata } }: Source): unknown {
  const sender = record(metadata)['sender']
  return sender && record(sender)['clicked'] !== true ? null : (record(record(metadata)['discord'])['userId'] ?? null)
}

const isQuestion = (item: Pick<Source, 'payload'>) => typeof record(item.payload.metadata?.['sender'])['question'] === 'string'

export function mergeGroups(queued: readonly Source[]): Source[][] {
  const groups: { person: unknown; items: Source[] }[] = []
  for (const item of queued) {
    const person = personOf(item)
    const last = groups.at(-1)
    if (isQuestion(item) || !last || isQuestion(last.items[0]!) || (person !== null && last.person !== null && person !== last.person)) groups.push({ person, items: [item] })
    else {
      last.items.push(item)
      last.person ??= person
    }
  }
  return groups.map((group) => group.items)
}

export function mergedPrompt(sessionId: string, mergedId: string, taken: Source[], change = (parts: PromptPart[]) => parts, head?: (count: number) => string): Submission {
  const time = (ms: number) => new Date(ms).toISOString().slice(11, 16)
  let bytes = 0
  const parts = change(taken.flatMap(promptParts)).map((part) => {
    const carried = part.carried.filter((file) => (bytes += file.bytes) <= OPENCODE_MAX_PROMPT_BYTES)
    const left = new Set(part.carried.filter((file) => !carried.includes(file)).map((file) => file.name))
    return { ...part, carried, files: part.files.map((file) => (left.has(file.name) ? { ...file, inline: false } : file)) }
  })
  let text = head ? head(parts.length) : parts.length > 1 && parts.every((part) => part.agent) ? `${parts.length} messages from other agents. Answer who asks something:` : parts.length === 1 ? 'One queued message:' : `${parts.length} queued messages, merged into one at the person's request. Answer each of them:`
  const merged = parts.map(({ text: words, carried: _carried, ...part }, index): StoredPart => {
    const same = part.agent && part.from !== '(agent)' && parts[index - 1]?.from === part.from
    text += `\n\n--- ${index + 1} of ${parts.length}: ${same ? '(agent, the same)' : part.from} at ${time(part.at)} UTC${part.messageId && !part.agent ? `, message ${part.messageId}` : ''} ---\n${repliedLine(part.replied, localTimestamp)}`
    const start = text.length
    text += words
    const end = text.length
    if (part.files.length > 0) text += `\n${attachmentsBlock(part.files).trimEnd()}`
    return { ...part, start, end }
  })
  const newest = [...taken].reverse()
  const typed = newest.filter((item) => !item.payload.metadata?.['sender'])
  const person = typed.find((item) => personOf(item) !== null) ?? newest.find((item) => personOf(item) !== null) ?? typed[0] ?? newest[0]!
  const base = person.payload.metadata ?? {}
  const { voiceNote: _voiceNote, echo: _echo, messageId: _messageId, captionless: _captionless, talk: _talk, replied: _replied, ...discord } = record(base['discord'])
  const dismissedButtons = [...new Set(taken.flatMap((item) => {
    const buttons = record(item.payload.metadata?.['discord'])['dismissedButtons']
    return Array.isArray(buttons) ? (buttons as string[]) : []
  }))].slice(0, 10)
  const spoken = taken.flatMap((item) => (record(item.payload.metadata?.['discord'])['talk'] ? [record(record(item.payload.metadata?.['discord'])['talk'])] : []))
  const talk = spoken.length > 0 && { unheard: [...new Set(spoken.flatMap(({ unheard }) => (Array.isArray(unheard) ? (unheard as string[]) : [])))].slice(-8), ...(spoken.every(({ line }) => line === true) && { line: true }) }
  const homes = new Set(parts.map((part) => part.home))
  delete discord['mixed']
  const from = homes.size > 1 ? { mixed: true } : parts[0]?.home !== undefined && { home: parts[0].home }
  const echoParts = parts.map((part) => `**${part.name}** ${time(part.at)}: ${closedCode(part.text.trim())}${part.files.length ? `${/(?:`{3}|~{3})$/.test(closedCode(part.text.trim())) ? '\n' : ' '}${filesNamed(part.files)}` : ''}${part.thread ? `\n${sourceLine({ threadId: part.thread, machine: os.hostname() })}` : ''}`).join('\n')
  return {
    sessionID: sessionId, id: mergedId, text, delivery: 'queue', files: parts.flatMap((part) => part.carried.map(({ uri, name }) => ({ uri, ...(name && { name }) }))),
    metadata: {
      ...(base['discord'] && { discord: { ...discord, ...from, attachments: [], ...(dismissedButtons.length > 0 && { dismissedButtons }), ...(talk && { talk }), echo: parts.length === 1 ? 'Queued message' : `Merged ${parts.length} queued messages`, echoParts } }),
      ...(base['sender'] !== undefined && { sender: base['sender'] }),
      merged,
    },
  } as Submission
}

export const byItself = (part: Pick<StoredPart, 'agent' | 'script'>) => Boolean(part.agent || part.script)
const senders = (parts: readonly PromptPart[]) => {
  const [agents, scripts] = [parts.some((part) => part.agent), parts.some((part) => part.script)]
  return parts.length === 1 ? (agents ? 'A message from another agent' : 'A message from a script') : `${parts.length} messages from ${[agents && 'other agents', scripts && 'scripts'].filter(Boolean).join(' and ')}`
}

export function handedOver(sessionId: string, id: string | undefined, taken: Source[], stands = !id): Submission {
  const theirs = (parts: PromptPart[]) => parts.filter(byItself), sent = id ? theirs(taken.flatMap(promptParts)) : []
  const one = id ? mergedPrompt(sessionId, id, taken, theirs, () => `${senders(sent)}. Answer who asks something, then carry on:`) : resubmission(taken[0]!)
  const { discord, sender } = record(one.metadata)
  const { echo, talk: _talk, dismissedButtons: _dismissedButtons, ...rest } = record(discord)
  const from = id ? { sender: { kind: sent.some((part) => part.agent) ? 'agent' : 'terminal' } } : { sender }
  return { ...one, delivery: 'steer', metadata: { ...one.metadata, discord: { ...rest, ...(id && { echo }), ...(!sender && { username: 'CLI' }), added: true, ...(stands && { stands }) }, ...from } } as Submission
}
export const withoutAgents = (sessionId: string, id: string, taken: Source[]) => mergedPrompt(sessionId, id, taken, (parts) => parts.filter((part) => !byItself(part)))
