import { setTimeout as sleep } from 'node:timers/promises'

import { oc, type Bot } from './bot.ts'
import { actionsWith, journal, saveAction, withoutWaiting } from './delivery-store.ts'
import { createLogger } from './logger.ts'
import type { ThreadEvent } from './thread-reducer.ts'

const logger = createLogger('LOST')
const PREFIX = 'background-job:'
const DAY_MS = 24 * 60 * 60_000
const LOOKS_MS = [3_000, 15_000, 60_000]

const ENDED_WITH_IT = /cancelled because the server restarted/i
const WORD = 'OpenCode was started anew, and what you had running in the background ended with it: see the cancelled results above. Look how far each one came, start again what you still need, then carry on.'

export function createLostCommands(owner: { dataDir: string }, { looksMs = LOOKS_MS }: { looksMs?: readonly number[] } = {}) {
  let running = new Set<string>()
  let looking: AbortController | undefined
  const save = (id: string, sessionId?: string) => withoutWaiting(journal(owner), () => saveAction(owner, `${PREFIX}${id}`, sessionId))
  const kept = () => actionsWith<string>(owner, PREFIX).map(({ id, value }) => ({ id: id.slice(PREFIX.length), sessionId: value }))

  async function look(bot: Bot, last: boolean) {
    if (kept().every(({ id }) => running.has(id))) return
    const active = await oc(bot, 'session.active', (client) => client.session.active())
    if (active instanceof Error) return logger.warn('commands that ended with OpenCode not looked for', active)
    const lost = kept().filter(({ id }) => !running.has(id) && !(id in active))
    const { roots, btws } = bot.store.getState()
    const own = new Set([...Object.values(roots), ...Object.keys(btws)])
    for (const sessionId of new Set(lost.map((job) => job.sessionId))) {
      const forget = () => lost.filter((job) => job.sessionId === sessionId).forEach(({ id }) => save(id))
      if (sessionId in active || !own.has(sessionId)) { forget(); continue }
      const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: sessionId }))
      if (inbox instanceof Error) { logger.warn(`session ${sessionId}: its inbox was not read`, inbox); continue }
      const notes = inbox.flatMap((item) => (item.type === 'synthetic' && item.payload.metadata?.['state'] === 'cancelled' && ENDED_WITH_IT.test(item.payload.text) && Date.now() - item.time.created < DAY_MS ? [item] : []))
      if (!notes.length) { if (last) forget(); continue }
      const { shellID, childID } = notes[0]!.payload.metadata ?? {}
      const told = await oc(bot, 'session.synthetic', (client) => client.session.synthetic({
        sessionID: sessionId, id: `${notes[0]!.id}k`, text: WORD, description: 'Commands ended with OpenCode',
        metadata: { source: 'kimaki-lost-commands', ...(shellID && { shellID }), ...(childID && { childID }) }, resume: true,
      }))
      if (told instanceof Error) { logger.warn(`session ${sessionId} was not told that its commands ended`, told); continue }
      logger.log(`session ${sessionId} told that ${notes.length} command(s) ended with OpenCode`)
      forget()
    }
  }

  return {
    observe(event: ThreadEvent) {
      if (event.type !== 'kimaki.job') return
      const { id, sessionID, status } = event.job
      if (status === 'running') { running.add(id); return save(id, sessionID) }
      running.delete(id)
      if (status !== 'cancelled') save(id)
    },
    connected(jobs: readonly { id: string; sessionId: string }[]) {
      running = new Set(jobs.map(({ id }) => id))
      const known = new Set(kept().map(({ id }) => id))
      for (const { id, sessionId } of jobs) if (!known.has(id)) save(id, sessionId)
    },
    look(bot: Bot) {
      looking?.abort()
      const { signal } = (looking = new AbortController())
      void (async () => {
        const began = Date.now()
        for (const [index, at] of looksMs.entries()) {
          await sleep(at - (Date.now() - began), undefined, { signal, ref: false })
          await look(bot, index === looksMs.length - 1)
        }
      })().catch((error: Error) => { if (!signal.aborted) logger.warn('commands that ended with OpenCode not looked for', error) })
    },
    start(bot: Bot): () => void {
      const stop = bot.opencode.subscribe((event) => { if (event.type === 'server.connected') this.look(bot) })
      if (bot.opencode.connected) this.look(bot)
      return () => { stop(); looking?.abort() }
    },
  }
}
