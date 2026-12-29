import { readState, saveState } from './fork-state.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { oc, readMarker, type Bot } from './bot.ts'
import { DbError } from './errors.ts'
import { queuedItems } from './queue.ts'

export type AgentRow = {
  thread: string
  session: string
  name: string
  role: string | null
  machine: string
  project: string
  lifecycle: 'live' | 'routine' | 'done' | 'idle'
  status: 'busy' | 'waiting' | 'idle'
  contextTokens: number | null
  lastActive: string
  url: string | null
}

const ROLES_FILE = 'thread-roles.json'

function readRoles(dataDir: string): Record<string, string> {
  try {
    const value: unknown = readState(path.join(dataDir, ROLES_FILE))
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}
  } catch {
    return {}
  }
}

export function saveRole(dataDir: string, sessionId: string, role: string | null): void {
  const roles = readRoles(dataDir)
  if (role === null) delete roles[sessionId]
  else roles[sessionId] = role
  saveState(path.join(dataDir, ROLES_FILE), roles)
}

export async function hubRoles(bot: Bot): Promise<Record<string, string>> {
  if (!bot.hubGateway) return {}
  const response = await fetch(`${bot.hubGateway}/hub/threads/meta`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null)
  const body: unknown = response?.ok ? await response.json().catch(() => null) : null
  const threads = body && typeof body === 'object' && Array.isArray((body as { threads?: unknown }).threads) ? (body as { threads: unknown[] }).threads : []
  const { roots } = bot.store.getState()
  const roles: Record<string, string> = {}
  for (const entry of threads) {
    if (!entry || typeof entry !== 'object') continue
    const { thread, role_line: role } = entry as { thread?: unknown; role_line?: unknown }
    const session = typeof thread === 'string' ? roots[thread] : undefined
    if (session && typeof role === 'string' && role) roles[session] = role
  }
  return roles
}

async function peerRoles(dir: string): Promise<Record<string, string>> {
  try {
    const read = (name: string) => fs.promises.readFile(path.join(dir, name), 'utf8')
    const [token, port] = await Promise.all([read('lock-token'), read('lock-port')])
    if (!/^\d{1,5}$/.test(port.trim())) return {}
    const response = await fetch(`http://127.0.0.1:${Number(port)}/kimaki/agents.roles`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(12_000) })
    const body: unknown = response.ok ? await response.json() : null
    const roles = body && typeof body === 'object' ? (body as { roles?: unknown }).roles : null
    return roles && typeof roles === 'object' ? Object.fromEntries(Object.entries(roles).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}
  } catch {
    return {}
  }
}

export function lifecycleOf({ status, queued, routine, archived }: { status: AgentRow['status']; queued: number; routine: boolean; archived: boolean }): AgentRow['lifecycle'] {
  if (archived) return 'done'
  if (status === 'busy' || queued > 0) return 'live'
  return routine ? 'routine' : 'idle'
}

export function contextOf(tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } | null | undefined): number | null {
  return tokens ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write : null
}

const READ_AT_ONCE = 6

export async function listAgents(bot: Bot, { all = false }: { all?: boolean } = {}): Promise<Error | AgentRow[]> {
  const bound = await bot.db.query.thread_sessions.findMany({ columns: { thread_id: true, session_id: true } }).catch((cause) => new DbError({ operation: 'read threads', cause }))
  if (bound instanceof Error) return bound
  const [active, forms, permissions] = await Promise.all([
    oc(bot, 'session.active', (client) => client.session.active()),
    oc(bot, 'form.list', (client) => client.form.list()),
    oc(bot, 'permission.request.list', (client) => client.permission.request.list()),
  ])
  if (active instanceof Error) return active
  const waiting = new Set([...(forms instanceof Error ? [] : forms.data.map((form) => form.sessionID)), ...(permissions instanceof Error ? [] : permissions.data.map((request) => request.sessionID))])
  const fromHub = await Promise.all([hubRoles(bot), ...bot.peerDataDirs.map(peerRoles)])
  const roles = Object.assign({}, ...[...bot.peerDataDirs, bot.dataDir].map(readRoles), ...fromHub) as Record<string, string>
  const { threads, roots } = bot.store.getState()
  const machine = os.hostname()
  const hub = bot.hubGateway !== null

  const rowOf = async ({ thread_id: thread, session_id: session }: (typeof bound)[number]): Promise<AgentRow | null> => {
    if (roots[thread] !== session) return null
    const channel = bot.discord.channels.cache.get(thread)
    const archived = channel?.isThread() ? channel.archived === true : true
    const coordinator = channel !== undefined && !channel.isThread()
    if (archived && !coordinator && !all) return null
    const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: session }))
    if (info instanceof Error || info.parentID) return null
    const last = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: session, type: 'assistant', order: 'desc', limit: 5 }))
    const answer = last instanceof Error ? undefined : last.data.find((message) => message.type === 'assistant' && message.tokens)
    const status: AgentRow['status'] = waiting.has(session) ? 'waiting' : session in active ? 'busy' : 'idle'
    const view = threads[thread]
    const marker = readMarker(info.metadata)
    return {
      thread,
      session,
      name: (channel && 'name' in channel && channel.name) || info.title || 'Untitled',
      role: roles[session] ?? null,
      machine,
      project: info.location.directory,
      lifecycle: lifecycleOf({ status, queued: view ? queuedItems(view).length : 0, routine: marker?.fields['taskId'] !== undefined, archived: archived && !coordinator }),
      status,
      contextTokens: answer?.type === 'assistant' ? contextOf(answer.tokens) : null,
      lastActive: new Date(status === 'busy' ? Date.now() : (info.time.idle ?? info.time.updated)).toISOString(),
      url: !hub && channel && 'guildId' in channel && channel.guildId ? `https://discord.com/channels/${channel.guildId}/${thread}` : null,
    }
  }
  const rows: AgentRow[] = [], left = bound.values()
  await Promise.all(Array.from({ length: READ_AT_ONCE }, async () => {
    for (const one of left) { const row = await rowOf(one); if (row) rows.push(row) }
  }))
  return rows.sort((a, b) => b.lastActive.localeCompare(a.lastActive))
}
