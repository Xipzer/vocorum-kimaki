import dns from 'node:dns'
import net from 'node:net'

type Address = { address: string; family: number }
type RealLookup = (hostname: string, options: { all: true; family?: number; hints?: number }) => Promise<Address[]>

const FRESH_MS = 60_000
const STALE_MS = 24 * 3_600_000
const PATIENCE_MS = 2_500

export function createCachedLookup({
  lookup,
  now = Date.now,
  patienceMs = PATIENCE_MS,
  onStale = () => undefined,
}: {
  lookup: RealLookup
  now?: () => number
  patienceMs?: number
  onStale?: (hostname: string, why: string) => void
}) {
  const answers = new Map<string, { at: number; addresses: Address[] }>()
  const asking = new Map<string, Promise<Address[]>>()

  return async function resolve(hostname: string, options: { family?: number; hints?: number } = {}): Promise<Address[]> {
    const key = `${hostname.toLowerCase()} ${options.family ?? 0} ${options.hints ?? 0}`
    const known = answers.get(key)
    if (known && now() - known.at < FRESH_MS) return known.addresses
    let running = asking.get(key)
    if (!running) {
      running = lookup(hostname, { all: true, ...(options.family && { family: options.family }), ...(options.hints && { hints: options.hints }) })
        .then((addresses) => {
          if (addresses.length > 0) answers.set(key, { at: now(), addresses })
          return addresses
        })
        .finally(() => asking.delete(key))
      asking.set(key, running)
      running.catch(() => undefined)
    }
    if (!known || now() - known.at > STALE_MS) return running
    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<'slow'>((settle) => { timer = setTimeout(() => settle('slow'), patienceMs) })
    const result = await Promise.race([running.catch((error: Error) => error), slow])
    clearTimeout(timer)
    if (result === 'slow' || result instanceof Error || result.length === 0) {
      onStale(hostname, result === 'slow' ? `no answer in ${patienceMs} ms` : result instanceof Error ? result.message : 'an empty answer')
      return known.addresses
    }
    return result
  }
}

const BACKUP_AFTER_MS = 1_500

export function backupServers(setting: string | undefined): string[] {
  return (setting ?? '').split(',').map((part) => part.trim()).filter((part) => net.isIP(part))
}

const isPublicName = (hostname: string) => hostname.includes('.') && !/\.(ts\.net|local|localhost|lan|internal|home\.arpa|arpa)\.?$/i.test(hostname)

export function withBackup(
  system: RealLookup,
  backup: ((hostname: string, family: number | undefined) => Promise<Address[]>) | null,
  { afterMs = BACKUP_AFTER_MS, onBackup = () => undefined }: { afterMs?: number; onBackup?: (hostname: string) => void } = {},
): RealLookup {
  if (!backup) return system
  return (hostname, options) => {
    const first = system(hostname, options)
    if (!isPublicName(hostname)) return first
    return new Promise<Address[]>((settle, reject) => {
      let done = false
      let failures = 0
      const fail = (error: unknown) => {
        if (++failures === 2 && !done) reject(error)
      }
      const take = (addresses: Address[]) => {
        if (done) return
        if (addresses.length === 0) return fail(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }))
        done = true
        clearTimeout(timer)
        settle(addresses)
      }
      const ask = () => {
        if (done || asked) return
        asked = true
        onBackup(hostname)
        backup(hostname, options.family).then(take, fail)
      }
      let asked = false
      const timer = setTimeout(ask, afterMs)
      timer.unref?.()
      first.then(take, (error: unknown) => {
        fail(error)
        clearTimeout(timer)
        ask()
      })
    })
  }
}

function publicResolver(servers: readonly string[]) {
  if (servers.length === 0) return null
  const resolver = new dns.promises.Resolver({ timeout: 2_000, tries: 1 })
  resolver.setServers([...servers])
  return async (hostname: string, family: number | undefined): Promise<Address[]> => {
    const want = (kind: 4 | 6) => (kind === 4 ? resolver.resolve4(hostname) : resolver.resolve6(hostname)).then((addresses) => addresses.map((address) => ({ address, family: kind })), () => [] as Address[])
    const found = family === 4 || family === 6 ? await want(family) : (await Promise.all([want(4), want(6)])).flat()
    return found
  }
}

let installed = false

export function installDnsCache({ log }: { log: (line: string) => void }): void {
  if (installed) return
  installed = true
  const original = dns.lookup
  const said = new Map<string, number>()
  const servers = backupServers(process.env['KIMAKI_BACKUP_DNS'])
  const told = new Map<string, number>()
  const system: RealLookup = (hostname, options) => new Promise((settle, reject) => original(hostname, options, (error, addresses) => (error ? reject(error) : settle(addresses))))
  const resolve = createCachedLookup({
    lookup: withBackup(system, publicResolver(servers), {
      onBackup: (hostname) => {
        if (Date.now() - (told.get(hostname) ?? 0) < 60_000) return
        told.set(hostname, Date.now())
        log(`the resolver was slow for ${hostname}: asking the backup resolver (${servers.join(', ')})`)
      },
    }),
    onStale: (hostname, why) => {
      if (Date.now() - (said.get(hostname) ?? 0) < 60_000) return
      said.set(hostname, Date.now())
      log(`the resolver did not answer for ${hostname} (${why}): using its last known addresses`)
    },
  })
  type Callback = (error: NodeJS.ErrnoException | null, address?: string | Address[], family?: number) => void
  const patched = (hostname: string, second?: unknown, third?: unknown) => {
    const callback = (typeof second === 'function' ? second : third) as Callback
    const options: dns.LookupOptions = typeof second === 'number' ? { family: second } : typeof second === 'object' && second !== null ? (second as dns.LookupOptions) : {}
    if (!hostname || net.isIP(hostname)) return (original as (...args: unknown[]) => unknown)(hostname, second, third)
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : typeof options.family === 'number' ? options.family : 0
    resolve(hostname, { ...(family && { family }), ...(options.hints && { hints: options.hints }) }).then(
      (addresses) => {
        if (options.all) return callback(null, addresses)
        const first = addresses[0]
        if (!first) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }))
        callback(null, first.address, first.family)
      },
      (error: NodeJS.ErrnoException) => callback(error),
    )
    return {}
  }
  ;(dns as { lookup: unknown }).lookup = Object.assign(patched, { __promisify__: dns.lookup.__promisify__ })
}
