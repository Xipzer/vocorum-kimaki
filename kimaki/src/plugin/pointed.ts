import { bareNumbers, threadRefs } from '../thread-refs.ts'
import { noteFromBot } from './bot-call.ts'
import type { Note } from './prompt-notes.ts'

export const POINTED_HEAD = '[Threads the user points at'

export async function pointedNotes({ sessionId, dataDir, lockPort, text, metadata }: { sessionId: string; dataDir: unknown; lockPort: unknown; text: string; metadata: Readonly<Record<string, unknown>> | undefined }): Promise<Note[]> {
  if (!metadata?.['discord'] || metadata['sender'] || (threadRefs(text).length === 0 && bareNumbers(text).length === 0)) return []
  const note = await noteFromBot({ route: 'thread.pointed', dataDir, lockPort, body: { sessionId, text, metadata }, patienceMs: 4_000 })
  return note === null ? [] : [{ head: POINTED_HEAD, text: note }]
}
