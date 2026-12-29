import type { Bot } from './bot.ts'
import path from 'node:path'
import { kinds } from './choice-kinds.ts'
import { fanOutToPeers } from './mirror.ts'
import { action, actionsWith, closeJournal, journal, saveAction } from './delivery-store.ts'

export type ChoiceInput = { kind: string; id: string; label: string; sessionId?: string; user?: string; paths?: string[]; away?: true
  later?: true }
export type Claim = { chosen: boolean; label: string; close?: () => void; undo?: () => void }

export async function claimHere(bot: Bot, input: ChoiceInput): Promise<Claim> {
  const claim = kinds.get(input.kind)
  if (!claim) return { chosen: true, label: input.label }
  return claim(bot, input)
}

function shared<T>(bot: Pick<Bot, 'dataDir' | 'peerDataDirs'>, input: ChoiceInput, use: (owner: { dataDir: string }, key: string) => T): T {
  const owner = { dataDir: [bot.dataDir, ...bot.peerDataDirs].map((dir) => path.resolve(dir)).sort()[0]! }
  try {
    return use(owner, JSON.stringify(['choice', input.kind, input.id]))
  } finally { closeJournal(owner) }
}

export function holdReceipt(bot: Bot, input: ChoiceInput): { chosen: boolean; done: boolean } {
  const { chosen, label } = takeReceipt(bot, { ...input, label: held(bot) })
  return { chosen, done: !chosen && !label.startsWith(SENDING) }
}

function takeReceipt(bot: Bot, input: ChoiceInput): Claim {
  return shared(bot, input, (owner, key) => {
    const chosen = journal(owner).prepare('INSERT OR IGNORE INTO actions VALUES(?,?)').run(key, JSON.stringify(input.label)).changes === 1
    return { chosen, label: chosen ? input.label : action<string>(owner, key)! }
  })
}

const SENDING = 'Sending '
const held = (bot: Pick<Bot, 'dataDir'>) => `${SENDING}${path.resolve(bot.dataDir)}`

export function keepReceipt(bot: Bot, input: ChoiceInput): boolean {
  return shared(bot, input, (owner, key) => journal(owner).prepare('UPDATE actions SET value=? WHERE id=? AND value=?').run(JSON.stringify(input.label), key, JSON.stringify(held(bot))).changes === 1)
}

export function receiptDone(bot: Bot, input: ChoiceInput): boolean {
  const label = shared(bot, input, (owner, key) => action<string>(owner, key))
  return !!label && !label.startsWith(SENDING)
}

export const choiceNote = <T>(bot: Bot, input: Pick<ChoiceInput, 'kind' | 'id'>): T | undefined => shared(bot, { label: '', ...input }, (owner, key) => action<T>(owner, key))
export const saveChoiceNote = (bot: Bot, input: Pick<ChoiceInput, 'kind' | 'id'>, note: unknown): void => shared(bot, { label: '', ...input }, (owner, key) => saveAction(owner, key, note))

export function freeReceipt(bot: Bot, input: ChoiceInput) {
  shared(bot, input, (owner, key) => journal(owner).prepare('DELETE FROM actions WHERE id=? AND value=?').run(key, JSON.stringify(held(bot))))
}

export function undoChoice(bot: Bot, input: ChoiceInput) {
  shared(bot, input, (owner, key) => journal(owner).prepare('DELETE FROM actions WHERE id=? AND value=?').run(key, JSON.stringify(input.label)))
}

export function freeCutShort(bot: Bot, but: readonly ChoiceInput[] = []) {
  const stays = new Set(but.map(({ kind, id }) => JSON.stringify(['choice', kind, id])))
  shared(bot, { kind: '', id: '', label: '' }, (owner) => {
    for (const row of actionsWith<string>(owner, '["choice",')) if (row.value === held(bot) && !stays.has(row.id)) saveAction(owner, row.id)
  })
}

export function freeReceipts(bot: Bot, kind: string, idStart: string) {
  shared(bot, { kind, id: idStart, label: '' }, (owner, key) => {
    for (const row of actionsWith(owner, key.slice(0, -2))) saveAction(owner, row.id)
  })
}

export async function closeChoice(bot: Bot, input: ChoiceInput): Promise<void> {
  await claimHere(bot, input)
  fanOutToPeers(bot, 'choice.claim', input)
}

export async function takeChoice(bot: Bot, input: ChoiceInput): Promise<Claim> {
  if (bot.peerDataDirs.length === 0) return claimHere(bot, input)
  const { later, ...said } = input
  const { chosen, label } = takeReceipt(bot, input)
  const local = await claimHere(bot,{...said,label,...(chosen && later && {later})})
  if (!chosen || !local.chosen) return { chosen: false, label: local.label }
  const tell = () => fanOutToPeers(bot,'choice.claim',said)
  if (!later) tell()
  return { chosen: true, label: local.label, ...(later && { close: () => { local.close?.(); tell() }, undo: () => { local.undo?.(); undoChoice(bot, said) } }) }
}
