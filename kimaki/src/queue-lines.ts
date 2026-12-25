import { actionsWith, journal, saveAction, withoutWaiting } from './delivery-store.ts'

const PREFIX = 'queue-line:'
export const QUEUE_KEY = 'queue:'
export const MERGED = 'Merged into one queued message'
export const NEWS = 'News, starts no run'
export const noLongerQueued = (content: string) => content.replace(/^-# Queued at position \d+\. .*$/m, '-# No longer queued')

export function createQueueLines(owner: { dataDir: string }) {
  const id = (threadId: string, key: string) => `${PREFIX}${threadId}:${key}`
  const save = (name: string, ids?: readonly string[]) => withoutWaiting(journal(owner), () => saveAction(owner, name, ids))
  return {
    keep: (threadId: string, key: string, ids: readonly string[]) => save(id(threadId, key), ids),
    forget: (threadId: string, key: string) => save(id(threadId, key)),
    of: (threadId: string) => new Map(actionsWith<string[]>(owner, `${PREFIX}${threadId}:`).map((row) => [row.id.slice(PREFIX.length + threadId.length + 1), row.value])),
    threads: () => [...new Set(actionsWith(owner, PREFIX).map((row) => row.id.slice(PREFIX.length).split(':')[0]!))],
  }
}
export type QueueLines = ReturnType<typeof createQueueLines>
