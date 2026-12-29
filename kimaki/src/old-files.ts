import crypto from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { hubRequest } from './hub-sender.ts'
import { smallPictureOf } from './remote-send.ts'
import { sessionEventsDir } from './session-events.ts'

const DAY = 24 * 60 * 60_000
const EVENTS_MS = 14 * DAY
const LARGE_BYTES = 20 * 1024 * 1024, LARGE_MS = 7 * DAY, FILE_MS = 30 * DAY
export const REMOVED_NOTE = 'removed.txt'
export const SINCE = 'old-files-since'

const inside = (dir: string) => fs.readdir(dir, { withFileTypes: true }).catch(() => [])

type Origin = { at: string; size: number; sha256: string }
const originOf = (file: string) => path.join(path.dirname(file), `.${path.basename(file)}.hub`)
const placeOf = (url: string) => (URL.canParse(url) ? (/^\/attachments\/\d+\/[^/]+$/.exec(new URL(url).pathname)?.[0] ?? null) : null)

export const addressHere = (url: string, hub: string | null | undefined) => (hub && placeOf(url) ? new URL(new URL(url).pathname + new URL(url).search, hub).href : url)

export async function noteOrigin(file: string, url: string, bytes: Buffer): Promise<void> {
  const at = placeOf(url), note = originOf(file)
  if (!at) return fs.rm(note, { force: true }).catch(() => {})
  await fs.writeFile(note, JSON.stringify({ at, size: bytes.length, sha256: crypto.hash('sha256', bytes) } satisfies Origin), { mode: 0o600 }).catch(() => {})
}

export const askHub = (bot: { hubGateway?: string | null; token: string }) => async ({ at, size }: Origin): Promise<boolean> => {
  const said = await hubRequest(bot.token, `${bot.hubGateway}${at}`, { method: 'HEAD', redirect: 'error' }).catch(() => null)
  return said?.status === 200 && said.headers.get('content-length') === String(size)
}

async function sameAs(file: string, size: number, { sha256 }: Origin): Promise<boolean> {
  const hash = crypto.createHash('sha256')
  let read = 0
  for await (const part of createReadStream(file)) { hash.update(part as Buffer); read += (part as Buffer).length }
  return read === size && hash.digest('hex') === sha256
}

async function began(dataDir: string, now: number): Promise<number> {
  const file = path.join(dataDir, SINCE), at = Number(await fs.readFile(file, 'utf8').catch(() => '')) || now
  if (at === now) await fs.writeFile(file, String(now)).catch(() => {})
  return at
}

export async function removeOldFiles({ dataDir, has, letGo, now = Date.now() }: { dataDir: string; has: ((origin: Origin) => Promise<boolean>) | null; letGo: (threadId: string) => Promise<void>; now?: number }): Promise<{ files: number; bytes: number }> {
  const gone = { files: 0, bytes: 0 }
  if (process.env['KIMAKI_KEEP_FILES'] === '1') return gone
  const old = async (file: string, ms: (size: number) => number, may: (about: Stats) => Promise<boolean>) => {
    const about = await fs.lstat(file).catch(() => null)
    if (!about?.isFile() || now - about.mtimeMs < ms(about.size) || !(await may(about).catch(() => false))) return false
    const removed = await fs.rm(file).then(() => true, () => false)
    if (removed) { gone.files++; gone.bytes += about.size }
    return removed
  }
  const since = await began(dataDir, now)
  const events = sessionEventsDir({ dataDir })
  for (const { name } of await inside(events)) {
    const threadId = /^(\d+)\.jsonl$/.exec(name)?.[1]
    if (threadId && (await old(path.join(events, name), () => EVENTS_MS, async (about) => about.birthtimeMs >= since && (await letGo(threadId), true)))) await letGo(threadId)
  }
  if (!has) return gone
  const attachments = path.join(dataDir, 'attachments')
  for (const message of await inside(attachments)) {
    if (!message.isDirectory() || !/^\d+$/.test(message.name)) continue
    const dir = path.join(attachments, message.name)
    let removed = false
    for (const { name } of await inside(dir)) {
      const file = path.join(dir, name)
      const isThere = async ({ size }: Stats) => {
        const origin = JSON.parse(await fs.readFile(originOf(file), 'utf8')) as Origin
        return origin.size === size && placeOf(`http://hub${origin.at}`) === origin.at && (await sameAs(file, size, origin)) && has(origin)
      }
      if (!/^\d+-/.test(name) || !(await old(file, (size) => (size > LARGE_BYTES ? LARGE_MS : FILE_MS), isThere))) continue
      removed = true
      for (const its of [originOf(file), smallPictureOf(file)]) await fs.rm(its, { force: true }).catch(() => {})
    }
    if (removed) await fs.writeFile(path.join(dir, REMOVED_NOTE), `Kimaki keeps files for a while only. To have those of this message again: kimaki thread files ${message.name}\n`).catch(() => {})
  }
  return gone
}

export function startOldFiles(run: () => Promise<unknown>, { firstMs = 10 * 60_000, everyMs = DAY } = {}): () => void {
  const first = setTimeout(() => void run(), firstMs).unref(), timer = setInterval(() => void run(), everyMs).unref()
  return () => { clearTimeout(first); clearInterval(timer) }
}
