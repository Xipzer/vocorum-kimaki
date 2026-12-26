import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OpenCodeClient } from '@opencode/client'

import { commitsOf } from './commits.ts'
import { OpenCodeError } from './errors.ts'
import { loadFileEditEvents } from './file-edit-log.ts'
import { finalAnswer, renderMessage, sessionUsage, uploadsOf, usageLine, type Message } from './session-events.ts'
import { stripTurnContext } from './system-prompt.ts'
import { briefText, foundEnough, foundPlaces, olderText, BRIEF_CHARS, type Brief, type Exchange, type Uncut } from './thread-brief.ts'

const PAGE = 60
const LARGE_PAGE = 200
const LATELY = 4
const FILES = 5
const COMMITS = 3

type UserMessage = Extract<Message, { type: 'user' }>
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

function writerOf({ metadata }: UserMessage): string {
  const sender = record(record(metadata)['sender']), { kind, fromThread, clicked } = sender
  if (clicked === true || Object.keys(sender).length === 0) return `person ${String(record(record(metadata)['discord'])['username'] ?? '')}`.trim()
  if (kind === 'agent') return typeof fromThread === 'string' ? `agent of "${fromThread}"` : 'an agent, unknown which'
  return typeof kind === 'string' ? kind : 'terminal'
}

export function exchangesOf(messages: readonly Message[]): Exchange[] {
  const starts = messages.flatMap((message, index) => (message.type === 'user' ? [index] : []))
  return starts.map((start, index) => {
    const message = messages[start] as UserMessage, rest = messages.slice(start + 1, starts[index + 1])
    const text = finalAnswer(rest), uploads = uploadsOf(rest).trim(), said = rest.findLast((one) => one.type === 'assistant' && one.content.some((part) => part.type === 'text' && part.text.trim())), doing = rest.findLast((one) => one.type === 'assistant')
    return { id: message.id, at: new Date(message.time.created).toISOString(), by: writerOf(message), request: stripTurnContext(message.text), ...(text && said && { answer: { at: new Date(said.time.created).toISOString(), text, ...(uploads && { uploads }) } }), ...(!text && doing && { doing: renderMessage(doing, {}).replace(/^## .*\n+/, '') }) }
  })
}

async function newest(client: OpenCodeClient, sessionId: string, limit: number, enough: (messages: readonly Message[]) => boolean) {
  const pages: Message[][] = []
  let cursor: string | undefined
  do {
    const page = await client.message.list({ sessionID: sessionId, limit, ...(cursor ? { cursor } : { order: 'desc' as const }) })
    pages.unshift([...page.data].reverse())
    cursor = page.cursor.next ?? undefined
  } while (cursor && !enough(pages.flat()))
  return { messages: pages.flat(), more: Boolean(cursor) }
}

async function committed(dataDir: string, sessionId: string): Promise<string | null> {
  const { openDb } = await import('./db.ts')
  const opened = await openDb({ dataDir, migrate: false })
  if (opened instanceof Error) return null
  const made = await commitsOf(opened.db, sessionId, COMMITS)
  opened.close()
  if (made instanceof Error || made.length === 0) return null
  const named = await Promise.all(made.map(({ hash, directory }) => promisify(execFile)('git', ['log', '-1', '--no-walk', '--format=%h %s', hash], { cwd: directory, timeout: 5_000 }).then(({ stdout }) => stdout.trim().slice(0, 90), () => hash.slice(0, 9))))
  return `committed last: ${named.join('; ')}`
}

export async function readSessionBrief({ client, sessionId, dataDir, before, find, ...uncut }: Uncut & {
  client: OpenCodeClient; sessionId: string; dataDir: string; before?: string; find?: string
}): Promise<OpenCodeError | string> {
  const until = (messages: readonly Message[]) => {
    const exchanges = exchangesOf(messages), at = before ? exchanges.findIndex((one) => one.id === before) : exchanges.length
    if (find !== undefined) return foundEnough(exchanges, find)
    if (at < 0) return false
    const seen = exchanges.slice(0, at)
    return before ? seen.reduce((sum, one) => sum + one.request.length + (one.answer?.text.length ?? 0), 0) > BRIEF_CHARS : seen.some((one) => one.answer)
  }
  const read = await Promise.all([
    client.session.get({ sessionID: sessionId }), newest(client, sessionId, find !== undefined || before ? LARGE_PAGE : PAGE, until),
    client.session.active().then((active) => sessionId in active).catch(() => null),
    client.message.list({ sessionID: sessionId, limit: 5, order: 'asc' }).then(({ data }) => data.find((message) => message.type === 'user')).catch(() => undefined),
    loadFileEditEvents({ dataDir }),
    committed(dataDir, sessionId),
  ]).catch((cause) => new OpenCodeError({ operation: 'read the session', cause }))
  if (read instanceof Error) return read
  const [session, { messages, more }, working, first, edits, commits] = read
  const all = exchangesOf(messages), at = before ? all.findIndex((one) => one.id === before) : all.length
  if (at < 0) return new OpenCodeError({ operation: `find message ${before} in this session`, cause: new Error('--before takes the number a reading gave') })
  const lately = new Map<string, string>()
  for (const one of all.toReversed()) if (!lately.has(one.by) && lately.size < LATELY) lately.set(one.by, one.at)
  const files = new Map((edits instanceof Error ? [] : edits).flatMap((edit) => (edit.sessionId === sessionId ? [[edit.file, edit.at] as const] : [])))
  const edited = [...files].sort(([, a], [, b]) => b - a)
  const brief: Brief = {
    id: sessionId, exchanges: all.slice(0, at), more, working: working === true,
    head: [
      `# ${session.title} (${session.id})`,
      [
        `${working === null ? 'state unknown' : working ? 'working now' : 'idle'}, directory: ${session.location.directory}`,
        usageLine(sessionUsage(messages), Date.now()).trim(),
        `started by: ${session.parentID ? `the agent of session ${session.parentID}, as its helper` : first?.type === 'user' ? writerOf(first) : 'unknown'}`,
        `asked lately by: ${[...lately].map(([by, when]) => `${by} ${when.slice(5, 16)}Z`).join(', ') || 'nobody'}`,
        `edited last: ${edited.length > 0 ? `${edited.slice(0, FILES).map(([file]) => path.relative(session.location.directory, file).replace(/^(?:\.\.\/){2,}.*$/, file)).join(', ')}${edited.length > FILES ? ` and ${edited.length - FILES} more` : ''}` : 'nothing recorded'}; commits are not recorded`,
        commits,
      ].filter(Boolean).join('\n'),
    ],
  }
  return find !== undefined ? foundPlaces(brief, find) : before ? olderText(brief) : briefText(brief, uncut)
}
