// The rooms of one computer, asked by name and answered with plain values: by the program that serves them (serve.ts), which the hub
// starts on its own computer and Kimaki on each other one. So a room is the same thing on each of them.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REGISTRIES } from './door.ts'
import { RoomError } from './files.ts'
import { proveRoom, type RoomProof } from './prove.ts'
import { chatFolder, type Ran, Room, roomsFolder, sharedFolder, sweepLeft } from './room.ts'

/** A room closes by itself here too, should the hub be gone: later than the hub would (connect-jobs.ts). */
const LAST_MS = 65 * 60_000, WAIT_MS = 20_000, ID = /^[a-f0-9]{24}$/
type Open = { room: Room; n: number; ran: Ran | null; done: Promise<Ran> | null; last: NodeJS.Timeout }

/** Which room this is, by its files: two that are not the same don't work together. */
export function roomSum() {
  const all = [...fs.readdirSync(import.meta.dirname).filter((f) => /\.(ts|sh|pl|py)$/.test(f)).sort(), '../secret-patterns.ts']
  return crypto.createHash('sha256').update(JSON.stringify(all.map((f) => [f, fs.readFileSync(path.join(import.meta.dirname, f), 'utf8').replaceAll('\r\n', '\n')]))).digest('hex').slice(0, 24)
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])
export class RoomHost {
  private open = new Map<string, Open>()
  private proof: Promise<RoomProof> | null = null
  private at: string | null = null
  private readonly name: string
  private readonly homes = [...new Set([os.homedir(), fs.realpathSync(os.homedir())])].filter((h) => h.length > 1)
  wait = WAIT_MS
  /** `name`: whose rooms (roomsFolder). */
  constructor(name: string) { this.name = name }
  private get keep() { return (this.at ??= roomsFolder(this.name)) }

  async ask(op: string, q: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (op === 'sum') return { sum: roomSum() }
    if (op === 'prove') {
      if (process.platform !== 'linux' && process.platform !== 'darwin') return { ok: false, why: 'Rooms are for Linux and Mac. On Windows they work inside WSL' }
      const p = await (this.proof ??= proveRoom(this.keep))
      if (!p.ok) this.proof = null
      return p.ok ? { ok: true, kind: p.kind } : { ok: false, why: p.why }
    }
    if (op === 'shared') return sharedFolder(String(q['folder'] ?? ''), list(q['show']))
    // After a restart: nothing is open, and what nobody waits for any more goes.
    if (op === 'sweep') {
      await sweepLeft(this.name)
      const known = new Set(list(q['known']).map((id) => `room-${id}`))
      for (const name of await fs.promises.readdir(this.keep)) if (/^(room|try|chat)-/.test(name) && !known.has(name.replace(/^chat-/, 'room-')) && !this.open.has(name.replace(/^\w+-/, '')) && !(name.startsWith('try-') && this.proof)) await Room.remove(path.join(this.keep, name))
      return {}
    }
    const id = String(q['job'] ?? '')
    if (!ID.test(id)) throw new RoomError(400, 'No such room')
    const o = this.open.get(id), dir = path.join(this.keep, `room-${id}`)
    if (op === 'open') {
      const p = await this.ask('prove')
      if (!p['ok']) throw new RoomError(409, `No closed room can be made on this computer: ${p['why']}`)
      let folder = String(q['folder'])
      if (!o && typeof q['words'] === 'string') {
        folder = chatFolder(this.keep, id)
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
        fs.writeFileSync(path.join(folder, 'chat.md'), q['words'], { mode: 0o600 })
      }
      if (!o) this.open.set(id, { room: await Room.open({ share: folder, keep: this.keep, kind: p['kind'] as 'names', id, door: REGISTRIES, show: list(q['show']) }), n: 0, ran: null, done: null, last: setTimeout(() => void this.close(id), LAST_MS).unref() })
      return {}
    }
    if (op === 'run') {
      if (!o) throw new RoomError(410, 'This room is closed')
      const n = Number(q['n'])
      // Asked twice, it runs once.
      if (n === o.n) return {}
      if (o.done && !o.ran) throw new RoomError(409, 'Something runs in this room already')
      o.n = n; o.ran = null
      o.done = o.room.runCommand(String(q['command']), { secs: Number(q['secs']) }).catch((error): Ran => ({ code: 1, out: `The room could not run it: ${(error as Error).message}`, cut: false })).then((ran) => (o.ran = { ...ran, out: this.nameless(ran.out) }))
      return {}
    }
    if (op === 'out') {
      if (!o?.done || o.n !== Number(q['n'])) throw new RoomError(410, 'This room is closed')
      let timer: NodeJS.Timeout | undefined
      const ran = await Promise.race([o.done, new Promise<null>((r) => { timer = setTimeout(() => r(null), this.wait) })]).finally(() => clearTimeout(timer))
      return ran ? { ...ran } : { running: true }
    }
    if (op === 'close') { await this.close(id); return { refused: o?.room.refused ?? [] } }
    // `back`: what was taken may still be put back.
    if (op === 'remove') { await this.close(id); await Room.remove(path.join(this.keep, `chat-${id}`)); await (q['back'] ? Room.thin(dir) : Room.remove(dir)); return {} }
    if (o) throw new RoomError(409, 'This room is still open')
    const room = Room.again({ share: String(q['folder'] ?? ''), keep: this.keep, id })
    if (op === 'changes') return { changes: room ? room.files.changes() : [], back: room?.files.canPutBack ?? false }
    if (!room) throw new RoomError(410, 'There is nothing left of this job any more.')
    if (op === 'look') return room.files.look(String(q['file'] ?? ''))
    if (op === 'take') return { left: room.files.take(list(q['files']), { yours: list(q['yours']) }), back: room.files.canPutBack }
    if (op === 'back') return { left: room.files.putBack() }
    throw new RoomError(404, 'Not found')
  }

  /** Files of a project often have the path of his home in them. */
  private nameless(text: string) { return this.homes.reduce((t, h) => t.replaceAll(h, '~'), text) }

  private async close(id: string) {
    const o = this.open.get(id)
    if (!o) return
    clearTimeout(o.last)
    await o.room.close()
    this.open.delete(id)
  }
  async stop() { await Promise.all([...this.open.keys()].map((id) => this.close(id))) }
}
