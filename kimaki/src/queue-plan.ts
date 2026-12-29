import type { OpenCodeClient } from './opencode-server.ts'
import { oc, type Bot } from './bot.ts'
import { journal } from './delivery-store.ts'
import { OpenCodeError } from './errors.ts'
import { allMessages } from './session-events.ts'
import { hubSender } from './hub-sender.ts'
import { freeQueueLocks, withQueueLock } from './queue-lock.ts'
import { firstId, handedOver, mergedPrompt, withoutAgents, wordsSent } from './merged-prompt.ts'

export type Submission = Parameters<OpenCodeClient['session']['prompt']>[0] & { id: string }
export type Source = Extract<Awaited<ReturnType<OpenCodeClient['session']['inbox']['list']>>[number], { type: 'user' }>
type Merge = { id?: string; sources: Source[]; only?: 'agents' | 'others'; stands?: boolean }
type Changes = { replacements: { old: string; next?: Submission; late?: Submission }[]; merge?: Merge[]; row?: string }
type Plan = Omit<Changes, 'row'> & { sessionID: string; posting?: Submission[] }

export function resubmission(item: Source): Submission {
  const { text, files = [], skills = [], metadata } = item.payload
  return {
    sessionID: item.sessionID, id: `${firstId(item.id)}_f${Date.now()}`, text, delivery: item.delivery,
    files: files.map((f) => ({ uri: f.source.type === 'uri' ? f.source.uri : `data:${f.mime};base64,${f.data}`, ...(f.name && { name: f.name }) })),
    ...(skills.length > 0 && { skills: skills.map((skill) => ({ id: skill.id })) }), ...(metadata && { metadata }),
  } as Submission
}

const turns = new Map<string, Promise<void>>()
const planned = (bot: Bot, sessionID: string) => journal(bot).prepare('SELECT 1 FROM plans WHERE session=?').get(sessionID) !== undefined
export function queueTurn<T>(bot: Bot, sessionID: string, task: () => Promise<T>): Promise<T> {
  const key = `${bot.dataDir}\0${sessionID}`
  const turn = (turns.get(key) ?? Promise.resolve()).then(() => withQueueLock(bot, sessionID, task, () => planned(bot, sessionID)))
  const settled = turn.then(() => undefined, () => undefined)
  turns.set(key, settled)
  void settled.then(() => { if (turns.get(key) === settled) turns.delete(key) })
  return turn
}

async function present(bot: Bot, sessionID: string, ids: string[]) {
  const inbox = await oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
  if (inbox instanceof Error) return inbox
  const seen = new Set(inbox.map(i => i.id))
  if (ids.some(id => !seen.has(id))) {
    const history = await oc(bot, 'message.list', client => allMessages({client, sessionId:sessionID, type:'user'}))
    if (history instanceof Error) return history
    for (const message of history) seen.add(message.id)
  }
  return seen
}

export type Sent = { id: string; text: string; waits: boolean }
const PAGE_PROMPTS = 20

export async function findSent(bot: Bot, sessionID: string, ids: readonly string[], since: number): Promise<Map<string, Sent> | Error> {
  const found = new Map<string, Sent>()
  const look = (prompt: { id: string; text: string; metadata?: unknown }, waits: boolean) => {
    for (const id of ids) {
      const text = found.has(id) ? null : wordsSent(prompt, id)
      if (text !== null) found.set(id, { id: prompt.id, text, waits })
    }
  }
  const inbox = await queueTurn(bot, sessionID, async () => {
    const settled = await settle(bot, sessionID)
    return settled instanceof Error ? settled : oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
  })
  if (inbox instanceof Error) return inbox
  for (const item of inbox) look({ id: item.id, ...(item.type === 'user' ? item.payload : { text: '' }) }, true)
  let cursor: string | undefined
  while (found.size < new Set(ids).size) {
    const page = await oc(bot, 'message.list', c => c.message.list({ sessionID, type: 'user', limit: PAGE_PROMPTS, ...(cursor ? { cursor } : { order: 'desc' as const }) }))
    if (page instanceof Error) return page
    for (const message of page.data) if (message.type === 'user') look(message, false)
    cursor = page.cursor.next ?? undefined
    if (!cursor || page.data.some((message) => message.time.created < since)) break
  }
  return found
}

async function apply(bot: Bot, plan: Plan, recovering: boolean) {
  const {sessionID, replacements, merge} = plan
  const db = journal(bot)
  const taken: string[] = []
  if (!plan.posting) {
    for (const {old} of replacements) {
      const result = await oc(bot, 'session.inbox.cancel', c => c.session.inbox.cancel({sessionID, inboxID: old}))
      if (result instanceof Error || recovering) {
        const inbox = await oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
        if (inbox instanceof Error) return inbox
        if (inbox.some(i => i.id === old)) return result ?? new OpenCodeError({operation:'cancel still pending'})
        const seen = await present(bot, sessionID, [old])
        if (seen instanceof Error) return seen
        if (seen.has(old)) continue
      } else if (!(await oc(bot, 'session.message.get', c => c.session.message.get({sessionID, messageID: old})) instanceof Error)) {
        continue
      }
      taken.push(old)
    }
    plan.posting = merge
      ? [merge].flat().flatMap(({ id, sources, only, stands }) => {
        const left = sources.filter(i => taken.includes(i.id))
        return !left.length ? [] : only === 'agents' ? [handedOver(sessionID, id, left, stands)] : id && only ? [withoutAgents(sessionID, id, left)] : id ? [mergedPrompt(sessionID, id, left)] : left.map(resubmission)
      })
      : replacements.flatMap(r => (taken.includes(r.old) ? r.next : r.late) ?? [])
    db.prepare('UPDATE plans SET plan=? WHERE session=?').run(JSON.stringify(plan), sessionID)
  }
  const existing = recovering ? await present(bot, sessionID, plan.posting.map(i => i.id)) : new Set<string>()
  if (existing instanceof Error) return existing
  for (const input of plan.posting) {
    if (existing.has(input.id)) continue
    const item = await oc(bot, 'session.prompt', c => c.session.prompt(input))
    if (item instanceof Error) return item
    if (item.id !== input.id) return new OpenCodeError({operation:'unexpected replacement id'})
  }
  db.prepare('DELETE FROM plans WHERE session=?').run(sessionID)
  return taken
}

function begin(db: ReturnType<typeof journal>, plan: Plan, row?: string) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('INSERT INTO plans VALUES(?,?)').run(plan.sessionID, JSON.stringify(plan))
    if (row) db.prepare('DELETE FROM actions WHERE id=?').run(row)
    db.exec('COMMIT')
  } catch (cause) { if (db.isTransaction) db.exec('ROLLBACK'); throw cause }
}

async function settle(bot: Bot, sessionID: string, plan?: Plan, from?: string) {
  try {
    const db = journal(bot)
    if (plan) begin(db, plan, from)
    const row = db.prepare('SELECT plan FROM plans WHERE session=?').get(sessionID)
    return row ? await apply(bot, plan ?? JSON.parse(String(row.plan)), !plan) : []
  } catch (cause) { return new OpenCodeError({operation:'recover queue replacement', cause}) }
}

export function resumePlan(bot: Bot, sessionID: string) {
  return queueTurn(bot, sessionID, () => settle(bot, sessionID))
}

function retry(bot: Bot, sessionID: string) {
  hubSender(bot).submit(`replace:${sessionID}`, {latest:true, delay:1000, send: async () => !((await resumePlan(bot, sessionID)) instanceof Error)})
}

export async function changeQueue<E extends Error = never>(bot: Bot, sessionID: string, changes: (waiting: Source[]) => Changes | null | Promise<Changes | null | E>) {
  const result = await queueTurn(bot, sessionID, async () => {
    const settled = await settle(bot, sessionID)
    if (settled instanceof Error) return settled
    const inbox = await oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
    if (inbox instanceof Error) return inbox
    const change = await changes(inbox.flatMap(item => item.type === 'user' ? [item] : []))
    if (change instanceof Error) return change
    if (!change) return []
    const { row, ...plan } = change
    return settle(bot, sessionID, {sessionID, ...plan}, row)
  })
  if (result instanceof Error) retry(bot, sessionID)
  return result
}

export function recoverQueue(bot: Bot) {
  freeQueueLocks(bot, (sessionID) => planned(bot, sessionID) || turns.has(`${bot.dataDir}\0${sessionID}`))
  for (const row of journal(bot).prepare('SELECT session FROM plans').all()) retry(bot, String(row.session))
}
