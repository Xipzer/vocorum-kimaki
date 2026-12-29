import { setTimeout as sleep } from 'node:timers/promises'

import { oc, type Bot } from './bot.ts'
import { addressIn, loginAccount, staysOnLogin } from './login-account.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('LOGINS')

const FIRST_MS = 30_000
const EVERY_MS = 4 * 60_000
const RETRY_MS = 10_000
const RETRIES = 3

export type Login = { integration: string; label: string; state: 'ok' | 'dead' | 'unreachable'; error?: string; id?: string; active?: boolean; ends?: number; estimated?: true; account?: string }

const whose = (login: Login) => login.account ?? addressIn(login.label)?.toLowerCase()
const sameAccount = (a: Login, b: Login) => a.integration === b.integration && whose(a) !== undefined && whose(a) === whose(b)
const keyOf = (login: Login) => login.id ?? `${login.integration}/${login.label}`

export const replaced = (logins: readonly Login[]) =>
  logins.filter((login) => login.id && !login.active && login.state === 'dead' && /invalid_grant/.test(login.error ?? '') && logins.some((other) => other.state === 'ok' && sameAccount(other, login)))

const states = new Map<string, Map<string, Login>>()
export const loginKnown = (dataDir: string, id: string): Login | undefined => states.get(dataDir)?.get(id)

export function startLoginKeepalive(bot: Bot, { firstMs = FIRST_MS, everyMs = EVERY_MS, retryMs = RETRY_MS }: { firstMs?: number; everyMs?: number; retryMs?: number } = {}): () => void {
  const known = new Map<string, Login>()
  states.set(bot.dataDir, known)
  let unavailable = false
  let told = ''
  let stopped = false
  const call = () => oc(bot, 'logins keepalive', (client) => client.rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location: { directory: bot.dataDir }, input: { bot: bot.dataDir, stay: staysOnLogin() } }))
  const round = async () => {
    let result = await call()
    for (let attempt = 0; result instanceof Error && attempt < RETRIES && !stopped; attempt++) {
      await sleep(retryMs, undefined, { ref: false })
      result = await call()
    }
    if (stopped) return
    if (result instanceof Error) {
      if (!unavailable) logger.warn('login keepalive is not available yet', result)
      unavailable = true
      return
    }
    unavailable = false
    if (Array.isArray(result.output?.back)) {
      const back = (result.output.back as Array<{ integration: string; why: string }>).map(({ integration, why }) => `${integration} (${why})`).join(', ')
      if (back !== told) logger.log(back ? `saved logins are renewed only when used: ${back}` : 'saved logins are renewed in the background')
      told = back
    }
    const logins: Login[] = Array.isArray(result.output?.logins) ? result.output.logins : []
    for (const key of [...known.keys()]) if (!logins.some((login) => keyOf(login) === key)) known.delete(key)
    for (const login of logins) {
      const key = keyOf(login)
      const before = known.get(key)?.state
      known.set(key, login)
      if (before === login.state) continue
      if (login.state === 'dead') logger.warn(`the ${login.integration} login "${login.label}" can no longer renew and needs a new sign-in: ${login.error ?? ''}`)
      else if (login.state === 'unreachable') logger.warn(`the ${login.integration} login "${login.label}" could not be renewed right now: ${login.error ?? ''}`)
      else if (before) logger.log(`the ${login.integration} login "${login.label}" works again`)
    }
    const saved = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (saved instanceof Error || stopped) return
    const accounts = new Map(saved.map((credential) => [credential.id as string, loginAccount(credential)]))
    const own = logins.map((login): Login => ({ ...login, account: login.id && accounts.get(login.id) }))
    const spent = (id: string) => saved.some((c) => c.id === id && !c.active && c.value.type === 'oauth' && c.value.expires <= Date.now())
    for (const login of replaced(own).filter((login) => spent(login.id!))) {
      const gone = await oc(bot, 'credential.remove', (client) => client.credential.remove({ credentialID: login.id! }))
      if (gone instanceof Error) logger.warn(`the ended ${login.integration} login "${login.label}" was not removed`, gone)
      else logger.log(`the ended ${login.integration} login "${login.label}" is removed: its account is signed in again`)
    }
  }
  const first = setTimeout(() => void round(), firstMs)
  const timer = setInterval(() => void round(), everyMs)
  first.unref()
  timer.unref()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(timer)
  }
}
