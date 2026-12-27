const DAY = 24 * 3_600_000
export const SHORTEST_LIFE_MS = 27 * DAY
export const LEAVE_BEFORE_MS = 3_600_000

export function endOf(secondsLeft: unknown, now = Date.now()): number | undefined {
  const seconds = typeof secondsLeft === 'string' && secondsLeft.trim() ? Number(secondsLeft) : secondsLeft
  return typeof seconds === 'number' && seconds > 0 && seconds < 10 * 366 * 86_400 ? Math.round(now + seconds * 1000) : undefined
}

export function madeAt(id: string, now = Date.now()): number | undefined {
  const hex = /^[a-z]+_([0-9a-f]{12})/.exec(id)?.[1]
  if (!hex) return undefined
  const span = 2 ** 36
  const low = Math.floor(Number.parseInt(hex, 16) / 4096)
  const at = Math.floor(now / span) * span + low
  return at > now + DAY ? at - span : at
}

export type LoginEnd = { ends?: number; estimated?: true }
export function loginEnd({ integration, id, ends, now = Date.now() }: { integration: string; id: string; ends: unknown; now?: number }): LoginEnd {
  if (typeof ends === 'number' && Number.isFinite(ends)) return { ends }
  const made = integration === 'anthropic' ? madeAt(id, now) : undefined
  return made === undefined ? {} : { ends: made + SHORTEST_LIFE_MS, estimated: true }
}

export function takeOver<L extends { state: string; active?: boolean; ends?: number }>(logins: readonly L[], now = Date.now()): L | undefined {
  const active = logins.find((login) => login.active)
  if (!active || (active.state !== 'dead' && (active.ends ?? Infinity) - now > LEAVE_BEFORE_MS)) return undefined
  const lasts = (login: L) => login.ends ?? Infinity
  return logins
    .filter((login) => !login.active && login.state === 'ok' && lasts(login) - now > LEAVE_BEFORE_MS && (active.state === 'dead' || lasts(login) > lasts(active)))
    .sort((a, b) => (lasts(a) === lasts(b) ? 0 : lasts(b) - lasts(a)))[0]
}
