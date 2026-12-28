import { z } from 'zod'

import { mask } from './mask-secrets.ts'
import { attribute, saidIn, type ChatMessage } from './thread-chat.ts'

const WORDS = 160

export const RepliedSchema = z.object({
  messageId: z.string(),
  from: z.enum(['you', 'self', 'relayed', 'other']),
  name: z.string().max(200).optional(),
  at: z.number(),
  words: z.string().max(4 * WORDS).optional(),
  cut: z.boolean().optional(),
})
export type Replied = z.infer<typeof RepliedSchema>

export function repliedOf(message: ChatMessage, { mine, own }: { mine: boolean; own: boolean }): Replied {
  const said = saidIn(message)
  const words = Array.from(mask(said?.text ?? '').replace(/\s+/g, ' ').trim()), cut = words.length > WORDS
  const from = mine ? (said?.by === 'relayed' ? 'relayed' : 'you') : own ? 'self' : 'other'
  return {
    messageId: message.id, from, at: Date.parse(message.timestamp),
    ...(from === 'other' && { name: (message.author.global_name ?? message.author.username).slice(0, 100) }),
    ...(words.length > 0 && { words: cut ? `${words.slice(0, WORDS).join('').trimEnd()}…` : words.join('') }),
    ...(cut && { cut }),
  }
}

export function repliedLine(replied: unknown, time: (ms: number) => string): string {
  const parsed = RepliedSchema.safeParse(replied)
  if (!parsed.success) return ''
  const { messageId, from, name, at, words, cut } = parsed.data
  const whose = { you: 'your message', self: 'their own message', relayed: 'the message another agent sent here', other: `the message ${name ? `"${attribute(name)}"` : 'somebody'} wrote` }[from]
  return `[This replies to ${whose} of ${time(at)}, message-id ${messageId}${words ? `: "${attribute(words.replaceAll('"', "'"))}"` : ''}.${cut ? ` All of it: kimaki session read --message ${messageId}` : ''}]\n`
}
