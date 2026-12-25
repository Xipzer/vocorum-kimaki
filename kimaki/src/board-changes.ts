import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { blockText, CAPS, parseBlock } from './board-blocks.ts'

const run = promisify(execFile)
const PRIVATE_PATH = /(?:^|\/)(?:\.env[^/]*|id_[^/]*|wallet[^/]*|keypair[^/]*|credentials?[^/]*|secrets?[^/]*)$|\.(?:pem|p12|pfx|key)$/i
const MAX_DIFFS = 3
const MAX_PATCH = 3_000
const MAX_PATCH_LINES = 120

type Change = { path: string; change: 'A' | 'M' | 'D' | 'R'; from?: string; add?: number; del?: number }

async function git(cwd: string, args: string[]) {
  const { stdout } = await run('git', ['-c', 'core.quotePath=false', ...args], { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 })
  return stdout
}

async function changes(project: string): Promise<Change[] | null> {
  const [numstat, status, untracked] = await Promise.all([
    git(project, ['diff', '-M', '--numstat', '-z', 'HEAD']),
    git(project, ['diff', '-M', '--name-status', '-z', 'HEAD']),
    git(project, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]).catch(() => [null, null, null])
  if (numstat === null || status === null || untracked === null) return null
  const kinds = new Map<string, { change: Change['change']; from?: string }>()
  const s = status.split('\0')
  for (let i = 0; i < s.length - 1;) {
    const code = s[i++]!
    if (code.startsWith('R') || code.startsWith('C')) { const from = s[i++]!, to = s[i++]!; kinds.set(to, { change: 'R', from }) }
    else kinds.set(s[i++]!, { change: code === 'A' ? 'A' : code === 'D' ? 'D' : 'M' })
  }
  const out: Change[] = []
  const n = numstat.split('\0')
  for (let i = 0; i < n.length - 1;) {
    const [add, del, path] = n[i++]!.split('\t')
    const to = path ? path : (i++, n[i++]!)
    const kind = kinds.get(to) ?? { change: 'M' as const }
    out.push({ path: to, ...kind, ...(add !== '-' && { add: Number(add) }), ...(del !== '-' && { del: Number(del) }) })
  }
  for (const path of untracked.split('\0').filter(Boolean)) out.push({ path, change: 'A' })
  return out.filter((c) => c.path.length <= CAPS.path && (!c.from || c.from.length <= CAPS.path))
}

async function patchOf(project: string, change: Change): Promise<string | null> {
  if (change.change === 'D' || PRIVATE_PATH.test(change.path)) return null
  const raw = change.change === 'A' && change.add === undefined
    ? await git(project, ['diff', '--no-index', '-U2', '--', '/dev/null', change.path]).catch((e: { stdout?: string }) => e.stdout ?? null)
    : await git(project, ['diff', '-M', '-U2', 'HEAD', '--', ...(change.from ? [change.from] : []), change.path]).catch(() => null)
  if (!raw) return null
  const start = raw.indexOf('\n@@')
  if (start < 0) return null
  const patch = raw.slice(start + 1).replace(/\s+$/, '')
  const lines = patch.split('\n')
  if (patch.length > MAX_PATCH || lines.length > MAX_PATCH_LINES || lines.some((l) => l.length > CAPS.patchLine || l.startsWith('Binary files'))) return null
  return patch
}

const block = (kind: string, value: object) => {
  const parsed = parseBlock(kind, JSON.stringify(value))
  return 'block' in parsed ? blockText(parsed.block) : null
}

export async function changeBlocks(project: string, budget: number): Promise<string | null> {
  const all = await changes(project)
  if (all === null) return null
  if (all.length === 0) return ''
  let items = all.slice(0, CAPS.files)
  let files = block('files', { id: 'changes', items })
  while (files && Buffer.byteLength(files) > budget && items.length > 1) {
    items = items.slice(0, Math.floor(items.length / 2))
    files = block('files', { id: 'changes', items })
  }
  if (!files || Buffer.byteLength(files) > budget) return null
  const parts = [files]
  let used = Buffer.byteLength(files)
  const small = [...items].filter((c) => c.change !== 'D').sort((a, b) => (a.add ?? 0) + (a.del ?? 0) - ((b.add ?? 0) + (b.del ?? 0)))
  for (const change of small) {
    if (parts.length > MAX_DIFFS) break
    const patch = await patchOf(project, change)
    if (!patch) continue
    const diff = block('diff', { id: `diff-${parts.length}`, path: change.path, patch, ...(change.add !== undefined && { add: change.add }), ...(change.del !== undefined && { del: change.del }) })
    if (!diff || used + Buffer.byteLength(diff) + 1 > budget) continue
    parts.push(diff)
    used += Buffer.byteLength(diff) + 1
  }
  return parts.join('\n')
}
