import fs from 'node:fs/promises'
import path from 'node:path'

const PATIENCE_MS = 2_000

export async function noteFromBot({ route, dataDir, lockPort, body, patienceMs = PATIENCE_MS }: { route: string; dataDir: unknown; lockPort: unknown; body: object; patienceMs?: number }): Promise<string | null> {
  if (typeof dataDir !== 'string' || typeof lockPort !== 'number') return null
  const token = await fs.readFile(path.join(dataDir, 'lock-token'), 'utf8').catch(() => null)
  if (!token) return null
  const response = await fetch(`http://127.0.0.1:${lockPort}/kimaki/${route}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(patienceMs),
    headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null)
  const note: unknown = response?.ok ? Object(await response.json().catch(() => null))['note'] : null
  return typeof note === 'string' ? note : null
}
