import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import { OpenCodeError } from './errors.ts'

const journals = new WeakMap<object, DatabaseSync>()
const MANY_FREE_PAGES = 8192

function giveBackRoom(db: DatabaseSync) {
  const count = (of: 'freelist_count' | 'page_count') => Number(db.prepare(`PRAGMA ${of}`).get()![of])
  if (count('freelist_count') > MANY_FREE_PAGES && count('freelist_count') > count('page_count') / 2) db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)')
}

export function journal(owner: { dataDir: string }) {
  let db = journals.get(owner)
  if (!db) {
    const file = path.join(owner.dataDir, 'delivery.sqlite')
    fs.closeSync(fs.openSync(file, 'a', 0o600))
    db = new DatabaseSync(file)
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA journal_size_limit=${16 * 1024 * 1024};
      CREATE TABLE IF NOT EXISTS plans(session TEXT PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, payload TEXT NOT NULL);`)
    giveBackRoom(db)
    journals.set(owner, db)
  }
  return db
}

export function withoutWaiting(db: DatabaseSync, write: () => void) {
  db.exec('PRAGMA synchronous=NORMAL')
  try { write() } finally { db.exec('PRAGMA synchronous=FULL') }
}

export function action<T>(bot:{dataDir:string},id:string):T | undefined {
  const row=journal(bot).prepare('SELECT value FROM actions WHERE id=?').get(id)
  return row ? JSON.parse(String(row.value)) : undefined
}

export function saveAction(bot:{dataDir:string},id:string,value?:unknown) {
  if(value===undefined) journal(bot).prepare('DELETE FROM actions WHERE id=?').run(id)
  else journal(bot).prepare('INSERT OR REPLACE INTO actions VALUES(?,?)').run(id,JSON.stringify(value))
}

export function actionsWith<T>(bot:{dataDir:string},prefix:string):Array<{id:string;value:T}> {
  return journal(bot).prepare("SELECT id, value FROM actions WHERE substr(id,1,length(?))=? ORDER BY rowid").all(prefix,prefix)
    .map((row)=>({id:String(row.id),value:JSON.parse(String(row.value)) as T}))
}

export function closeJournal(owner: object) {
  journals.get(owner)?.close()
  journals.delete(owner)
}

const pending = new WeakMap<object, Map<string, Promise<unknown>>>()
export function forgetUnsettled(owner: { dataDir: string }, id: string) {
  journal(owner).prepare("DELETE FROM receipts WHERE id=? AND result=''").run(id)
}

export function unsettled(owner: { dataDir: string }, id: string): boolean {
  return !pending.get(owner)?.has(id) && journal(owner).prepare('SELECT result FROM receipts WHERE id=?').get(id)?.result === ''
}

export async function once<T>(owner: {dataDir:string}, id:string, run:()=>Promise<T>): Promise<T | OpenCodeError> {
  const entries = pending.get(owner) ?? new Map<string, Promise<unknown>>()
  pending.set(owner, entries)
  if (entries.has(id)) return entries.get(id) as Promise<T>
  try {
    const db = journal(owner)
    const prior = db.prepare('SELECT result FROM receipts WHERE id=?').get(id)
    if (prior) return prior.result === '' ? new OpenCodeError({operation:'prior delivery outcome unknown'}) : JSON.parse(String(prior.result)).value
    db.prepare("INSERT INTO receipts VALUES(?, '')").run(id)
    const task = Promise.resolve().then(run)
    entries.set(id, task)
    const value = await task
    if (!(value instanceof Error)) db.prepare('UPDATE receipts SET result=? WHERE id=?').run(JSON.stringify({value}), id)
    return value
  } catch (cause) { return new OpenCodeError({operation:'reserve delivery', cause}) }
  finally { entries.delete(id) }
}
