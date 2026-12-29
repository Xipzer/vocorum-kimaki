import fs from 'node:fs'
import path from 'node:path'
import { refreshDir } from './refresh.ts'

export function switchedOff(integration: string, dir = refreshDir()): boolean {
  try {
    const named = fs.readFileSync(path.join(dir, 'renewal-off'), 'utf8').split(/[\s,]+/).filter(Boolean)
    return named.length === 0 || named.includes(integration)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

const signIn = (dir: string) => path.join(dir, 'signed-in')
export function noteSignIn(dir = refreshDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(signIn(dir), `${new Date().toISOString()}\n`, { mode: 0o600 })
  } catch {  }
}
export function lastSignIn(dir = refreshDir()): number {
  try { return fs.statSync(signIn(dir)).mtimeMs } catch { return 0 }
}

export const WATCH_ROUNDS = 150
export const KEEP_ROUNDS = 1080

export type Watch = { round: number; seen?: number }
type Known = { id?: string; label: string }
export function watch({ kept, before, now, signedIn }: { kept: Watch | undefined; before: readonly Known[]; now: readonly Known[]; signedIn: boolean }): Watch {
  const last = kept ?? { round: before.length || !now.length ? WATCH_ROUNDS : 0 }
  const round = last.round + 1
  const gone = before.filter((login) => login.id && !now.some((other) => other.id === login.id))
  const replaced = !signedIn && now.some((login) => !before.some((other) => other.id === login.id) && gone.some((other) => other.label === login.label))
  return replaced ? { round, seen: round } : { ...last, round }
}
export type StandsBack = 'switched off' | 'something else renews them' | 'looking whether something else does'
export const standsBack = ({ round, seen }: Watch): StandsBack | undefined =>
  seen !== undefined && round - seen < KEEP_ROUNDS ? 'something else renews them' : round <= WATCH_ROUNDS ? 'looking whether something else does' : undefined
