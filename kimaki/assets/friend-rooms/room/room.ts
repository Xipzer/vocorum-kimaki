// A closed room on this computer for commands that somebody else's agent wants to run: it has the system's programs, a node, and one
// shared folder. The owner's logins, his other folders, programs, services and the network are not in it, nor his name.
//
//   runCommand ──▶ [ limits ▶ lock of the system (*.sh here) ▶ the command ] ──▶ what it said
//                         │ one way out: Door (door.ts), package registries by name
//
// What is changed stays apart (files.ts): `files.changes` lists it when the room is closed, and `files.take` puts chosen files into the
// owner's folder. A room counts only where it was tried: prove.ts. Not on Windows itself; WSL is a Linux.
//
// This folder needs nothing of the hub but ../secret-patterns.ts and has no packages, as Kimaki brings it to the owner's other computers.
//
//   <keep>/room-<id>/  was.json, back/, door   out of its reach
//                      in/{home,tmp,copy}      its own; `copy` where no layer can lie over the folder
//                      up, work, root          the layer, and where the room is built
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Door } from './door.ts'
import { lookOver, MOST, RoomError, RoomFiles } from './files.ts'

const run = promisify(execFile), HERE = import.meta.dirname
const MB = 2_000, PROGRAMS = 256, OUT = 400_000, LEAST_FREE = 2_000
const freeMb = (dir: string) => { const { bavail, bsize } = fs.statfsSync(dir); return Math.floor((bavail * bsize) / 1e6) }

export type Kind = 'names' | 'land' | 'mac'
export type Ran = { code: number; out: string; cut: boolean; why?: 'time' | 'stopped' | 'disk' }

/** Where rooms lie: a path that says nothing of him, for himself alone. `name`: of whose rooms they are, as several hubs may run here. */
export function roomsFolder(name: string): string {
  // VOCORUM_ROOMS: another place for all of them; a run of the tests has its own, which goes with it.
  const uid = process.getuid!(), top = path.join(fs.realpathSync(process.env['VOCORUM_ROOMS'] || '/var/tmp'), `vocorum-rooms-${uid}`)
  fs.mkdirSync(top, { mode: 0o700, recursive: true })
  const s = fs.lstatSync(top)
  // Everybody may make folders there: one that somebody else made is none of ours.
  if (!s.isDirectory() || s.uid !== uid || (s.mode & 0o077) !== 0) throw new Error(`${top} belongs to somebody else`)
  const keep = path.join(top, crypto.createHash('sha256').update(name).digest('hex').slice(0, 12))
  fs.mkdirSync(keep, { mode: 0o700, recursive: true })
  return keep
}

const LEFT_MS = 7 * 24 * 60 * 60_000
/** Beside its rooms stands whose they are. Those of a hub or Kimaki whose folder was deleted by hand go here a week after it was first missed
 *  (`.gone`), so that a drive that is only away for some days loses nothing, however long ago its rooms were opened. Rooms that say nothing
 *  of it stay. */
export async function sweepLeft(name: string, now = Date.now()) {
  const own = roomsFolder(name), top = path.dirname(own)
  // On a full disk all the more the rest of the sweep goes on.
  try { if (path.isAbsolute(name)) fs.writeFileSync(`${own}.of`, name, { mode: 0o600 }) } catch { /* the next one writes it */ }
  for (const file of fs.readdirSync(top).filter((f) => /^[0-9a-f]{12}\.of$/.test(f))) {
    const at = path.join(top, file), rooms = at.slice(0, -3), missed = `${rooms}.gone`
    try {
      const of = fs.readFileSync(at, 'utf8')
      if (!path.isAbsolute(of) || crypto.createHash('sha256').update(of).digest('hex').slice(0, 12) !== path.basename(rooms)) continue
      // Only what is not there is missing: a folder that can't be looked at throws.
      if (rooms === own || fs.statSync(of, { throwIfNoEntry: false })) { fs.rmSync(missed, { force: true }); continue }
      const since = Number(fs.existsSync(missed) && fs.readFileSync(missed, 'utf8'))
      if (!since) { fs.writeFileSync(missed, String(now), { mode: 0o600 }); continue }
      if (now - since < LEFT_MS) continue
      await Room.remove(rooms)
      for (const note of [at, missed]) fs.rmSync(note, { force: true })
    } catch { /* another program was first; the next one tries again */ }
  }
}

/** Where the words of a chat lie for the room of that name. */
export const chatFolder = (keep: string, id: string) => path.join(keep, `chat-${id}`, 'chat')

/** `id`: a name for its folder, so that it is found again. `show`: files that would be hidden, and may be seen. */
export type RoomOptions = { share: string; keep: string; kind: Kind; id?: string; tools?: string | null; door?: readonly string[] | null; mb?: number; show?: readonly string[] }

export class Room {
  readonly dir: string
  readonly share: string
  readonly files: RoomFiles
  /** What it asked for and did not get. */
  get refused() { return this.door?.refused ?? [] }
  door: Door | null = null
  private readonly id: string
  private tools: string | null = null
  private child: ChildProcess | null = null
  private busy: Promise<Ran> | null = null
  // Each command has limits of its own: the end of one, that comes late, does not end the next.
  private unit = ''
  private count = 0
  private stopped = false
  private readonly o: RoomOptions
  private constructor(o: RoomOptions) {
    this.o = o
    this.id = o.id ?? crypto.randomBytes(6).toString('hex')
    this.share = fs.realpathSync(o.share)
    fs.mkdirSync(o.keep, { recursive: true, mode: 0o700 })
    this.dir = path.join(fs.realpathSync(o.keep), `room-${this.id}`)
    this.files = new RoomFiles(this.dir, this.share, o.kind === 'names')
  }

  static async open(o: RoomOptions): Promise<Room> {
    const room = new Room(o), { dir, share, files } = room, layer = o.kind === 'names'
    // The proof shares a folder of its own there, and a chat's words lie in one.
    const own = share.startsWith(path.join(path.dirname(path.dirname(dir)), 'try-')) || share === chatFolder(path.dirname(dir), room.id)
    if ((tooMuch(share) && !own) || `${dir}/`.startsWith(`${share}/`)) throw new RoomError(400, TOO_MUCH)
    const over = lookOver(share, o.show)
    if (!layer && over.size > MOST.copy) throw new RoomError(400, 'This folder is over 2 GB, and here a room works on a copy. Choose one inside it.')
    fs.mkdirSync(path.join(dir, 'in/home'), { recursive: true, mode: 0o700 })
    try {
      if (freeMb(dir) * 1e6 - (layer ? 0 : over.size) < (layer ? LEAST_FREE * 1e6 : MOST.free)) throw new RoomError(409, 'There is too little space on this computer’s disk for a room.')
      for (const name of ['in/tmp', ...(layer ? ['root', 'up', 'work'] : [])]) fs.mkdirSync(path.join(dir, name), { mode: 0o700 })
      room.tools = o.tools === undefined ? await toolsHere(o.keep) : o.tools
      if (!layer) {
        const copy = path.join(dir, 'in/copy')
        if (o.kind === 'mac') await run('/bin/cp', ['-cRp', share, copy]).catch(() => run('/bin/cp', ['-Rp', share, copy]))
        else await run('/bin/cp', ['-a', '--reflink=auto', share, copy])
      }
      files.show(o.show ?? [])
      if (o.door !== null) {
        room.door = new Door(o.door)
        await room.door.listen(layer ? path.join(dir, 'door') : undefined)
      }
      files.keep(over)
      // Some disks (a stick, a network's) can't be under a layer.
      const first = await room.runCommand('true', { secs: 30 })
      if (first.code !== 0 || first.why) throw new RoomError(409, `This folder can’t be opened in a closed room: ${first.out.trim().split('\n').at(-1)?.slice(0, 200) || first.code}`)
    } catch (error) { await room.clear(); throw error }
    return room
  }

  /** One that was closed, for what lies in it: nothing runs in it again. */
  static again(o: Omit<RoomOptions, 'kind'> & { id: string }): Room | null {
    const dir = path.join(o.keep, `room-${o.id}`)
    if (!fs.existsSync(dir)) return null
    const room = new Room({ ...o, kind: fs.existsSync(path.join(dir, 'up')) ? 'names' : 'land' })
    room.stopped = true
    return room
  }

  /** Runs one command. What it starts ends with it; its files stay for the next one. */
  async runCommand(command: string, more: { secs?: number; onOut?: (text: string) => void } = {}): Promise<Ran> {
    if (this.stopped) throw new Error('This room is closed')
    if (this.busy) throw new Error('Something runs in this room already')
    if (this.count) this.files.again()
    try { return await (this.busy = this.one(command, more)) } finally { this.busy = null }
  }
  private async one(command: string, { secs = 600, onOut }: { secs?: number; onOut?: (text: string) => void }): Promise<Ran> {
    const { kind } = this.o, mb = this.o.mb ?? MB, unit = (this.unit = `vocorum-room-${this.id}-${++this.count}`)
    const scope = kind !== 'mac' && (await scoped()) ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', unit, '-p', `MemoryMax=${mb}M`, '-p', 'MemorySwapMax=0', '-p', `TasksMax=${PROGRAMS}`, '-p', 'CPUWeight=20', '-p', 'IOWeight=20', '--'] : []
    // Where nothing else counts them, namespaces have no helper that looks.
    if (kind === 'names' && !scope.length) scope.push('prlimit', `--data=${mb * 1e6}`, `--nproc=${PROGRAMS * 4}`, '--')
    // What he does himself goes first.
    const [first, ...args] = [...scope, 'nice', '-n', '10', 'bash', path.join(HERE, `${kind}.sh`), this.dir, ...(kind === 'names' ? [this.share, path.basename(this.share)] : []), this.tools ?? '-', this.door?.at ?? '-', ...(kind === 'names' ? [] : [String(mb)]), '--', 'bash', '-c', command]
    if (this.stopped) return { code: 143, out: '', cut: false, why: 'stopped' }
    // Of the owner's environment systemd-run gets the two names it finds him by; the room starts with an empty one.
    const env = Object.fromEntries(['PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'HOME', 'USER', 'TMPDIR'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])))
    const child = (this.child = spawn(first!, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env, cwd: '/' }))
    let out = '', cut = false, why: Ran['why']
    const say = (c: Buffer) => {
      const text = c.toString()
      if (out.length < OUT) { out += text.slice(0, OUT - out.length); onOut?.(text) }
      cut ||= out.length >= OUT
    }
    child.stdout!.on('data', say); child.stderr!.on('data', say)
    const end = (reason: Ran['why']) => { why ??= reason; this.end(unit) }
    const late = setTimeout(() => end('time'), secs * 1000), look = setInterval(() => { if (freeMb(this.dir) < LEAST_FREE) end('disk') }, 2_000)
    try {
      const code = await new Promise<number>((ok, no) => { child.once('error', no); child.once('close', (c, s) => ok(c ?? 128 + (os.constants.signals[s!] ?? 0))) })
      if (this.stopped) why ??= 'stopped'
      return { code, out, cut, ...(why && { why }) }
    } finally { clearTimeout(late); clearInterval(look); if (scope[0] === 'systemd-run') this.end(unit); this.child = null }
  }

  private end(unit: string) {
    const { child } = this
    // First by asking, so that the helper of the room can end what stepped out of it, then whatever is there.
    const hit = (how: NodeJS.Signals) => { try { process.kill(-child!.pid!, how) } catch {} }
    if (child?.pid && child.exitCode === null && child.signalCode === null) { hit('SIGTERM'); setTimeout(() => { if (this.child === child) hit('SIGKILL') }, 1_500) }
    if (this.o.kind !== 'mac') execFile('systemctl', ['--user', 'stop', `${unit}.scope`], () => {})
  }

  /** Ends what runs and closes the way out. The changes stay until `clear`. */
  async close() {
    this.stopped = true
    this.door?.close()
    if (this.child) this.end(this.unit)
    await this.busy?.catch(() => {})
    // The system's own folder of an overlay has no rights at all, and nobody needs it any more.
    if (this.o.kind === 'names') await Room.remove(path.join(this.dir, 'work'))
  }
  async clear() {
    await this.close()
    await Room.remove(this.dir)
  }
  static async remove(dir: string) {
    if (!fs.existsSync(dir)) return
    await run('chmod', ['-R', 'u+rwX', dir]).catch(() => {})
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  /** All of it but the way back of what was taken. */
  static async thin(dir: string) {
    for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) if (name !== 'back') await Room.remove(path.join(dir, name))
    await fs.promises.rmdir(dir).catch(() => {})
  }
}

const TOO_MUCH = 'This folder is too much to share. Choose one inside it.'
/** His whole home, something above it, or one where programs keep his logins, is no folder to share. */
function tooMuch(folder: string) {
  const home = fs.realpathSync(os.homedir())
  if (`${home}/`.startsWith(folder === '/' ? '/' : `${folder}/`)) return true
  if (!folder.startsWith(`${home}/`)) return /^\/(etc|usr|bin|sbin|lib|lib64|dev|proc|sys|boot|root|run|var|System|Library|Applications|private\/(etc|var))(\/|$)/.test(folder) && !folder.startsWith(fs.realpathSync(os.tmpdir()))
  const first = folder.slice(home.length + 1).split('/')[0]!
  return first.startsWith('.') ? !/^\.cache$/.test(first) : /^(Library|AppData)$/.test(first)
}
/** A folder he wants to share, and what in it stays hidden: `hidden` by its name, `keys` as it holds one. */
export function sharedFolder(at: string, show: readonly string[] = []): { folder: string; hidden: string[]; keys: string[] } {
  let folder: string
  // As Kimaki names its projects.
  if (at.startsWith('~/')) at = path.join(os.homedir(), at.slice(2))
  try { folder = fs.realpathSync(at); if (!path.isAbsolute(at) || !fs.statSync(folder).isDirectory()) throw new Error() } catch { throw new RoomError(404, 'There is no such folder on this computer.') }
  if (tooMuch(folder)) throw new RoomError(400, TOO_MUCH)
  const { named, keys } = lookOver(folder, show)
  return { folder, hidden: named.slice(0, 200), keys: keys.slice(0, 200) }
}

/** The node that runs this, for the room. One in his home is copied once, node and npm alone, as its path has his name in it. The system's is in every room. */
async function toolsHere(keep: string): Promise<string | null> {
  const node = fs.realpathSync(process.execPath), dir = path.dirname(path.dirname(node)), home = fs.realpathSync(os.homedir())
  if (path.basename(path.dirname(node)) !== 'bin' || (/^\/(usr|bin)(\/|$)/.test(dir) && !dir.startsWith('/usr/local'))) return null
  if (!dir.startsWith(`${home}/`)) return dir
  const s = fs.statSync(node), to = path.join(fs.realpathSync(keep), `node-${process.versions.node}-${s.size}`)
  if (fs.existsSync(to)) return to
  const part = `${to}.${crypto.randomBytes(4).toString('hex')}`, packs = path.join(dir, 'lib/node_modules')
  fs.mkdirSync(path.join(part, 'bin'), { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(part, 'lib/node_modules'), { recursive: true })
  await fs.promises.copyFile(node, path.join(part, 'bin/node'), fs.constants.COPYFILE_FICLONE)
  for (const [name, starts] of [['npm', ['npm', 'npx']], ['corepack', ['corepack']]] as const) {
    if (!fs.existsSync(path.join(packs, name)) || fs.lstatSync(path.join(packs, name)).isSymbolicLink()) continue
    await run('cp', ['-R', path.join(packs, name), path.join(part, 'lib/node_modules', name)])
    for (const one of starts) if (fs.existsSync(path.join(packs, name, name === 'npm' ? `bin/${one}-cli.js` : `dist/${one}.js`))) fs.symlinkSync(name === 'npm' ? `../lib/node_modules/npm/bin/${one}-cli.js` : `../lib/node_modules/corepack/dist/${one}.js`, path.join(part, 'bin', one))
  }
  await fs.promises.rename(part, to).catch(async (error) => { await Room.remove(part); if (!fs.existsSync(to)) throw error })
  // Of an older node, once no room has it any more.
  for (const old of fs.readdirSync(keep)) if (old.startsWith('node-') && old !== path.basename(to) && Date.now() - fs.statSync(path.join(keep, old)).mtimeMs > 7 * 86_400_000) await Room.remove(path.join(keep, old))
  return to
}

let systemd: Promise<boolean> | null = null
const scoped = () => (systemd ??= run('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { timeout: 5_000 }).then(() => true, () => false))
