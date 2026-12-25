export type Answer = { at: string; text: string; uploads?: string }
export type Exchange = { id: string; at: string; by: string; request: string; answer?: Answer; doing?: string }
export type Brief = { id: string; head: string[]; rules?: string; exchanges: readonly Exchange[]; more: boolean; working?: boolean }

export const BRIEF_CHARS = 6_000
export const REQUEST_CHARS = 1_200
export const ANSWER_CHARS = 2_500
export const WHOLE_CHARS = 60_000
const FOUND = 8
const AROUND = 220

export type Uncut = { answerChars?: number; whole?: boolean }

export const cutAt = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars).trimEnd()} … [${text.length - chars} more characters]` : text)
const minute = (at: string) => `${at.slice(0, 16)}Z`
const requestText = (one: Exchange, label = 'request', chars = REQUEST_CHARS) => `## ${label} · ${one.by} · ${minute(one.at)}\n\n${cutAt(one.request, chars)}`
const answerText = (answer: Answer, label = 'answer', chars = ANSWER_CHARS) => [`## ${label} · ${minute(answer.at)}`, cutAt(answer.text, chars), ...(answer.uploads ? [answer.uploads] : [])].join('\n\n')

export function briefText({ id, head, rules, exchanges, more, working }: Brief, { answerChars = ANSWER_CHARS, whole = false }: Uncut = {}): string {
  const most = whole ? WHOLE_CHARS : answerChars
  const last = exchanges.at(-1), answered = exchanges.findLast((one) => one.answer)
  const older = (answered ?? last)?.id
  return [
    ...head.slice(0, -1), [head.at(-1), rules].filter(Boolean).join('\n'),
    ...(last ? [requestText(last, 'last request', whole ? most : REQUEST_CHARS)] : ['No messages.']),
    ...(answered?.answer ? [answerText(answered.answer, answered !== last ? 'last answer, to an earlier request' : working ? 'its last words, it is still working' : 'last answer', most)] : last ? ['No answer yet.'] : []),
    ...(last?.doing ? [`## its last step\n\n${cutAt(last.doing, 800)}`] : []),
    ...(last ? [`More: kimaki session read ${id} ${[...(older && (more || exchanges[0]?.id !== older) ? [`--before ${older}`] : []), ...(!whole && (last.request.length > REQUEST_CHARS || (answered?.answer?.text.length ?? 0) > most) ? ['--whole'] : []), "--find '<words>'", '--all'].join(' | ')}`] : []),
  ].join('\n\n')
}

export function olderText({ id, head, rules, exchanges, more }: Brief): string {
  const shown: string[] = []
  let left = BRIEF_CHARS, first: Exchange | undefined
  for (const one of exchanges.toReversed()) {
    const text = [requestText(one), ...(one.answer ? [answerText(one.answer)] : [])].join('\n\n')
    if (first && text.length > left) break
    shown.unshift(text)
    left -= text.length
    first = one
  }
  const top = [head[0], ...(rules ? [rules] : [])]
  if (!first) return [...top, 'Nothing before that.'].join('\n\n')
  return [...top, ...(more || first !== exchanges[0] ? [`Older: kimaki session read ${id} --before ${first.id}`] : []), ...shown].join('\n\n')
}

const placesOf = (exchanges: readonly Exchange[], words: string) => {
  const phrase = words.toLowerCase().replace(/\s+/g, ' ').trim(), parts = phrase.split(' ')
  return exchanges.toReversed().flatMap((one) => [
    ...(one.answer ? [{ one, who: 'answer', at: one.answer.at, text: one.answer.text }] : []),
    { one, who: `request · ${one.by}`, at: one.at, text: one.request },
  ]).flatMap(({ text, ...place }) => {
    const flat = text.replace(/\s+/g, ' '), low = flat.toLowerCase()
    if (!parts.every((part) => low.includes(part))) return []
    const at = Math.max(0, low.includes(phrase) ? low.indexOf(phrase) : low.indexOf(parts.toSorted((a, b) => b.length - a.length)[0]!))
    const from = Math.max(0, at - AROUND), to = at + phrase.length + AROUND
    return [{ ...place, text: `${from > 0 ? '… ' : ''}${flat.slice(from, to)}${to < flat.length ? ' …' : ''}` }]
  })
}
export const foundEnough = (exchanges: readonly Exchange[], words: string) => placesOf(exchanges, words).length >= FOUND

export function foundPlaces({ id, head, rules, exchanges, more }: Brief, words: string): string {
  const places = placesOf(exchanges, words)
  const top = [head[0], ...(rules ? [rules] : [])]
  if (places.length === 0) return `${top.join('\n\n')}\n\nNo request or answer there has ${JSON.stringify(words)}${more ? ' in its newest messages' : ''}.`
  return [
    ...top,
    `${places.length > FOUND || (more && places.length === FOUND) ? `The newest ${FOUND} places` : `${places.length} place${places.length === 1 ? '' : 's'}${more ? ' in its newest messages' : ''}`}. One of them whole: kimaki session read ${id} with what stands at it`,
    ...places.slice(0, FOUND).map((place) => {
      const next = exchanges[exchanges.indexOf(place.one) + 1]
      return `## ${place.who} · ${minute(place.at)} · ${next ? `--before ${next.id}` : 'the last one'}\n\n${place.text}`
    }),
  ].join('\n\n')
}
