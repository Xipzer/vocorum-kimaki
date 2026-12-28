import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ConfigError } from './errors.ts'
import { IMAGE_TYPES, shrink } from './workspace-briefing.ts'

const refuse = (reason: string) => new ConfigError({ reason })
type Resolve = (file: string) => Promise<Error | { absolute: string; type: string; size: number }>
type Picture = { src: string; caption?: string }
type Mark = [x: number, y: number, thing: number]
export type Area = { w: number; h: number; tiles: Array<[x: number, y: number, src: string]>; marks: Mark[] }
type Thing = Record<string, unknown> & { name: string; pictures: Picture[] }
export type Compare = Record<string, unknown> & { things: Thing[]; area?: Area }

const MOST_THINGS = 8, MOST_PICTURES = 12
const KEYS = ['title', 'note', 'facts', 'things'], THING_KEYS = ['name', 'facts', 'good', 'bad', 'pick', 'pictures', 'place', 'at', 'links']
const fields = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

export function looksLikeCompare(value: unknown): boolean {
  const things = fields(value)?.['things']
  return Array.isArray(things) && things.length > 0 && things.every((t) => typeof fields(t)?.['name'] === 'string' || fields(fields(t)?.['facts']))
}

const PAGE = 25_000_000, SIDES = [1400, 1000, 700, 500], FEW_BYTES = 300_000, MOST_BYTES = 1_000_000, CARRIED = 6_000_000, FETCHED = 25_000_000
const PICTURES_MS = 60_000, PICTURE_MS = 20_000, AREA_MS = 20_000
type Read = { absolute: string; size: number }

async function picture(file: Read, most: number): Promise<string> {
  const type = IMAGE_TYPES[path.extname(file.absolute).toLowerCase()]
  if (!type) throw new Error('not a PNG, JPEG, GIF or WebP file')
  if (file.size > Math.min(FEW_BYTES, most)) {
    const small = await shrink(file.absolute, SIDES, most)
    if (small) return `data:image/jpeg;base64,${small.toString('base64')}`
    if (file.size > CARRIED) throw new Error('too large, and nothing here can make it smaller')
  }
  return `data:${type};base64,${(await fs.promises.readFile(file.absolute)).toString('base64')}`
}

const KEPT_BYTES = 200_000_000, HOUR = 3_600_000
async function kept(dir: string, url: string, fresh: number, get: () => Promise<{ bytes: Buffer; ext: string }>): Promise<Read> {
  const name = crypto.createHash('sha256').update(url).digest('hex'), names = await fs.promises.readdir(dir).catch((): string[] => [])
  const before = names.find((n) => n.startsWith(`${name}.`) && IMAGE_TYPES[path.extname(n)])
  const stat = before ? await fs.promises.stat(path.join(dir, before)).catch(() => null) : null
  const old = stat ? { absolute: path.join(dir, before!), size: stat.size } : null
  if (old && Date.now() - stat!.mtimeMs < fresh) return old
  try {
    const { bytes, ext } = await get()
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
    const absolute = path.join(dir, `${name}${ext}`), temp = path.join(dir, `${crypto.randomUUID()}.tmp`)
    await fs.promises.writeFile(temp, bytes, { mode: 0o600 })
    await fs.promises.rename(temp, absolute)
    if (old && old.absolute !== absolute) await fs.promises.rm(old.absolute, { force: true })
    return { absolute, size: bytes.length }
  } catch (error) {
    if (old) return old
    throw error
  }
}
export async function tidyKept(dir: string, most = KEPT_BYTES) {
  const names = await fs.promises.readdir(dir).catch((): string[] => [])
  const files = (await Promise.all(names.map(async (n) => ({ at: path.join(dir, n), stat: await fs.promises.stat(path.join(dir, n)).catch(() => null) })))).flatMap(({ at, stat }) => (stat ? [{ at, size: stat.size, time: stat.mtimeMs }] : []))
  let total = 0
  for (const { at, size, time } of files.sort((a, b) => b.time - a.time)) {
    const broken = at.endsWith('.tmp')
    if (!broken) total += size
    if (broken ? Date.now() - time > HOUR : total > most) await fs.promises.rm(at, { force: true })
  }
}

const typeOf = (b: Buffer) => (b.toString('latin1', 0, 4) === '\x89PNG' ? '.png' : b.toString('latin1', 0, 3) === '\xff\xd8\xff' ? '.jpg' : b.toString('latin1', 0, 4) === 'GIF8' ? '.gif' : b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? '.webp' : null)

async function fetched(url: string, until: number): Promise<{ bytes: Buffer; ext: string }> {
  const left = until - Date.now()
  if (left <= 0) throw new Error('no time left')
  const response = await fetch(url, { signal: AbortSignal.timeout(Math.min(PICTURE_MS, left)) })
  if (!response.ok || !response.body) throw new Error(`answered ${response.status}`)
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    if (size > FETCHED) throw new Error('is over 25 MB')
    parts.push(part)
  }
  const bytes = Buffer.concat(parts), ext = typeOf(bytes)
  if (!ext) throw new Error(`is ${(response.headers.get('content-type') ?? '').split(';')[0]!.trim() || 'something else'}, not a picture`)
  if (size <= FEW_BYTES) return { bytes, ext }
  const whole = path.join(os.tmpdir(), `kimaki-picture-${crypto.randomUUID()}${ext}`)
  try {
    await fs.promises.writeFile(whole, bytes, { mode: 0o600 })
    const small = await shrink(whole, SIDES, MOST_BYTES)
    return small ? { bytes: small, ext: '.jpg' } : { bytes, ext }
  } finally {
    await fs.promises.rm(whole, { force: true })
  }
}

async function named(value: unknown, folders: string[]): Promise<Array<{ at: string; caption?: string }>> {
  if (typeof value === 'string') {
    if (/^https:/.test(value) || IMAGE_TYPES[path.extname(value).toLowerCase()]) return [{ at: value }]
    for (const base of folders) {
      const folder = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : path.resolve(base, value)
      const names = await fs.promises.readdir(folder).catch(() => null)
      if (names) return names.filter((n) => IMAGE_TYPES[path.extname(n).toLowerCase()]).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((n) => ({ at: path.join(folder, n) }))
    }
    return [{ at: value }]
  }
  if (Array.isArray(value)) return (await Promise.all(value.map(async (one) => {
    const own = fields(one), at = own?.['path'] ?? own?.['file'] ?? own?.['url'] ?? own?.['src']
    return typeof at === 'string' ? [{ at, ...(typeof own!['caption'] === 'string' && { caption: own!['caption'] }) }] : named(one, folders)
  }))).flat()
  const kinds = fields(value)
  return kinds ? (await Promise.all(Object.entries(kinds).map(async ([caption, of]) => (await named(of, folders)).map((p) => ({ ...p, caption }))))).flat() : []
}

async function eachOf<T>(all: T[], atOnce: number, work: (one: T) => Promise<void>) {
  const left = all.values()
  await Promise.all(Array.from({ length: atOnce }, async () => { for (const one of left) await work(one) }))
}


const TILE = 256, AREA = { w: 800, h: 600 }, EDGE = 50
async function tile(dir: string, z: number, x: number, y: number, end: AbortSignal): Promise<string> {
  const url = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
  const file = await kept(dir, url, 30 * 24 * HOUR, async () => {
    const response = await fetch(url, { headers: { 'user-agent': 'Vocorum (+https://github.com/Xipzer/vocorum)' }, signal: end })
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!response.ok || typeOf(bytes) !== '.png') throw new Error(`answered ${response.status}`)
    return { bytes, ext: '.png' }
  })
  return `data:image/png;base64,${(await fs.promises.readFile(file.absolute)).toString('base64')}`
}
const placed = (at: unknown): at is [number, number] => Array.isArray(at) && at.length === 2 && at.every((n) => typeof n === 'number' && Number.isFinite(n)) && Math.abs(at[0]) <= 85 && Math.abs(at[1]) <= 180
export async function areaOf(places: Array<unknown>, store: string): Promise<Area | null> {
  const known = places.flatMap((at, thing) => (placed(at) ? [{ at, thing }] : []))
  if (known.length < 2) return null
  const on = ([north, east]: [number, number], z: number) => [((east + 180) / 360) * 2 ** z * TILE, ((1 - Math.asinh(Math.tan((north * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z * TILE] as const
  for (let z = 16; z >= 2; z--) {
    const all = known.map(({ at }) => on(at, z)), xs = all.map(([x]) => x), ys = all.map(([, y]) => y)
    const [left, right, top, foot] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
    if (z > 2 && (right - left > AREA.w - 2 * EDGE || foot - top > AREA.h - 2 * EDGE)) continue
    const x0 = Math.round((left + right - AREA.w) / 2), y0 = Math.round((top + foot - AREA.h) / 2), wanted: Array<[number, number]> = []
    for (let x = Math.floor(x0 / TILE); x * TILE < x0 + AREA.w; x++) for (let y = Math.max(0, Math.floor(y0 / TILE)); y * TILE < y0 + AREA.h && y < 2 ** z; y++) wanted.push([x, y])
    const made: Area = { ...AREA, tiles: [], marks: all.map(([x, y], i) => [Math.round(x - x0), Math.round(y - y0), known[i]!.thing]) }, end = AbortSignal.timeout(AREA_MS)
    try {
      await eachOf(wanted, 2, async ([x, y]) => void made.tiles.push([x * TILE - x0, y * TILE - y0, await tile(store, z, ((x % 2 ** z) + 2 ** z) % 2 ** z, y, end)]))
    } catch {
      return null
    }
    made.tiles.sort(([ax, ay], [bx, by]) => ay - by || ax - bx)
    return made
  }
  return null
}


export async function readCompare({ absolute, directory, resolve, store, pictures = 'all', patience = PICTURES_MS }: { absolute: string; directory: string; resolve: Resolve; store: string; patience?: number; pictures?: 'all' | 'first' }): Promise<Error | { compare: Compare; notes: string[] } | { document: string } | null> {
  let value: unknown
  try {
    value = JSON.parse(await fs.promises.readFile(absolute, 'utf8'))
  } catch {
    return null
  }
  if (!looksLikeCompare(value)) return null
  const said = fields(value)!, listed = said['things'] as unknown[], notes: string[] = []
  if (listed.length < 2 || listed.length > MOST_THINGS) return { document: `Published as a document: a ready page compares 2 to ${MOST_THINGS} things, and this has ${listed.length}` }
  const nameless = listed.findIndex((t) => typeof fields(t)?.['name'] !== 'string' || !(fields(t)!['name'] as string).trim())
  if (nameless >= 0) return refuse(`Thing ${nameless + 1} has no "name".`)
  const strange = [...Object.keys(said).filter((k) => !KEYS.includes(k)), ...new Set(listed.flatMap((t) => Object.keys(fields(t)!).filter((k) => !THING_KEYS.includes(k))))]
  if (strange.length) notes.push(`Not drawn, no such field: ${strange.slice(0, 8).join(', ')}`)
  const names = listed.map((t) => String(fields(t)!['name'])), at = listed.map((t) => fields(t)!['at'])
  const order = Array.isArray(said['facts']) ? said['facts'].map((f) => (typeof f === 'string' ? f : String(fields(f)?.['name'] ?? '')).trim()) : []
  const has = new Set(listed.flatMap((t) => Object.keys(fields(fields(t)!['facts']) ?? {}).map((k) => k.trim())))
  const beside = order.length ? [...has].filter((k) => !order.includes(k)) : [], nobody = order.filter((k) => !has.has(k))
  if (beside.length) notes.push(`Facts of things that the list "facts" does not name, drawn last: ${beside.slice(0, 8).join(', ')}`)
  if (nobody.length) notes.push(`In the list "facts", but no thing has it: ${nobody.slice(0, 8).join(', ')}`)
  const wrongBest = (Array.isArray(said['facts']) ? said['facts'] : []).filter((f) => fields(f)?.['best'] !== undefined && !['low', 'high'].includes(String(fields(f)!['best'])))
  if (wrongBest.length) notes.push('"best" is "low" or "high"')
  const nowhere = names.filter((_, i) => at[i] !== undefined && !placed(at[i]))
  if (nowhere.length) notes.push(`"at" is two numbers, [north, east]; not used: ${nowhere.join(', ')}`)
  const folders = [directory, path.dirname(absolute)]
  const found = async (name: string) => {
    const here = await resolve(name)
    return here instanceof Error && !/^[~/]/.test(name) ? resolve(path.join(folders[1]!, name)) : here
  }
  try {
    const wanted = await Promise.all(listed.map((t) => named(fields(t)!['pictures'], folders)))
    const empty = names.filter((_, i) => fields(listed[i])!['pictures'] !== undefined && !wanted[i]!.length)
    if (empty.length) notes.push(`No pictures found where "pictures" says: ${empty.join(', ')}`)
    const missing: string[] = [], loaded: Array<Array<Picture | null>> = wanted.map(() => [])
    for (const [i, all] of wanted.entries()) if (pictures === 'all' && all.length > MOST_PICTURES) notes.push(`${fields(listed[i])!['name']}: ${MOST_PICTURES} of ${all.length} pictures shown`)
    const asked = wanted.flatMap((all, thing) => all.slice(0, pictures === 'first' ? 1 : MOST_PICTURES).map((p, n) => ({ ...p, thing, n }))).sort((a, b) => a.n - b.n)
    const most = Math.min(MOST_BYTES, Math.floor((PAGE * 0.7) / Math.max(1, asked.length))), until = Date.now() + patience
    let total = 0
    await eachOf(asked, 4, async ({ at, caption, thing, n }) => {
      try {
        const file = /^https:/.test(at) ? await kept(store, at, HOUR, () => fetched(at, until)) : await found(at)
        if (file instanceof Error) throw new Error('not found, or not where a picture may be read from')
        const src = await picture(file, most)
        if (total + src.length > PAGE) throw new Error('the page is full')
        total += src.length
        loaded[thing]![n] = { src, ...(caption && { caption }) }
      } catch (error) {
        loaded[thing]![n] = null
        const why = error instanceof Error && error.name === 'TimeoutError' ? 'no time left' : error instanceof Error ? error.message.slice(0, 80) : 'failed'
        missing.push(`${fields(listed[thing])!['name']}, ${at.slice(0, 120)} (${why})`)
      }
    })
    if (missing.length) notes.push(`Pictures left out: ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''}`)
    const area = pictures === 'all' ? await areaOf(at, store) : null
    if (pictures === 'all' && !area && at.filter(placed).length > 1) notes.push('No picture of the area: the map did not answer')
    const things = listed.map((t, i): Thing => ({ ...fields(t)!, name: fields(t)!['name'] as string, pictures: loaded[i]!.filter((p) => p !== null) }))
    return { compare: { ...said, things, ...(area && { area }) }, notes }
  } finally {
    await tidyKept(store).catch(() => {})
  }
}

export function comparePage(compare: Compare): string {
  const title = String(compare['title'] ?? compare.things.map((t) => t.name).join(', ')).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/kit/v3/kit.css">
<script type="module" src="/kit/v3/kit.js"></script>
<script type="module" src="/kit/v3/compare.js"></script>
<style>@keyframes late { from { visibility: hidden } } [data-vk-compare-else] { animation: late 0s 5s both }</style>
</head>
<body class="vk">
<main class="vk-page">
<script type="application/json" data-vk-compare>${JSON.stringify(compare).replace(/</g, '\\u003c')}</script>
<p class="vk-muted" data-vk-compare-else>The comparison did not load. Open this page again, or ask for it in the chat.</p>
</main>
</body>
</html>
`
}

export function compareText(compare: Compare, room: number): string {
  const order = (Array.isArray(compare['facts']) ? compare['facts'] : []).map((f) => (typeof f === 'string' ? f : String(fields(f)?.['name'] ?? '')))
  const lines = compare.things.map((t, i) => {
    const facts = fields(t['facts']) ?? {}, first = [...new Set([...order, ...Object.keys(facts)])].filter((k) => facts[k] !== undefined).slice(0, 4).map((k) => `${k} ${String(facts[k])}`)
    return [`**${i + 1}. ${t.name}**${t['pick'] === true ? ' (my pick)' : ''}`, first.join(' · '), [t['good'], t['bad']].filter((w) => typeof w === 'string').join(' ')].filter(Boolean).join('\n')
  })
  const text = lines.join('\n\n')
  return text.length > room ? `${text.slice(0, room - 40)}…\n(the rest: open it in Vocorum)` : text
}
export function compareFiles(compare: Compare, most: number): Array<{ attachment: Buffer; name: string }> {
  let total = 0
  return compare.things.flatMap((t, i) => {
    const found = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(t.pictures[0]?.src ?? ''), attachment = found && Buffer.from(found[2]!, 'base64')
    if (!attachment || total + attachment.length > most) return []
    total += attachment.length
    return [{ attachment, name: `${i + 1}-${t.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.${found[1] === 'jpeg' ? 'jpg' : found[1]}` }]
  })
}
