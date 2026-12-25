import { setTimeout as sleep } from 'node:timers/promises'
import { DefaultRestOptions, type RESTOptions } from 'discord.js'

type MakeRequest = RESTOptions['makeRequest']

function refused(error: unknown): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    if ('code' in e && e.code === 'ECONNREFUSED') return true
  }
  return false
}

export async function untilAccepted<T>(attempt: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    const result = await attempt().then((value) => ({ value }), (error: unknown) => ({ error }))
    if ('value' in result) return result.value
    if (!refused(result.error) || signal?.aborted) throw result.error
    const waited = await sleep(delay, undefined, { signal: signal ?? undefined }).then(() => true, () => false)
    if (!waited) throw result.error
  }
}

export function retryRefused(make: MakeRequest = DefaultRestOptions.makeRequest): MakeRequest {
  return (url, init) => untilAccepted(() => make(url, init), init.signal)
}
