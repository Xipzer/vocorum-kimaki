import * as errore from 'errore'

export type Profile = { email?: string; plan?: string; user?: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

function jwtClaims(token: string) {
  const claims = errore.try(() => JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as unknown, () => null)
  return isRecord(claims) ? claims : undefined
}

export const staysOnLogin = (): boolean => process.env['KIMAKI_NEXT_LOGIN'] === '0'

export function tokenProfile(entry: { access: string; metadata: Record<string, unknown> }): Profile {
  const claims = jwtClaims(entry.access)
  const openaiProfile = isRecord(claims?.['https://api.openai.com/profile']) ? claims['https://api.openai.com/profile'] : {}
  const openaiAuth = isRecord(claims?.['https://api.openai.com/auth']) ? claims['https://api.openai.com/auth'] : {}
  const subject = text(claims?.sub)
  return {
    email: text(entry.metadata.email) ?? text(claims?.email) ?? text(openaiProfile.email),
    plan: text(openaiAuth.chatgpt_plan_type),
    user: subject && `${text(claims?.iss) ?? ''} ${subject}`,
  }
}

export const addressIn = (label: string) => /^([^\s@]+@[^\s@]+\.[^\s@]+?)(?: \(\d+\))?$/.exec(label)?.[1]

type Saved = { integrationID: string; label: string; value: { type: string } | { type: 'oauth'; access: string; metadata?: Record<string, unknown> } }

export function loginEmail(saved: Saved): string | undefined {
  return 'access' in saved.value ? (tokenProfile({ access: saved.value.access, metadata: saved.value.metadata ?? {} }).email ?? addressIn(saved.label)) : undefined
}

export function loginAccount(saved: Saved): string | undefined {
  if (!('access' in saved.value)) return undefined
  const metadata = saved.value.metadata ?? {}
  const who = loginEmail(saved)?.toLowerCase() ?? tokenProfile({ access: saved.value.access, metadata }).user
  return who && [saved.integrationID, text(metadata['accountID']) ?? '', who].join(' ')
}
