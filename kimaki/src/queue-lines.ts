import { actionsWith, journal, saveAction, withoutWaiting } from './delivery-store.ts'

const PREFIX = 'queue-line:'
export const QUEUE_KEY = 'queue:'
export const ASK_KEY = 'agent:'
export const isKept = (key: string) => key.startsWith(QUEUE_KEY) || key.startsWith(ASK_KEY)
export const REMOVED = 'Removed from queue'
export const MERGED = 'Merged into one queued message'
export const readAt = (ms: number) => `Read <t:${Math.floor(ms / 1000)}:t>`
export const wasRead = (status: string) => /^Read <t:\d+:t>$/.test(status)
export const STILL = 'Still queued, see below'
export const NEWS = 'News, starts no run'
export const noLongerQueued = (content: string) => content.replace(/^-# Queued at position \d+\. .*$/m, '-# No longer queued')

export function createQueueLines(owner: { dataDir: string }) {
  const id = (threadId: string, key: string) => `${PREFIX}${threadId}:${key}`
  const save = (name: string, ids?: readonly string[]) => withoutWaiting(journal(owner), () => saveAction(owner, name, ids))
  return {
    keep: (threadId: string, key: string, ids: readonly string[]) => save(id(threadId, key), ids),
    forget: (threadId: string, key: string) => save(id(threadId, key)),
    of: (threadId: string) => new Map(actionsWith<string[]>(owner, `${PREFIX}${threadId}:`).map((row) => [row.id.slice(PREFIX.length + threadId.length + 1), row.value])),
    threads: () => [...new Set(actionsWith(owner, PREFIX).map((row) => row.id.slice(PREFIX.length).split(':')).flatMap(([threadId, kind]) => (`${kind}:` === QUEUE_KEY ? [threadId!] : [])))],
  }
}
export type QueueLines = ReturnType<typeof createQueueLines>
