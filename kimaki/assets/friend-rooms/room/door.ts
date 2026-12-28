// The one way out of a room: registries of packages, by name, over https. The name is asked for twice, in CONNECT and in the first
// words of TLS, as many other sites stand behind the same addresses. What is said after that no door can read.
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

/** Sites a room may reach: where packages come from. */
export const REGISTRIES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'static.crates.io', 'index.crates.io', 'proxy.golang.org', 'sum.golang.org', 'rubygems.org']
const HELLO = 64_000

/** The site a TLS greeting names. Null: more is to come. False: none, or one that hides another. */
export function greeted(b: Buffer): string | null | false {
  // The greeting may be cut into several records.
  const parts: Buffer[] = []
  for (let at = 0; ; ) {
    if (b.length > at && b[at] !== 22) return false
    if (b.length < at + 5) return null
    const long = b.readUInt16BE(at + 3)
    if (b.length < at + 5 + long) return null
    parts.push(b.subarray(at + 5, at + 5 + long)); at += 5 + long
    const all = Buffer.concat(parts)
    if (all.length < 4) continue
    if (all[0] !== 1) return false
    if (all.length >= 4 + all.readUIntBE(1, 3)) { try { return named(all.subarray(4, 4 + all.readUIntBE(1, 3))) } catch { return false } }
  }
}
function named(h: Buffer): string | false {
  let at = 34, name: string | false = false
  at += 1 + h.readUInt8(at); at += 2 + h.readUInt16BE(at); at += 1 + h.readUInt8(at)
  const end = at + 2 + h.readUInt16BE(at)
  if (end !== h.length) return false
  for (at += 2; at < end; ) {
    const kind = h.readUInt16BE(at), long = h.readUInt16BE(at + 2), x = h.subarray(at + 4, at + 4 + long)
    at += 4 + long
    // One name in the open and another one encrypted.
    if (kind === 0xfe0d) return false
    if (kind === 0) { if (name !== false || x.readUInt8(2) !== 0 || x.readUInt16BE(3) !== x.length - 5) return false; name = x.toString('latin1', 5).toLowerCase() }
  }
  return at === end ? name : false
}

export class Door {
  private server = http.createServer((_q, r) => { r.writeHead(403).end('Only package registries can be reached from here.') })
  private open = new Set<net.Socket>()
  /** What was asked for, in order, those refused with a word before them. */
  readonly asked: string[] = []
  at = ''
  constructor(may: readonly string[] = REGISTRIES) {
    const note = (what: string) => { if (this.asked.length < 200 && !this.asked.includes(what)) this.asked.push(what) }
    this.server.on('connect', (q, raw, head) => {
      const c = raw as net.Socket, [host = '', port] = (q.url ?? '').toLowerCase().split(':')
      this.open.add(c); c.on('close', () => this.open.delete(c)); c.on('error', () => c.destroy())
      const ok = may.includes(host) && port === '443'
      note(`${ok ? '' : 'refused '}${host.slice(0, 200)}`)
      if (!ok) return void c.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      c.write('HTTP/1.1 200 OK\r\n\r\n')
      const slow = setTimeout(() => c.destroy(), 20_000)
      let got = head
      const read = (more: Buffer) => {
        got = Buffer.concat([got, more])
        const name = got.length > HELLO ? false : greeted(got)
        if (name === null) return
        clearTimeout(slow); c.off('data', read)
        if (name !== host) { note(`refused ${name === false ? `something that is not https, at ${host}` : name.replace(/[^a-z0-9.-]/g, '?').slice(0, 200)}`); return void c.destroy() }
        c.pause()
        const o = net.connect(443, host, () => { o.write(got); o.pipe(c); c.pipe(o) })
        o.on('error', () => c.destroy()); o.on('close', () => c.destroy()); c.on('close', () => o.destroy())
      }
      c.on('close', () => clearTimeout(slow))
      c.on('data', read)
      if (head.length) read(Buffer.alloc(0))
    })
  }
  get refused() { return this.asked.filter((a) => a.startsWith('refused ')).map((a) => a.slice(8)) }
  /** A socket's path, or a port of this computer where a room cannot be shown a socket. */
  async listen(socket?: string) {
    // A socket's name can have about 100 letters, and the room's folder may lie deep: so it is named from its own folder (Linux alone).
    const dir = socket ? fs.openSync(path.dirname(socket), fs.constants.O_RDONLY) : null
    try {
      if (socket) fs.rmSync(socket, { force: true })
      await new Promise<void>((ok, no) => { this.server.once('error', no); socket ? this.server.listen(`/proc/self/fd/${dir}/${path.basename(socket)}`, ok) : this.server.listen(0, '127.0.0.1', ok) })
    } finally { if (dir !== null) fs.closeSync(dir) }
    this.at = socket ?? String((this.server.address() as net.AddressInfo).port)
  }
  close() { this.server.close(); for (const c of this.open) c.destroy() }
}
