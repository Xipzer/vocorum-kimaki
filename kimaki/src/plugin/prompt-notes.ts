export const NOTES_KEY = 'kimakiNotes'

export type Note = { head: string; text: string }

export function readNotes(metadata: Readonly<Record<string, unknown>> | undefined): Note[] {
  const notes = metadata?.[NOTES_KEY]
  if (!Array.isArray(notes)) return []
  return notes.flatMap((note: unknown) => {
    const head: unknown = Object(note)['head']
    const text: unknown = Object(note)['text']
    return typeof head === 'string' && typeof text === 'string' ? [{ head, text }] : []
  })
}

export function untoldNotes(messages: ReadonlyArray<{ texts: readonly string[]; notes: readonly Note[] }>): string[][] {
  const heads = new Set(messages.flatMap((message) => message.notes.map((note) => note.head)))
  const told = new Map<string, string>()
  return messages.map(({ texts, notes }) => {
    const untold = notes.filter((note) => told.get(note.head) !== note.text).map((note) => note.text)
    for (const text of [...untold, ...texts]) {
      for (const head of heads) if (text.startsWith(head)) told.set(head, text)
    }
    return untold
  })
}
