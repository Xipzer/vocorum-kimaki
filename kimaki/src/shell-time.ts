import type { OpenCodeClient } from './opencode-server.ts'

import { parseDuration } from './duration.ts'

const MOST_MS = 48 * 60 * 60_000
const PART = /(\d+(?:\.\d+)?)\s*([a-z]+)/gi
const UNIT: Readonly<Record<string, string>> = { sec: 's', secs: 's', second: 's', seconds: 's', min: 'm', mins: 'm', minute: 'm', minutes: 'm', hr: 'h', hrs: 'h', hour: 'h', hours: 'h' }
const JOB = /\bkimaki job (?:run|set)\b[\s\S]*?\s--id(?:=|\s+)(["']?)([\w.:-]{1,64})\1/

export function takesMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.replace(PART, '').replace(/~|about|\s/g, '') !== '') return null
  const parts = [...value.matchAll(PART)].map(([, amount, unit]) => parseDuration(`${amount}${UNIT[unit!.toLowerCase()] ?? unit}`))
  const ms = parts.reduce<number>((sum, part) => (part instanceof Error ? Number.NaN : sum + part), 0)
  return ms >= 1_000 && ms <= MOST_MS ? Math.round(ms) : null
}

export const jobOf = (command: string) => JOB.exec(command)?.[2]

export type ShellTime = { from: number; at: number | null; job: boolean }
export const shellTime = ({ command, takes, from }: { command: string; takes: number | null; from: number }): ShellTime => ({ from, at: takes && from + takes, job: jobOf(command) !== undefined })

type RunningShell = { command: string; time: { started: number }; metadata: Readonly<Record<string, unknown>> }

export async function timeOfCall(client: OpenCodeClient, { command, time, metadata: { sessionID, callID } }: RunningShell, signal: AbortSignal): Promise<ShellTime> {
  const messageID = /^export [^\n]*? KIMAKI_TOOL_CALL='(msg_\w+):/.exec(command)?.[1]
  const message = messageID && typeof sessionID === 'string' ? await client.session.message.get({ sessionID, messageID }, { signal }).catch(() => null) : null
  const call = message?.type === 'assistant' ? message.content.find((part) => part.type === 'tool' && part.id === callID) : undefined
  const input = call?.type === 'tool' && typeof call.state.input === 'object' ? (call.state.input as { takes?: unknown }) : null
  return shellTime({ command, takes: takesMs(input?.takes), from: time.started })
}

export function lastEnd(shells: Readonly<Record<string, string | null>>, times: Readonly<Record<string, ShellTime>> | undefined): { endsAt: number; endsFrom: number } | null {
  let last: { endsAt: number; endsFrom: number } | null = null
  for (const id of Object.keys(shells)) {
    const time = times?.[id]
    if (time?.at && !time.job && (!last || time.at > last.endsAt)) last = { endsAt: time.at, endsFrom: time.from }
  }
  return last
}
