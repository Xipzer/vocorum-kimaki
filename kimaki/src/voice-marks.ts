export type VoiceMark = { at: number; n: number }

const RATE = 16_000
const WINDOW_S = 45
const SNAP_S = 0.15
const MOST = 100
export const MARKS_MS = 20_000
const AT_ONCE = 3
const MAY_DIFFER = 0.25

export function readVoiceMarks(raw: unknown, files: number): VoiceMark[] {
  const marks = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['voice_marks'] : undefined
  if (!Array.isArray(marks)) return []
  return marks.slice(0, MOST).flatMap((mark): VoiceMark[] => {
    const { at, n } = (mark ?? {}) as Record<string, unknown>
    return typeof at === 'number' && at >= 0 && Number.isFinite(at) && Number.isInteger(n) && (n as number) >= 1 && (n as number) <= files ? [{ at, n: n as number }] : []
  }).sort((a, b) => a.at - b.at)
}

type Word = { is: string; end: number }

function wordsOf(text: string): Word[] {
  const words: Word[] = []
  for (const { segment, index, isWordLike } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
    const last = words.at(-1)
    if (isWordLike) words.push({ is: segment.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), end: index + segment.length })
    else if (last && last.end === index && /^[^\s([{"“‘«]+$/u.test(segment)) last.end = index + segment.length
  }
  return words
}

export function endOf(whole: readonly string[], heard: readonly string[], fromStart = true): number | null {
  if (!heard.length) return null
  let row = whole.map(() => 0)
  row.push(0)
  if (fromStart) row = row.map((_, i) => i)
  for (const [j, word] of heard.entries()) {
    const next = [j + 1]
    for (let i = 1; i <= whole.length; i++) next.push(Math.min(row[i - 1]! + (whole[i - 1] === word ? 0 : 1), row[i]! + 1, next[i - 1]! + 1))
    row = next
  }
  const least = Math.min(...row)
  if (least > Math.max(1, heard.length * MAY_DIFFER)) return null
  const near = fromStart ? heard.length : row.lastIndexOf(least)
  return row.reduce((best, cost, i) => (cost === least && (best < 0 || Math.abs(i - near) < Math.abs(best - near)) ? i : best), -1)
}

function quietNear(samples: Int16Array, at: number): number {
  const half = RATE * 0.015
  let best = at, least = Infinity
  for (let t = at - SNAP_S; t <= at + SNAP_S; t += 0.01) {
    const from = Math.round(t * RATE - half), to = Math.round(t * RATE + half)
    if (from < 0 || to > samples.length) continue
    let sum = 0
    for (let i = from; i < to; i++) sum += samples[i]! ** 2
    sum *= 1 + Math.abs(t - at) / SNAP_S
    if (sum < least) [best, least] = [t, sum]
  }
  return best
}

const loudness = (samples: Int16Array) => Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / Math.max(1, samples.length))

function forSpeech(pcm: Buffer): Int16Array {
  const out = new Int16Array(Math.floor(pcm.length / 6))
  for (let i = 0; i < out.length; i++) out[i] = Math.round((pcm.readInt16LE(i * 6) + pcm.readInt16LE(i * 6 + 2) + pcm.readInt16LE(i * 6 + 4)) / 3)
  return out
}

export type Hear = (pcm: Buffer, rate: number) => Promise<string | null>

export async function placeMarks({ text, marks, name, pcm, hear, late }: { text: string; marks: readonly VoiceMark[]; name: (n: number) => string; pcm: Buffer | null; hear: Hear; late: AbortSignal }): Promise<string> {
  if (!marks.length) return text
  const words = wordsOf(text), said = words.map((word) => word.is)
  const samples = pcm && forSpeech(pcm), all = samples && loudness(samples)
  const parts = new Map<string, { from: number; to: number; place: number | null }>()
  const places = marks.map(({ at }): { place: number | null } => {
    if (!samples || !all) return { place: null }
    if (at * RATE >= samples.length) return { place: words.length }
    const cut = quietNear(samples, at + 0.1), to = Math.round(cut * RATE), from = cut > WINDOW_S ? Math.round(quietNear(samples, cut - WINDOW_S) * RATE) : 0
    if (!from && loudness(samples.subarray(from, to)) < all * 0.1) return { place: 0 }
    const key = `${from}-${to}`, part = parts.get(key) ?? { from, to, place: null }
    parts.set(key, part)
    return part
  })
  const placeOf = async ({ from, to }: { from: number; to: number }): Promise<number | null> => {
    const part = samples!.subarray(from, to)
    const sound = Buffer.alloc(part.length * 2 + RATE)
    part.forEach((v, i) => sound.writeInt16LE(v, i * 2))
    const heard = await hear(sound, RATE).catch(() => null)
    return heard ? endOf(said, wordsOf(heard).map((word) => word.is), !from) : null
  }
  const waiting = [...parts.values()]
  const some = async () => {
    for (let part; !late.aborted && (part = waiting.shift()); ) {
      const place = await placeOf(part)
      if (!late.aborted) part.place = place
    }
  }
  const ended = new Promise<void>((done) => late.addEventListener('abort', () => done(), { once: true }))
  await Promise.race([Promise.all(Array.from({ length: AT_ONCE }, some)), ended])
  let least = 0
  const at = new Map<number, string[]>(), behind: string[] = []
  marks.forEach((mark, i) => {
    const { place } = places[i]!, label = `[${name(mark.n)}]`
    if (place === null) return void behind.push(label)
    least = Math.max(least, place)
    at.set(least, [...(at.get(least) ?? []), label])
  })
  let out = '', done = 0
  const put = (labels: string[]) => { out += `${out && !/\s$/.test(out) ? ' ' : ''}${labels.join(' ')}` }
  if (at.has(0)) put(at.get(0)!)
  words.forEach((word, i) => {
    const labels = at.get(i + 1)
    if (!labels) return
    const part = text.slice(done, word.end)
    out += `${out && !done && !/^\s/.test(part) ? ' ' : ''}${part}`
    done = word.end
    put(labels)
  })
  const rest = text.slice(done)
  out += `${out && rest && !/^\s/.test(rest) ? ' ' : ''}${rest}`
  if (behind.length) put(behind)
  return out
}
