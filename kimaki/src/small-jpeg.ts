import { Resvg } from '@resvg/resvg-js'

const MOST_POINTS = 51_000_000

type Seen = { mime: string; width: number; height: number; turn: number }
function seen(b: Buffer): Seen | null {
  if (b.length < 26) return null
  if (b.toString('latin1', 1, 4) === 'PNG') return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20), turn: 1 }
  if (b.toString('latin1', 0, 4) === 'GIF8') return { mime: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8), turn: 1 }
  if (b.readUInt16BE(0) !== 0xffd8) return null
  let turn = 1
  for (let at = 2; at + 10 <= b.length && b[at] === 0xff;) {
    const kind = b[at + 1]!, length = b.readUInt16BE(at + 2)
    if (kind === 0xff) { at++; continue }
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return b[at + 9] === 4 ? null : { mime: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5), turn }
    if (kind === 0xe1 && b.toString('latin1', at + 4, at + 8) === 'Exif') turn = turnOf(b.subarray(at + 10, at + 2 + length))
    at += 2 + length
  }
  return null
}
function turnOf(tiff: Buffer): number {
  if (tiff.length < 14) return 1
  const little = tiff.toString('latin1', 0, 2) === 'II', u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const first = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  if (first + 2 > tiff.length) return 1
  for (let i = 0, at = first + 2; i < u16(first) && at + 12 <= tiff.length; i++, at += 12) {
    if (u16(at) === 0x0112) return u16(at + 8) >= 1 && u16(at + 8) <= 8 ? u16(at + 8) : 1
  }
  return 1
}
const UPRIGHT: Array<(w: number, h: number) => number[]> = [
  () => [1, 0, 0, 1, 0, 0], (w) => [-1, 0, 0, 1, w, 0], (w, h) => [-1, 0, 0, -1, w, h], (_, h) => [1, 0, 0, -1, 0, h],
  () => [0, 1, 1, 0, 0, 0], (_, h) => [0, 1, -1, 0, h, 0], (w, h) => [0, -1, -1, 0, h, w], (w) => [0, -1, 1, 0, 0, w],
]

export function smallJpeg(bytes: Buffer, side: number): Buffer | null {
  const is = seen(bytes)
  if (!is || !is.width || !is.height || is.width * is.height > MOST_POINTS) return null
  const scale = Math.min(1, side / Math.max(is.width, is.height)), to = (n: number) => Math.max(1, Math.round(n * scale))
  const times = Math.max(1, Math.floor(1 / scale)), w = to(is.width) * times, h = to(is.height) * times
  if (w * h > 2 * MOST_POINTS) return null
  const [across, down] = is.turn > 4 ? [h, w] : [w, h]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${across}" height="${down}"><image width="${w}" height="${h}" preserveAspectRatio="none" transform="matrix(${UPRIGHT[is.turn - 1]!(w, h).join(' ')})" href="data:${is.mime};base64,${bytes.toString('base64')}"/></svg>`
  const drawn = new Resvg(svg, { font: { loadSystemFonts: false } }).render().pixels
  const width = across / times, height = down / times, rgb = Buffer.alloc(width * height * 3), each = times * times
  let any = 0
  for (let y = 0, o = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let v = 0; v < times; v++) for (let u = 0, at = ((y * times + v) * across + x * times) * 4; u < times; u++, at += 4) { r += drawn[at]!; g += drawn[at + 1]!; b += drawn[at + 2]!; a += drawn[at + 3]! }
      const white = 255 * each - a
      rgb[o++] = (r + white) / each; rgb[o++] = (g + white) / each; rgb[o++] = (b + white) / each
      any |= a
    }
  }
  return any ? encodeJpeg(rgb, width, height, 82) : null
}

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]
const LIGHT = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99]
const COLOUR = Array.from({ length: 64 }, (_, i) => ({ 0: 17, 1: 18, 2: 24, 3: 47, 8: 18, 9: 21, 10: 26, 11: 66, 16: 24, 17: 26, 18: 56, 24: 47, 25: 66 })[i] ?? 99)
const DC = { counts: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], values: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) }
const AC = {
  counts: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125],
  values: Buffer.from('01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa', 'hex'),
}
const codes = ({ counts, values }: typeof DC) => {
  const out: Array<[code: number, bits: number]> = []
  let code = 0, k = 0
  counts.forEach((n, i) => { for (let j = 0; j < n; j++) out[values[k++]!] = [code++, i + 1]; code <<= 1 })
  return out
}
const COSINES = Float64Array.from({ length: 64 }, (_, i) => Math.cos(((2 * (i & 7) + 1) * (i >> 3) * Math.PI) / 16) * (i < 8 ? Math.SQRT1_2 : 1) / 2)

function encodeJpeg(rgb: Buffer, width: number, height: number, quality: number): Buffer {
  const strength = quality < 50 ? 5000 / quality : 200 - quality * 2
  const [light, colour] = [LIGHT, COLOUR].map((table) => table.map((q) => Math.min(255, Math.max(1, Math.floor((q * strength + 50) / 100))))) as [number[], number[]]
  const part = (kind: number, ...body: Array<number | Buffer>) => { const b = Buffer.concat(body.map((x) => (typeof x === 'number' ? Buffer.from([x]) : x))); return Buffer.concat([Buffer.from([0xff, kind, (b.length + 2) >> 8, (b.length + 2) & 255]), b]) }
  const inOrder = (table: number[]) => Buffer.from(ZIGZAG.map((i) => table[i]!))
  const head = Buffer.concat([
    Buffer.from([0xff, 0xd8]), part(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    part(0xdb, 0, inOrder(light), 1, inOrder(colour)),
    part(0xc0, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1),
    part(0xc4, 0x00, Buffer.from(DC.counts), DC.values, 0x10, Buffer.from(AC.counts), AC.values),
    part(0xda, 3, 1, 0, 2, 0, 3, 0, 0, 63, 0),
  ])

  const dc = codes(DC), ac = codes(AC), parts = [head]
  let out = Buffer.alloc(1 << 16), size = 0, held = 0, holds = 0
  const put = (value: number, bits: number) => {
    held = (held << bits) | (value & ((1 << bits) - 1)); holds += bits
    while (holds >= 8) {
      const byte = (held >> (holds - 8)) & 255
      if (size + 2 > out.length) { parts.push(out.subarray(0, size)); out = Buffer.alloc(1 << 16); size = 0 }
      out[size++] = byte
      if (byte === 255) out[size++] = 0
      holds -= 8
    }
    held &= (1 << holds) - 1
  }
  const amount = (n: number, bits: number) => put(n < 0 ? n - 1 : n, bits), bitsOf = (n: number) => 32 - Math.clz32(Math.abs(n))
  const half = new Float64Array(64), last = [0, 0, 0]
  const block = (from: Float64Array, table: number[], which: number) => {
    for (let v = 0; v < 8; v++) for (let y = 0; y < 8; y++) { let sum = 0; for (let x = 0; x < 8; x++) sum += from[y * 8 + x]! * COSINES[v * 8 + x]!; half[y * 8 + v] = sum }
    let zeros = 0
    for (let k = 0; k < 64; k++) {
      const i = ZIGZAG[k]!, u = i >> 3, v = i & 7
      let sum = 0
      for (let y = 0; y < 8; y++) sum += half[y * 8 + v]! * COSINES[u * 8 + y]!
      const n = Math.round(sum / table[i]!)
      if (!k) { const by = n - last[which]!, bits = bitsOf(by); last[which] = n; put(...dc[bits]!); amount(by, bits); continue }
      if (!n) { zeros++; continue }
      for (; zeros > 15; zeros -= 16) put(...ac[0xf0]!)
      const bits = bitsOf(n)
      put(...ac[(zeros << 4) | bits]!); amount(n, bits); zeros = 0
    }
    if (zeros) put(...ac[0]!)
  }
  const y4 = Array.from({ length: 4 }, () => new Float64Array(64)), cb = new Float64Array(64), cr = new Float64Array(64)
  for (let top = 0; top < height; top += 16) {
    for (let left = 0; left < width; left += 16) {
      cb.fill(0); cr.fill(0)
      for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        const at = (Math.min(height - 1, top + y) * width + Math.min(width - 1, left + x)) * 3, r = rgb[at]!, g = rgb[at + 1]!, b = rgb[at + 2]!, c = (y >> 1) * 8 + (x >> 1)
        y4[(y >> 3) * 2 + (x >> 3)]![(y & 7) * 8 + (x & 7)] = 0.299 * r + 0.587 * g + 0.114 * b - 128
        cb[c]! += (-0.168736 * r - 0.331264 * g + 0.5 * b) / 4
        cr[c]! += (0.5 * r - 0.418688 * g - 0.081312 * b) / 4
      }
      for (const from of y4) block(from, light, 0)
      block(cb, colour, 1); block(cr, colour, 2)
    }
  }
  if (holds) put(127, 7)
  return Buffer.concat([...parts, out.subarray(0, size), Buffer.from([0xff, 0xd9])])
}
