import { oc, type Bot } from './bot.ts'
import type { Obligation } from './delivery.ts'
import { action, actionsWith, saveAction } from './delivery-store.ts'
import { ConfigError } from './errors.ts'
import { hubJson, hubRequest, hubSender, transient } from './hub-sender.ts'
import { callBot } from './lock-server.ts'
import type { SendInput } from './lock-routes.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'
import { parseRemoteResult, type RemoteResult } from './remote-send.ts'
import { linkRemote } from './session-links.ts'

const logger = createLogger('RELAY')

const TAKEN = 'relay-in:'
const WAITING = 'relay-out:'
const ASK_MS = 30_000
const DAY_MS = 24 * 60 * 60_000
const WORDS_MS = 5 * 60_000


type Taken = { channelId: string; obligation: Obligation; started?: true }

export function takenBefore(bot: Bot): Array<{ messageId: string } & Taken> {
  return actionsWith<Taken>(bot, TAKEN).map(({ id, value }) => ({ messageId: id.slice(TAKEN.length), ...value }))
}

export function forgetTaken(bot: Bot, messageId: string) {
  saveAction(bot, `${TAKEN}${messageId}`)
}

function claim(bot: Bot, { messageId, channelId, obligation }: { messageId: string; channelId: string; obligation: Obligation }): Promise<boolean> {
  const { id, revision } = obligation
  return new Promise((resolve) => hubSender(bot).submit(`relay ${id}`, { send: async () => {
    const response = await hubJson(bot.token, `${bot.hubGateway}/hub/delivery/${encodeURIComponent(id)}/ack`, { messageId, threadId: channelId, sessionId: null, revision, outcome: 'accepted' }, 'POST')
    if (transient(response.status)) return false
    resolve(response.ok)
    return true
  } }))
}

export async function takeRelay<T>(bot: Bot, owed: { messageId: string; channelId: string; obligation: Obligation }, start: (cutOff: boolean) => Promise<T>): Promise<T | null> {
  const key = `${TAKEN}${owed.messageId}`
  const { messageId, channelId, obligation } = owed
  const before = action<Taken>(bot, key)
  if (!before) saveAction(bot, key, { channelId, obligation } satisfies Taken)
  if (!before?.started && !(await claim(bot, owed))) {
    logger.log(`message ${messageId} from another machine is over or was taken back: not started`)
    saveAction(bot, key)
    return null
  }
  saveAction(bot, key, { channelId, obligation, started: true } satisfies Taken)
  return start(before?.started === true)
}


type Standing = { state: 'committed' | 'accepted' | 'failed'; machine: string; online: boolean; reason?: string }
type Waiting = { channelId: string; requestId: string; machine: string | null; sessionId: string | null; at: number; words: string; answeredAt?: number; untoldSince?: number }

export async function standingOf(bot: Pick<Bot, 'hubGateway' | 'token'>, messageId: string): Promise<Standing | null | undefined> {
  if (!bot.hubGateway) return null
  const response = await hubRequest(bot.token, `${bot.hubGateway}/hub/relays/${messageId}`).catch(() => undefined)
  if (response?.status === 404) return null
  return response?.ok ? (await response.json().catch(() => undefined)) as Standing | undefined : undefined
}

export async function takeBack({ hub, token, messageId }: { hub: string; token: string; messageId: string }): Promise<boolean> {
  const response = await hubJson(token, `${hub}/hub/relays/${messageId}/withdraw`, {}, 'POST').catch(() => null)
  if (response?.status === 404) return true
  return response?.ok === true && ((await response.json().catch(() => null)) as Standing | null)?.state === 'failed'
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

export function createRemoteWaits({ askMs = ASK_MS, now = Date.now }: { askMs?: number; now?: () => number } = {}) {
  let asking = false

  async function wordsOf(bot: Bot, messageId: string, entry: Waiting): Promise<ConfigError | RemoteResult | null> {
    const channel = await bot.discord.channels.fetch(entry.channelId).catch(() => null)
    if (!channel?.isTextBased()) return null
    const after = await channel.messages.fetch({ after: messageId, limit: 100, cache: false }).catch(() => null)
    for (const message of after?.values() ?? []) {
      const result = message.author.id === bot.discord.user?.id ? parseRemoteResult({ footer: message.embeds[0]?.footer?.text, requestId: entry.requestId }) : null
      if (result) return result
    }
    return null
  }

  async function outcome(bot: Bot, messageId: string, entry: Waiting): Promise<{ text: string; quiet: boolean } | null> {
    const standing = await standingOf(bot, messageId)
    const machine = standing?.machine ?? entry.machine ?? 'the other machine'
    const where = `Your message to <#${entry.channelId}>, which waited for ${machine},`
    const back = (why: string) => ({ quiet: false, text: `${where} ${why} It began:\n> ${cut(entry.words.replace(/\s+/g, ' ').trim(), 300)}` })
    if (standing === undefined || standing?.state === 'committed') return null
    const words = standing?.state === 'failed' ? null : await wordsOf(bot, messageId, entry)
    if (standing === null && !words) {
      if (!entry.machine) return back('was not taken: no Kimaki bot answered for it. Look there before you send it again.')
      return now() - entry.at < DAY_MS ? null : back('is not known to Vocorum any more. Look there before you send it again.')
    }
    if (standing?.state === 'failed') {
      if (standing.reason === 'withdrawn') return { quiet: true, text: `${where} was taken back.` }
      return standing.reason === 'expired'
        ? back(`waited a day and comes back to you: ${machine} did not take it, and nobody will start it now. Decide whether it still holds, then send it again or leave it.`)
        : back(`was not taken: ${standing.reason ?? 'no reason given'}. Nobody will start it.`)
    }
    if (words instanceof Error) return back(`arrived, and ${machine} could not start it: ${words.message}.`)
    if (words) {
      if (entry.sessionId) await linkRemote(bot, { sessionId: entry.sessionId, remote: words })
      return { quiet: true, text: `${where} has arrived: thread <#${words.threadId}>${words.sessionId ? `, session ${words.sessionId}` : ''}.` }
    }
    if (!entry.answeredAt) saveAction(bot, `${WAITING}${messageId}`, { ...entry, answeredAt: now() } satisfies Waiting)
    return now() - (entry.answeredAt ?? now()) < WORDS_MS ? null : { quiet: true, text: `${where} has arrived. ${machine} did not say what became of it.` }
  }

  async function tell(bot: Bot, sessionId: string, { text, quiet }: { text: string; quiet: boolean }): Promise<Error | unknown> {
    if (quiet) return oc(bot, 'session.synthetic', (client) => client.session.synthetic({ sessionID: sessionId, text: `<relay>${text}</relay>`, description: 'A message to another machine arrived', metadata: { source: 'kimaki-relay' }, resume: false }))
    return send(bot, { sessionId, prompt: `${text}\nqueue` }, { localOnly: true, username: 'Kimaki' })
  }

  async function ask(bot: Bot) {
    if (asking) return
    asking = true
    try {
      for (const { id, value } of actionsWith<Waiting>(bot, WAITING)) {
        const news = await outcome(bot, id.slice(WAITING.length), value)
        if (!news) continue
        logger.log(news.text.split('\n')[0]!)
        const told = value.sessionId ? await tell(bot, value.sessionId, news) : null
        if (told instanceof Error) {
          const untoldSince = value.untoldSince ?? now()
          if (!value.untoldSince) logger.warn(`session ${value.sessionId} not told of its message yet`, told)
          if (now() - untoldSince < DAY_MS) { saveAction(bot, id, { ...value, untoldSince } satisfies Waiting); continue }
        }
        saveAction(bot, id)
      }
    } finally {
      asking = false
    }
  }

  return {
    ask,
    keep(bot: Bot, messageId: string, { taken, ...entry }: Omit<Waiting, 'at'> & { taken: boolean }): RemoteResult {
      saveAction(bot, `${WAITING}${messageId}`, { ...entry, at: now() } satisfies Waiting)
      const machine = entry.machine ?? 'the other machine'
      return { threadId: entry.channelId, sessionId: null, waiting: {
        machine, messageId,
        note: `${!entry.machine ? 'Vocorum does not answer right now, so it is not known yet whether the message was taken.' : taken ? `${machine} has the message and is still starting it.` : `${machine} is off or does not answer. The message waits for it on Vocorum, a day at most, and starts when it is back.`} Do not send it again: ${entry.sessionId ? 'you are told here when it arrived, or that it came back to you.' : 'Kimaki logs what becomes of it.'}`,
      } }
    },
    start(bot: Bot): () => void {
      if (!bot.hubGateway) return () => undefined
      const run = () => void ask(bot).catch((error: Error) => logger.warn('messages to other machines not asked after', error))
      run()
      const timer = setInterval(run, askMs)
      timer.unref()
      return () => clearInterval(timer)
    },
  }
}

export type RemoteWaits = ReturnType<typeof createRemoteWaits>


export async function sendOverHub(bot: Bot, input: SendInput, { anywhere = false } = {}): Promise<Error | RemoteResult | null> {
  const id = input.threadId ?? input.channelId
  if (bot.hubGateway || !id) return null
  for (const dataDir of bot.peerDataDirs) {
    const known = await callBot({ dataDir, route: 'send.reaches', input: { id } })
    if (known instanceof Error || !(known.data.reaches || (anywhere && input.threadId && known.data.writes))) continue
    const sent = await callBot({ dataDir, route: 'send', input, signal: AbortSignal.timeout(25 * 60_000) })
    return sent instanceof Error ? sent : (sent.data as RemoteResult)
  }
  return null
}
