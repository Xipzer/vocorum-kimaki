import { setTimeout as sleep } from 'node:timers/promises'

export type LocationLists<T> = (directory: string) => Promise<Error | T[]>

export function createLocationLists<T>(
  load: (directory: string) => Promise<Error | T[]>,
  { machineWide = false, patienceMs = 1_500, firstMs = 2_500, retryMs = 250 }: { machineWide?: boolean; patienceMs?: number; firstMs?: number; retryMs?: number } = {},
): LocationLists<T> {
  const known = new Map<string, T[]>()
  let newest: T[] | null = null
  const keep = (directory: string, list: Error | T[]) => {
    if (!(list instanceof Error) && list.length > 0) {
      known.set(directory, list)
      newest = list
    }
    return list
  }
  return async (directory) => {
    const fresh = load(directory).then((list) => keep(directory, list))
    const kept = known.get(directory) ?? (machineWide ? newest : null)
    if (kept) {
      const quick = await Promise.race([fresh, sleep(patienceMs, null)])
      return quick && !(quick instanceof Error) && quick.length > 0 ? quick : kept
    }
    const deadline = Date.now() + firstMs
    let list = await fresh
    while ((list instanceof Error || list.length === 0) && Date.now() + retryMs < deadline) {
      await sleep(retryMs)
      list = keep(directory, await load(directory))
    }
    return list
  }
}
