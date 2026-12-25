import { asSubtext, textOnly, type UiMessage } from './format-parts.ts'

export const SHOW_AFTER_MS = 4_000
export const EDIT_EVERY_MS = 5_000
export const MAX_LINE_MS = 30 * 60_000
const BUFFER_CHARS = 4_000
const HEADLINE_CHARS = 140

export type Thinking = { key: string; text: string; headline: string }

export type ThinkingEffect = { type: 'thinking'; key: string; phase: 'start' | 'update' | 'end' | 'tick'; headline: string; keep?: boolean }

export function headline(text: string): string {
  const fromHeading = [...text.matchAll(/\*\*([^*\n]{3,})\*\*/g)].at(-1)?.[1]
  const pick = fromHeading ?? text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/).filter((s) => s.length > 3).at(-1) ?? ''
  const clean = pick.replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()
  return clean.length > HEADLINE_CHARS ? `${clean.slice(0, HEADLINE_CHARS - 1)}…` : clean
}


export function thinkingStarted(key: string): { thinking: Thinking; effect: ThinkingEffect } {
  return { thinking: { key, text: '', headline: '' }, effect: { type: 'thinking', key, phase: 'start', headline: '' } }
}

export function thinkingDelta(thinking: Thinking, delta: string): ThinkingEffect | null {
  thinking.text = (thinking.text + delta).slice(-BUFFER_CHARS)
  const next = headline(thinking.text)
  if (next === thinking.headline) return null
  thinking.headline = next
  return { type: 'thinking', key: thinking.key, phase: 'update', headline: next }
}

export function thinkingEnded(thinking: Thinking, text: string | null, keep = false): ThinkingEffect {
  const final = text ? headline(text.slice(-BUFFER_CHARS)) : thinking.headline
  return { type: 'thinking', key: thinking.key, phase: 'end', headline: final || thinking.headline, ...(keep && { keep }) }
}


export function statusLine({ startedAt, now, headline: head, done = false }: { startedAt: number; now: number; headline: string; done?: boolean }): UiMessage {
  const seconds = Math.max(1, Math.round((now - startedAt) / 1000))
  const label = `${done ? 'thought' : 'thinking'} · ${seconds}s`
  return textOnly(asSubtext(head ? `${label} · ${head}` : label))
}

type Line = { startedAt: number; headline: string; messageId: string | null; timer: ReturnType<typeof setTimeout> | null }

export function createThinkingLines({
  now = Date.now,
  schedule = (fn: () => void, ms: number) => setTimeout(fn, ms),
  cancel = (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  queueTick,
  post,
  edit,
  remove,
}: {
  now?: () => number
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  cancel?: (timer: ReturnType<typeof setTimeout>) => void
  queueTick: (key: string) => void
  post: (message: UiMessage) => Promise<string | null>
  edit: (messageId: string, message: UiMessage) => Promise<boolean>
  remove: (messageId: string) => Promise<void>
}) {
  const lines = new Map<string, Line>()
  const arm = (key: string, line: Line, ms: number) => {
    line.timer = schedule(() => {
      line.timer = null
      queueTick(key)
    }, ms)
  }
  return {
    async apply(effect: ThinkingEffect): Promise<void> {
      const line = lines.get(effect.key)
      if (effect.phase === 'start') {
        if (line) return
        const created: Line = { startedAt: now(), headline: '', messageId: null, timer: null }
        lines.set(effect.key, created)
        arm(effect.key, created, SHOW_AFTER_MS)
        return
      }
      if (!line) return
      if (effect.headline) line.headline = effect.headline
      if (effect.phase === 'update') return
      if (effect.phase === 'tick') {
        if (now() - line.startedAt > MAX_LINE_MS) {
          lines.delete(effect.key)
          if (line.messageId) await remove(line.messageId)
          return
        }
        const message = statusLine({ startedAt: line.startedAt, now: now(), headline: line.headline })
        const shown = line.messageId ? await edit(line.messageId, message) : Boolean((line.messageId = await post(message)))
        if (!shown) {
          if (lines.get(effect.key) === line) lines.delete(effect.key)
          return
        }
        if (lines.get(effect.key) === line) arm(effect.key, line, EDIT_EVERY_MS)
        return
      }
      lines.delete(effect.key)
      if (line.timer) cancel(line.timer)
      if (!line.messageId) return
      if (effect.keep) await edit(line.messageId, statusLine({ startedAt: line.startedAt, now: now(), headline: line.headline, done: true }))
      else await remove(line.messageId)
    },
    clear(): void {
      for (const line of lines.values()) if (line.timer) cancel(line.timer)
      lines.clear()
    },
  }
}
