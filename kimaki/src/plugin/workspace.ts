import type { Plugin } from '@opencode/plugin'
import fs from 'node:fs/promises'
import path from 'node:path'

import { SESSION_MARK } from '../edition.ts'

function threadAddress(session: { parentID?: string | null; metadata?: { readonly [key: string]: unknown } } | null) {
  const m = session?.metadata?.[SESSION_MARK]
  if (session?.parentID || !m || typeof m !== 'object' || Array.isArray(m)) return null
  const { threadId, channelId, dataDir, lockPort } = Object.fromEntries(Object.entries(m)) as Record<string, unknown>
  if (typeof threadId !== 'string' || !threadId || typeof channelId !== 'string' || !channelId || channelId === threadId || typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || typeof lockPort !== 'number' || !Number.isInteger(lockPort) || lockPort < 1 || lockPort > 65535) return null
  return { dataDir, lockPort }
}

export const WORKSPACE_TOOL = 'kimaki_workspace'

export async function registerWorkspace(ctx: Plugin.Context) {
  await ctx.tool.transform((editor) => editor.add({
    name: WORKSPACE_TOOL, options: { codemode: false },
    description: [
      'Put a page or a document beside this thread for the person to open in the Vocorum Workspace.',
      'op put publishes `file` under a stable `id` (1-32 of a-z 0-9 -): a new file under the same id is its next version.',
      'A page is one self-contained .html file (inline script and style, data inlined; it runs with no network and no access to the app): use it for a dashboard, table, chart, form or mockup instead of a long table in chat. The one thing it may load is the hub kit, by path only: /kit/v3/kit.css and /kit/v3/kit.js, never with a host.',
      'Several things to choose between, each with pictures and facts (flats, hotels, phones): a small .json makes a ready page (vocorum-panel skill, "Several things compared"). Not for one thing, two facts, or a list that reads well in the chat.',
      'A document is .md .txt .csv .json .pdf .png .jpg .gif .webp, or audio or video.',
      'A Briefing (the briefing skill: where things stand plus every decision wanted from the person, answered in place and sent once) is that skill\'s JSON: publish the .json with op put (kind briefing, or any .json that is one) instead of running briefing.py; pictures may name local image files by path.',
      'The file must be inside the session folder or the temp folder. A file or title that holds what looks like a secret is refused whole: remove the secret and publish again.',
      'show:true with put, or op show with only the id for an item already published, asks the person to look: only when they must look now. op close removes the item.',
      'op site publishes a web app or dev server running on this machine with `port` (and `path`), shown live in the Workspace at a link that never changes: use it instead of a tunnel or a localhost link.',
      'op list (no id) lists every page, document and site this machine published, in every thread, with its link: after compaction, look there before launching something again.',
      'bind:true with put keeps the item in step with the file: each later save is published by itself after ten quiet seconds, so do not call put again for it. put with bind:false stops that, and so does close.',
    ].join(' '),
    input: { type: 'object', required: ['op'], additionalProperties: false, properties: {
      op: { type: 'string', enum: ['put', 'site', 'show', 'close', 'list'] }, id: { type: 'string' }, port: { type: 'number' }, path: { type: 'string' }, file: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['html', 'doc', 'briefing'] }, show: { type: 'boolean' }, bind: { type: 'boolean' },
    } },
    async execute(value, { sessionID, signal }) {
      const dest = threadAddress(await ctx.session.get({ sessionID }).catch(() => null))
      if (!dest) return { content: 'Use the owning root Kimaki session thread.' }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { content: 'Pass op, id and, to publish, file.' }
      const args = Object.fromEntries(Object.entries(value)) as Record<string, unknown>
      if (Object.keys(args).some((key) => !['op', 'id', 'file', 'title', 'kind', 'show', 'bind', 'port', 'path'].includes(key))) return { content: 'Unknown field. Use op, id, file, title, kind, show, bind, port, path.' }
      const token = await fs.readFile(path.join(dest.dataDir, 'lock-token'), 'utf8').catch(() => null)
      if (!token) return { content: 'The owning Kimaki is unavailable. Retry later.' }
      if (args['op'] === 'list') {
        const listed = await fetch(`http://127.0.0.1:${dest.lockPort}/kimaki/workspace.list`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
          headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: '{}',
        }).catch(() => null)
        const data: unknown = await listed?.json().catch(() => null)
        return { content: listed?.ok ? JSON.stringify(data) : data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? String((data as { error: string }).error) : 'Not answered. Retry.' }
      }
      const res = await fetch(`http://127.0.0.1:${dest.lockPort}/kimaki/workspace`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(11 * 60_000)]),
        headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...args, sessionId: sessionID, callerSessionId: sessionID }),
      }).catch(() => null)
      const receipt: unknown = await res?.json().catch(() => null)
      const body = receipt && typeof receipt === 'object' ? (receipt as { id?: unknown; v?: number; closed?: boolean; unchanged?: boolean; shown?: boolean; bound?: boolean; error?: unknown }) : null
      if (!res?.ok || !body || typeof body.id !== 'string') return { content: typeof body?.error === 'string' ? body.error : 'Not confirmed. Retry the same call.' }
      const { v, closed, unchanged, shown, bound } = body
      const link = typeof (body as { url?: unknown }).url === 'string' ? ` Link: ${(body as { url: string }).url}` : ''
      const note = typeof (body as { note?: unknown }).note === 'string' ? ` ${(body as { note: string }).note}` : ''
      const asked = `${shown ? ' The person was asked to look.' : ''}${bound && !closed ? ' It is bound: each save of the file is published by itself.' : ''}`
      return { content: closed ? `Item ${String(args['id'])} closed.` : unchanged || (shown && args['file'] === undefined) ? `Item ${String(args['id'])} is unchanged at v${v}; nothing was sent.${asked}` : `Item ${String(args['id'])} v${v} published.${asked}${link}${note}` }
    },
  }))
}
