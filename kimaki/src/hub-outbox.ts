import { setTimeout as sleep } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import type { RESTOptions } from 'discord.js'
import { journal, withoutWaiting } from './delivery-store.ts'
import { hubRequest, hubSender, transient } from './hub-sender.ts'
import { maskBody } from './secret-mask.ts'

type RecordBody = { hub: string; route: string; method: string; type: string; bytes?: string; attempted?: boolean; failures?: number; notice?: boolean }
export type Outbox = ReturnType<typeof createOutbox>

function enforce(text: string) {
  const data = JSON.parse(text)
  data.nonce ??= randomBytes(16).toString('base64url')
  data.enforce_nonce = true
  return JSON.stringify(data)
}

export function createOutbox(owner: {dataDir:string}, hub: string, token: string, mentions?:ReturnType<typeof import('./mention-links.ts').mentionLinks>) {
  const db = journal(owner)
  const sender = hubSender(owner)
  let sendOnce: boolean | undefined
  db.exec('CREATE TABLE IF NOT EXISTS dead_letters(seq INTEGER PRIMARY KEY, payload TEXT NOT NULL, reason TEXT NOT NULL)')
  function enqueue(seq: number | bigint, lane: string, record: RecordBody, answer?: (r:Response)=>void) {
    if (record.hub !== hub) return
    const save = () => db.prepare('UPDATE outbox SET payload=? WHERE seq=?').run(JSON.stringify(record),seq)
    const quarantine = (reason:string) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT OR IGNORE INTO dead_letters VALUES(?,?,?)').run(seq,JSON.stringify(record),reason)
        db.prepare('DELETE FROM outbox WHERE seq=?').run(seq)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
      answer?.(Response.json({message:reason,code:0},{status:422}))
      const route = record.route.match(/^\/api\/v\d+\/channels\/\d+\/messages/)?.[0]
      if (route && !record.notice) void put(route,'POST',JSON.stringify({content:'-# I could not confirm delivery of an update. I kept a copy on this machine.'}),true).catch(()=>{})
      return true
    }
    sender.submit(lane, {send: async () => {
      const create = record.method === 'POST'
      if (create && record.attempted && sendOnce === undefined) return false
      if (create && record.attempted && !sendOnce) return quarantine('Delivery uncertain on an older hub')
      const safe = !create || sendOnce === true
      const uncertain = (reason:string) => create && sendOnce === false ? quarantine(reason) : false
      if (create && !record.attempted) {
        record.attempted = true
        if (!safe) save()
      }
      const response = await hubRequest(token, hub + record.route, {
        method:record.method, redirect:'error', headers:{'content-type':record.type},
        body:record.bytes ? Buffer.from(record.bytes,'base64') : undefined,
      }, 30_000).catch((error:Error)=>error)
      if (response instanceof Error) {
        if ((response.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED' && !safe) {
          record.attempted = false; save(); return false
        }
        return uncertain('Delivery uncertain on an older hub')
      }
      if (transient(response.status)) {
        await response.body?.cancel().catch(()=>{})
        if (response.status === 429) { record.attempted=false; save(); return false }
        if (!safe) return uncertain('Delivery uncertain on an older hub')
        if ([408,425,502,503,504].includes(response.status)) return false
        record.failures=(record.failures ?? 0)+1
        save()
        return record.failures >= 3 ? quarantine(`Repeated HTTP ${response.status}`) : false
      }
      const bytes = await response.arrayBuffer().catch(()=>null)
      if (!bytes) return uncertain('Delivery response interrupted')
      const result = new Response(bytes.byteLength ? bytes : null, {headers:response.headers,status:response.status})
      withoutWaiting(db, () => db.prepare('DELETE FROM outbox WHERE seq=?').run(seq))
      answer?.(result)
      return true
    }})
  }
  for (const row of db.prepare('SELECT * FROM outbox ORDER BY seq').iterate()) enqueue(Number(row.seq), String(row.lane), JSON.parse(String(row.payload)))

  const writing = new Map<string, Promise<void>>()
  function put(route:string, method:string, input?: string | FormData | Uint8Array, notice=false) {
    const lane = `out:${route.match(/\/channels\/(\d+)\/messages/)?.[1] ?? route.split('?')[0]}`
    const answer = Promise.withResolvers<Response>()
    const save = async () => {
      const record = {...await encode(route, method, input), notice}
      const seq = db.prepare('INSERT INTO outbox(lane,payload) VALUES(?,?)').run(lane, JSON.stringify(record)).lastInsertRowid
      enqueue(seq, lane, record, answer.resolve)
    }
    const task = (writing.get(lane) ?? Promise.resolve()).then(save).catch(answer.reject)
    writing.set(lane, task)
    void task.then(() => { if (writing.get(lane) === task) writing.delete(lane) })
    return answer.promise
  }

  async function encode(route:string, method:string, input?: string | FormData | Uint8Array) {
    let body = maskBody(input)
    if (mentions && route.includes('/messages')) body=mentions.body(body)
    if (method === 'POST') {
      if (typeof body === 'string') body = enforce(body)
      else if (body instanceof FormData) body.set('payload_json', enforce(String(body.get('payload_json'))))
      else throw Error('unsupported create body')
    }
    let type = 'application/json'
    let bytes: string | undefined
    if (body instanceof FormData) {
      const encoded = new Response(body)
      type = encoded.headers.get('content-type')!
      bytes = Buffer.from(await encoded.arrayBuffer()).toString('base64')
    } else if (body !== undefined) {
      if (typeof body !== 'string') type = 'application/octet-stream'
      bytes = Buffer.from(body).toString('base64')
    }
    return { hub, route, method, type, bytes }
  }

  function wrap(fallback:RESTOptions['makeRequest']): RESTOptions['makeRequest'] {
    return (url, init) => {
      const route = url.slice(hub.length)
      const method = init.method?.toUpperCase() ?? ''
      if (!url.startsWith(hub + '/') || !/^\/api\/v\d+\/channels\/\d+\/messages(?:\/\d+)?(?:\?.*)?$/.test(route) || !['POST','PATCH','DELETE'].includes(method)) return fallback(url,init)
      return put(route, method, init.body as string | FormData | undefined)
    }
  }
  return {put, wrap, setSendOnce(value:boolean | undefined) { sendOnce=value; if (value !== undefined) sender.wake() }}
}

export async function outboxSent(owner: { dataDir: string }, threadId: string, waitMs = 30_000): Promise<boolean> {
  const waits = () => journal(owner).prepare('SELECT 1 FROM outbox WHERE lane=? LIMIT 1').get(`out:${threadId}`)
  for (const end = Date.now() + waitMs; waits(); await sleep(250)) if (Date.now() > end) return false
  return true
}
