import type { Draft } from 'immer'
import type { PendingInput } from './queue.ts'
import type { ThreadView } from './thread-reducer.ts'

export type Origin = {
  threadId: string
  ours: boolean | null
  begun: string | null
  jobs: Readonly<Record<string, boolean>>
  typed: readonly string[]
}
type Kept = Pick<ThreadView, 'origin' | 'home'>
type Place = { threadId: string | null; home: string | null }
type Prompt = { id: string; type: string; metadata?: unknown }

const WAKE = 'wake'
const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})

export const newOrigin = (threadId: string, ours: boolean | null): Origin => ({ threadId, ours, begun: null, jobs: {}, typed: [] })

export function cameFrom(metadata: unknown, { threadId, home }: Place): boolean {
  const discord = fields(fields(metadata)['discord'])
  if (discord['mixed'] === true) return false
  return threadId === null ? discord['home'] === home : discord['threadId'] === threadId && (discord['home'] === undefined || discord['home'] === home)
}

export const typedHere = (metadata: unknown, { origin, home }: Kept): boolean => !origin || cameFrom(metadata, { threadId: origin.threadId, home })

export const oursNow = ({ origin }: Pick<Kept, 'origin'>): boolean => !origin || origin.ours === true
export const laidHere = (metadata: unknown, { origin, home }: Kept): boolean => !origin || fields(metadata)['home'] === home
export const jobOurs = (view: Pick<Kept, 'origin'>, id: string): boolean => view.origin?.jobs[id] ?? oursNow(view)
export const saidHere = (view: Kept, item: Pick<PendingInput, 'away' | 'sent'>): boolean => (item.sent === WAKE ? oursNow(view) : !item.away)

type Open = Draft<ThreadView>
const begin = ({ origin }: Open, id: string | null, ours: boolean) => {
  if (origin) Object.assign(origin, { ours, begun: id })
}

export function runBegins(draft: Open): void {
  const first = draft.inbox.find((item) => item.delivery === 'steer') ?? draft.inbox[0]
  if (first) begin(draft, first.inboxID, saidHere(draft, first))
}

export function runTakes(draft: Open, item: PendingInput | undefined): void {
  if (!draft.origin || !item || item.inboxID === draft.origin.begun) return
  const ours = saidHere(draft, item)
  if (item.delivery === 'queue') begin(draft, item.inboxID, ours)
  else if (!ours) draft.origin.ours = false
}

export function runBrought(draft: Open, ours: boolean): void {
  if (!draft.turn) begin(draft, null, ours)
}

export function shellTyped(draft: Open, command: string, failed = false): void {
  if (!draft.origin) return
  const at = failed ? draft.origin.typed.indexOf(command) : -1
  if (!failed) draft.origin.typed.push(command)
  else if (at >= 0) draft.origin.typed.splice(at, 1)
}

export function keepJob(draft: Open, id: string, ours = oursNow(draft)): void {
  if (draft.origin) draft.origin.jobs[id] = ours
}

export function shellBegins(draft: Open, id: string, command: string): void {
  if (!draft.origin) return
  const at = draft.origin.typed.indexOf(command)
  keepJob(draft, id, at >= 0)
  if (at >= 0) draft.origin.typed.splice(at, 1)
}

export function originsOf(messages: readonly Prompt[], place: Place, before: boolean | null = null): (boolean | null)[] {
  let ours = before
  return messages.map(({ type, metadata }) => {
    if (type !== 'user' || fields(fields(metadata)['sender'])['kind'] === WAKE) return ours
    const joined = fields(fields(metadata)['discord'])['added'] === true
    return (ours = cameFrom(metadata, place) && (!joined || ours === true))
  })
}
