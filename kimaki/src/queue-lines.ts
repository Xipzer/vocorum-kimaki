import type { Bot } from './bot.ts'
import type { AgentPrompt } from './thread-reducer.ts'
import { action, actionsWith, journal, saveAction, withoutWaiting } from './delivery-store.ts'

const PREFIX = 'queue-line:'
export const QUEUE_KEY = 'queue:'
export const ASK_KEY = 'agent:'
export const HELD = 'held:'
export const isKept = (key: string) => key.startsWith(QUEUE_KEY) || key.startsWith(ASK_KEY)
export const REMOVED = 'Removed from queue'
export const MERGED = 'Merged into one queued message'
export const readAt = (ms: number) => `Read <t:${Math.floor(ms / 1000)}:t>`
export const wasRead = (status: string) => /^Read <t:\d+:t>$/.test(status)
export const STILL = 'Still queued, see below'
export const NEWS = 'News, starts no run'
export const isLine = (content: string) => /^-# Queued at position \d+\. /m.test(content)
export const noLongerQueued = (content: string) => content.replace(/^-# Queued at position \d+\. .*$/m, '-# No longer queued')

export function createQueueLines(owner: { dataDir: string }) {
  const id = (threadId: string, key: string) => `${PREFIX}${threadId}:${key}`
  const save = (name: string, ids?: readonly string[]) => withoutWaiting(journal(owner), () => saveAction(owner, name, ids))
  return {
    keep(threadId: string, key: string, ids: readonly string[]) {
      save(id(threadId, key), ids)
      if (key.startsWith(ASK_KEY) && ids.some(Boolean)) save(`${HELD}${threadId}:${key.slice(ASK_KEY.length)}`)
    },
    forget: (threadId: string, key: string) => save(id(threadId, key)),
    of: (threadId: string) => new Map(actionsWith<string[]>(owner, `${PREFIX}${threadId}:`).map((row) => [row.id.slice(PREFIX.length + threadId.length + 1), row.value])),
    asked: () => actionsWith(owner, PREFIX).flatMap((row) => { const [threadId = '', kind, ask = ''] = row.id.slice(PREFIX.length).split(':'); return `${kind}:` === ASK_KEY ? [{ threadId, id: ask }] : [] }),
    threads: () => [...new Set(actionsWith(owner, PREFIX).map((row) => row.id.slice(PREFIX.length).split(':')).flatMap(([threadId, kind]) => (`${kind}:` === QUEUE_KEY ? [threadId!] : [])))],
  }
}
export type QueueLines = ReturnType<typeof createQueueLines>

export function askedBefore(bot: Pick<Bot, 'dataDir'>, threadId: string): AgentPrompt[] {
  return [...createQueueLines(bot).of(threadId)].flatMap(([key, ids]) => {
    const prompt = key.startsWith(ASK_KEY) && ids.some(Boolean) ? action<AgentPrompt | 'answered'>(bot, `buttons:${threadId}:${key.slice(ASK_KEY.length)}`) : undefined
    return typeof prompt === 'object' && prompt.buttons ? [prompt] : []
  })
}
