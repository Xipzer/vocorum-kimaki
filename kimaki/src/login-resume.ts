import { oc, type Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { loginFinished } from './login-finished.ts'
import { freeReceipt, holdReceipt, keepReceipt } from './mirror-choice.ts'
import { carryOn, resumeChoice } from './run-resume-press.ts'

const logger = createLogger('RESUME')

const SETTLE_MS = 2_000
const AT_MOST_MS = 24 * 3_600_000
const ROUND_MS = 61_000

export type LoginResume = { changed: () => void; stop: () => void }

export function createLoginResume(bot: Bot, { settleMs = SETTLE_MS, roundMs = ROUND_MS }: { settleMs?: number; roundMs?: number } = {}): LoginResume {
  const triedWith = new Map<string, Set<string>>()
  let timer: NodeJS.Timeout | undefined
  const stopped = () =>
    Object.entries(bot.store.getState().threads).flatMap(([threadId, view]) => {
      const waiting = !!view?.waiting && view.waiting.until - Date.now() > 2_000
      const failure = waiting ? view.waiting : view?.failure
      const sessionId = bot.store.getState().roots[threadId]
      const channel = bot.discord.channels.cache.get(threadId)
      if (!sessionId || !channel || (channel.isThread() && channel.archived) || (view.turn && !waiting) || failure?.cause !== 'login' || !failure.model || Date.now() - parseInt(failure.attempt, 36) > AT_MOST_MS) return []
      return [{ sessionId, failure, waiting, provider: failure.model.split('/')[0]! }]
    })
  const after = (ms: number, again: boolean) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void goOn(again).catch((error: Error) => logger.warn('stopped runs were not resumed', error))
    }, ms)
    timer.unref()
  }
  const goOn = async (again: boolean) => {
    let old = false
    if (stopped().length === 0) return
    const credentials = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (credentials instanceof Error) return logger.warn('stopped runs were not looked at', credentials)
    for (const provider of new Set(stopped().map((run) => run.provider))) {
      const login = credentials.find((credential) => credential.integrationID === provider && credential.active)
      if (!login) continue
      if (login.value.type === 'oauth') {
        const { finished, asked } = await loginFinished(bot, login.id)
        if (finished && !asked) old = true
        if (finished) continue
      }
      const token = `${login.id} ${login.value.type === 'oauth' ? login.value.expires : ''}`
      for (const { sessionId, failure, waiting } of stopped().filter((run) => run.provider === provider && !triedWith.get(run.sessionId)?.has(token))) {
        const choice = resumeChoice(sessionId, failure.attempt)
        if (!holdReceipt(bot, choice).chosen) continue
        const tried = triedWith.get(sessionId) ?? new Set()
        triedWith.set(sessionId, tried.add(token))
        const went = await carryOn(bot, { sessionId, failure, waiting, by: 'Kimaki, now that the login works' })
        if (went instanceof Error) {
          logger.warn(`resume of ${sessionId}`, went)
          tried.delete(token)
          freeReceipt(bot, choice)
        } else keepReceipt(bot, choice)
      }
    }
    if (old && !again && timer === undefined) after(roundMs, true)
  }
  return {
    changed: () => after(settleMs, false),
    stop: () => clearTimeout(timer),
  }
}
