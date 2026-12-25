type Metadata = Record<string, unknown>
type HistoryMessage = { id: string; type: string; metadata?: Metadata }

const MAX_SESSIONS = 200

export function createStoredMetadata(history: (sessionID: string) => Promise<readonly HistoryMessage[]>) {
  const sessions = new Map<string, Map<string, Metadata | undefined>>()
  return async (sessionID: string, messageID: string): Promise<Metadata | undefined> => {
    const known = sessions.get(sessionID)
    if (known?.has(messageID)) return known.get(messageID)
    const messages = await history(sessionID).catch(() => null)
    if (!messages) return undefined
    const fresh = new Map(messages.flatMap((message) => (message.type === 'user' ? [[message.id, message.metadata] as const] : [])))
    if (!fresh.has(messageID)) fresh.set(messageID, undefined)
    sessions.delete(sessionID)
    sessions.set(sessionID, fresh)
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
    return fresh.get(messageID)
  }
}
