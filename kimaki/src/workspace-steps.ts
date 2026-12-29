import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { ThreadEvent } from './thread-reducer.ts'

const word = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v)
const title = (v: unknown) =>
  typeof v === 'string' && v.length < 512 ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 140) || null : null
export const STEP_FILE = 'workspace-steps.sqlite'

export async function confirmsWorkspace(hubUrl: string, token: string): Promise<boolean> {
  const res = await fetch(`${hubUrl}/hub/machine-icons`, {
    headers: { authorization: `Bot ${token}` }, redirect: 'error', signal: AbortSignal.timeout(2_500),
  }).catch(() => null)
  if (!res?.ok) return false
  const info: unknown = await res.json().catch(() => null)
  return !!info && typeof info === 'object' && 'machine' in info && typeof info.machine === 'string' && info.machine.length > 0 && 'avatar' in info && 'guild_icon' in info
}

export function openWorkspaceSteps(dir: string) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const file = path.join(dir, STEP_FILE)
  fs.closeSync(fs.openSync(file, 'a', 0o600))
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS steps (
      id INTEGER PRIMARY KEY, thread TEXT NOT NULL, root TEXT NOT NULL, source TEXT NOT NULL,
      part TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, label TEXT,
      at INTEGER, started INTEGER, ended INTEGER, outcome TEXT,
      UNIQUE(thread,root,source,part));
    CREATE INDEX IF NOT EXISTS steps_history ON steps(thread,root,at DESC,id DESC) WHERE at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS steps_open ON steps(thread,root,at DESC,id DESC) WHERE at IS NOT NULL AND ended IS NULL;
    CREATE INDEX IF NOT EXISTS steps_edges ON steps(thread,root,at DESC,id DESC) WHERE kind='edge';
    CREATE INDEX IF NOT EXISTS steps_last ON steps(thread,source,at DESC,id DESC) WHERE kind='tool' AND at IS NOT NULL;`)
  const write = db.prepare(`INSERT INTO steps(thread,root,source,part,kind,tool,label,at,started,ended,outcome)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread,root,source,part) DO UPDATE SET
      tool=coalesce(steps.tool,excluded.tool),label=coalesce(steps.label,excluded.label),
      started=coalesce(steps.started,excluded.started),ended=coalesce(steps.ended,excluded.ended),
      at=coalesce(steps.started,excluded.started,steps.ended,excluded.ended), outcome=coalesce(steps.outcome,excluded.outcome)`)
  return {
    close: () => db.close(),
    record(thread: string, root: string, e: ThreadEvent, belongs: boolean) {
      if (!belongs || !word(root) || !/^\d{1,20}$/.test(thread) || !('durable' in e) || !e.durable) return
      const source = e.durable.aggregateID
      if (
        !word(source) ||
        !('data' in e) ||
        !('sessionID' in e.data) ||
        e.data.sessionID !== source ||
        !Number.isSafeInteger(e.created) ||
        e.created <= 0
      )
        return
      const at = e.created
      const row = (
        key: string,
        kind: string,
        name: string | null,
        label: string | null,
        start: number | null,
        end: number | null,
        outcome: string | null,
      ) => write.run(thread, root, source, key, kind, name, label, start ?? end, start, end, outcome)
      switch (e.type) {
        case 'session.tool.input.started':
        case 'session.tool.called':
        case 'session.tool.success':
        case 'session.tool.failed': {
          const d = e.data
          if (!word(d.assistantMessageID) || !word(d.id)) return
          const key = `t/${d.assistantMessageID}/${d.id}`
          if (e.type === 'session.tool.input.started')
            return row(key, 'tool', word(e.data.name) ? e.data.name : null, null, null, null, null)
          if (e.type === 'session.tool.called') return row(key, 'tool', null, title(e.data.input?.description), at, null, null)
          return row(key, 'tool', null, null, null, at, e.type === 'session.tool.success' ? 'done' : 'failed')
        }
        case 'session.reasoning.started':
        case 'session.reasoning.ended': {
          const d = e.data
          if (!word(d.assistantMessageID) || !Number.isSafeInteger(d.ordinal)) return
          const start = e.type === 'session.reasoning.started'
          return row(
            `p/${d.assistantMessageID}/${d.ordinal}`,
            'thinking',
            null,
            null,
            start ? at : null,
            start ? null : at,
            start ? null : 'done',
          )
        }
        case 'session.text.ended':
        case 'session.execution.started':
        case 'session.execution.succeeded':
        case 'session.execution.interrupted':
        case 'session.execution.failed': {
          if (root !== source || !word(e.id)) return
          if (e.type === 'session.text.ended' && (!e.data.text.trim() || e.data.text.trim() === 'IDLE')) return
          return row(
            `e/${e.id}`,
            'edge',
            null,
            null,
            at,
            at,
            e.type === 'session.text.ended' ? 'reply' : e.type.slice('session.execution.'.length),
          )
        }
      }
    },
  }
}

export const LAST_STEPS = `SELECT tool, label, at FROM steps WHERE thread = ? AND source = ? AND kind = 'tool' AND at IS NOT NULL
  ORDER BY at DESC, id DESC LIMIT ?`
export const SHELL_NAME = `SELECT label FROM steps WHERE thread = ? AND source = ? AND kind = 'tool' AND at BETWEEN ? AND ?
  AND label IS NOT NULL AND substr(part, -length(?)) = ? ORDER BY at DESC, id DESC LIMIT 1`
const BEFORE_SHELL_MS = 60 * 60_000, AFTER_SHELL_MS = 60_000

export type StepRow = { tool: string | null; label: string | null; at: number }
export function readWorkspaceSteps(dir: string) {
  const file = path.join(dir, STEP_FILE)
  if (!fs.existsSync(file)) return { nameOf: () => null, lastOf: (): StepRow[] => [], close: () => undefined }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  return {
    nameOf(thread: string, shell: { metadata: Record<string, unknown>; time: { started: number } }) {
      const { sessionID: source, callID } = shell.metadata, { started } = shell.time
      if (typeof source !== 'string' || typeof callID !== 'string') return null
      const row = db.prepare(SHELL_NAME).get(thread, source, started - BEFORE_SHELL_MS, started + AFTER_SHELL_MS, `/${callID}`, `/${callID}`)
      return (row as { label: string } | undefined)?.label ?? null
    },
    lastOf: (thread: string, source: string, most: number) => db.prepare(LAST_STEPS).all(thread, source, most) as StepRow[],
    close: () => db.close(),
  }
}
