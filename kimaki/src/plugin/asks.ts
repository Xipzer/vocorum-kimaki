import { noteFromBot } from './bot-call.ts'
import type { Note } from './prompt-notes.ts'

export const ASKS_HEAD = '[Asks of the person'

export async function askNotes({ sessionId, dataDir, lockPort, text, metadata }: { sessionId: string; dataDir: unknown; lockPort: unknown; text: string; metadata: unknown }): Promise<Note[]> {
  const note = await noteFromBot({ route: 'ask.arrive', dataDir, lockPort, body: { sessionId, text, metadata: metadata ?? {} } })
  return note === null ? [] : [{ head: ASKS_HEAD, text: note }]
}
