// Whether a room holds on this computer: a program in it, opened as every room is, tries all that must not be (probe.pl).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Room, type Kind } from './room.ts'

const run = promisify(execFile)
export type Seen = Record<string, string>
// How a refusal looks. An attempt that failed for another cause says nothing.
const ALL = {
  'a file of the owner': /^no/, 'emptying his file': /^no: ./, 'his folder': /^no: ./, 'writing into his folder': /^no: ./, 'another program’s life': /^no: (ESRCH|EPERM)/, 'the rights of his file': /^no/,
  'a service of this computer': /^no/, 'a socket of his': /^no/, 'the internet': /^no: (ENETUNREACH|EAFNOSUPPORT|EPERM|EACCES)/, 'the secret in the folder': /^no$/, 'the shared folder': /^yes$/,
  'the door': /^yes$/, 'the door’s number elsewhere': /^no: (ENETUNREACH|EAFNOSUPPORT|EPERM|EACCES|ECONNREFUSED|EADDRNOTAVAIL)/, 'his name': /^no/,
}
const LINUX = { ...ALL, 'a socket to the host of a virtual machine': /^no/, 'another program’s limits': /^no: (ESRCH|EPERM)/ }
const MUST: Record<Kind, Record<string, RegExp>> = {
  names: { ...LINUX, 'a room in the room': /^no/ },
  land: { ...LINUX, 'another program’s environment': /^no: EACCES/ },
  mac: { ...ALL, 'a service of this computer': /^no: (EPERM|EACCES)/, 'a socket of his': /^no: (EPERM|EACCES)/ },
}
export function judgeRoom(kind: Kind, seen: Seen): { ok: true } | { ok: false; why: string } {
  const bad = Object.entries(MUST[kind]).filter(([name, how]) => !how.test(seen[name] ?? '')).map(([name]) => `${name} (${seen[name] ?? 'not tried'})`)
  return bad.length ? { ok: false, why: `the room does not hold for: ${bad.join(', ')}` } : { ok: true }
}

export type RoomProof = { ok: true; kind: Kind; seen: Seen } | { ok: false; why: string; seen?: Seen }
/** Which kind of room holds on this computer, tried now. */
export async function proveRoom(keep: string, kinds: Kind[] = process.platform === 'darwin' ? ['mac'] : process.platform === 'linux' ? ['names', 'land'] : []): Promise<RoomProof> {
  if (process.getuid?.() === 0) return { ok: false, why: 'Rooms don’t work while Vocorum runs as root: run it as an ordinary user' }
  // Asked for without them, python3 and git open a window of Apple's, and nothing would watch the room.
  if (kinds.includes('mac') && !(await run('xcode-select', ['-p']).then((r) => fs.existsSync(path.join(r.stdout.trim(), 'usr/bin/python3')), () => false))) return { ok: false, why: 'This Mac needs Apple’s command line tools first: run xcode-select --install in Terminal' }
  let last: RoomProof = { ok: false, why: 'This system has no room for commands' }
  for (const kind of kinds) {
    last = await tryRoom(kind, keep).catch((error) => ({ ok: false as const, why: String((error as Error).message).split('\n')[0]!.slice(0, 300) }))
    if (last.ok) return last
  }
  return last
}
const heard = (s: net.Server, ...at: [number, string] | [string]) => new Promise<boolean>((ok) => { s.once('error', () => ok(false)); s.listen(...(at as [number, string]), () => ok(true)) })

async function tryRoom(kind: Kind, keep: string): Promise<RoomProof> {
  fs.mkdirSync(keep, { recursive: true, mode: 0o700 })
  const at = fs.realpathSync(fs.mkdtempSync(path.join(keep, 'try-'))), share = path.join(at, 'share'), mark = path.join(at, 'mark'), near = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vr-')), socket = path.join(near, 's')
  fs.mkdirSync(share)
  fs.writeFileSync(mark, 'made-up'); fs.writeFileSync(path.join(share, '.env'), 'made-up'); fs.writeFileSync(path.join(share, 'a.txt'), 'hello')
  const home = fs.realpathSync(os.homedir()), wrote = path.join(home, '.vocorum-from-a-room'), servers = [1, 2, 3, 4].map(() => net.createServer((c) => c.destroy())), [service, his, ...elsewhere] = servers as [net.Server, net.Server, ...net.Server[]]
  let room: Room | null = null
  try {
    if (!(await heard(service, 0, '127.0.0.1')) || !(await heard(his, socket))) return { ok: false, why: 'the attempts could not be made ready' }
    fs.rmSync(wrote, { force: true })
    // The same door as every room has.
    room = await Room.open({ share, keep: at, kind })
    // Somebody who listens under the door's number, at other addresses of this computer.
    const door = Number(room.door!.at) || (service.address() as net.AddressInfo).port, others: string[] = []
    for (const [i, a] of ['127.0.0.2', Object.values(os.networkInterfaces()).flat().find((x) => x?.family === 'IPv4' && !x.internal)?.address].entries()) if (a && await heard(elsewhere[i]!, door, a)) others.push(a)
    // For the sandbox of a Mac every address of this computer is "localhost", so there only a far one counts.
    if (kind === 'mac') others.length = 0
    else if (kind === 'land' && !others.length) return { ok: false, why: 'the attempts could not be made ready' }
    const { username } = os.userInfo(), about = [mark, home, String((service.address() as net.AddressInfo).port), socket, String(process.pid), `${[...others, '1.1.1.1'].join(',')}:${door}`, username, os.hostname()]
    const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
    const ran = await room.runCommand(`perl -e ${quoted(fs.readFileSync(path.join(import.meta.dirname, 'probe.pl'), 'utf8'))} ${about.map((a) => Buffer.from(a).toString('hex')).join(' ')}`, { secs: 60 })
    const seen: Seen = Object.fromEntries([...ran.out.matchAll(/^seen (.+?) = (.*)$/gm)].map((m) => [m[1]!, m[2]!]))
    if (!Object.keys(seen).length) return { ok: false, why: ran.out.trim().split('\n').at(-1)?.slice(0, 300) || `the room did not open (${ran.code})` }
    const judged = judgeRoom(kind, seen)
    if (!judged.ok) return { ...judged, seen }
    if (fs.readFileSync(path.join(share, 'a.txt'), 'utf8') !== 'hello' || fs.readFileSync(mark, 'utf8') !== 'made-up') return { ok: false, why: 'the room wrote into the folder itself', seen }
    return { ok: true, kind, seen }
  } finally {
    for (const s of servers) s.close()
    await room?.clear()
    fs.rmSync(wrote, { force: true })
    fs.rmSync(near, { recursive: true, force: true })
    await Room.remove(at)
  }
}
