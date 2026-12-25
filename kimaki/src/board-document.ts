import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BOARD_BYTES, admit, blockText, parseBlock, splitBoard } from './board-blocks.ts'
import { cleanBlock, mask, maskBlocks } from './board-mask.ts'
import { ConfigError } from './errors.ts'

export const BOARD_NAME = 'board.panel.md'
export const BOARD_LIMIT = BOARD_BYTES
export const boardError = (reason: string) => new ConfigError({ reason })

export function reservedBoardFile(files?: readonly { name: string }[]) {
  return files?.some(f => path.win32.basename(f.name).replace(/^\.+/, '').toLowerCase() === BOARD_NAME)
    ? boardError('board.panel.md is reserved. Use kimaki panel to publish a Board, or rename the ordinary attachment.') : null
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\uD800-\uDFFF]/u
export function publicBoardText(s: string) {
  return !CONTROL.test(s) && mask(s) === s
}

export function prepareBlocks(markdown: string): { body: string; notes: string[] } {
  const notes: string[] = []
  const state = { blocks: 0, ids: new Set<string>() }
  let n = 0, prose = false
  for (const segment of splitBoard(markdown)) {
    if (!segment.fence) { if (mask(segment.text) !== segment.text) prose = true; continue }
    const { kind } = segment.fence, where = `Block ${++n} (board:${kind})`
    const { parsed } = cleanBlock(kind, segment.fence.body)
    if (!('block' in parsed)) { notes.push(`${where} is shown as text: ${parsed.invalid}.`); continue }
    if (parsed.block.redacted && !/"redacted"\s*:\s*true/.test(segment.fence.body)) notes.push(`${where} had a secret; that part shows as [redacted].`)
    const admitted = admit(parsed, state)
    if (!('block' in admitted)) notes.push(`${where} is shown as text: ${admitted.invalid}.`)
  }
  if (prose) notes.push('Some text had a secret; it shows as [redacted].')
  return { body: maskBlocks(markdown), notes }
}

export function renderBoard(title: string, markdown: string, v: number, open = false, versioned = true) {
  if (!title.trim() || title !== title.trim() || Buffer.byteLength(title) > 256 || /[\r\n\t\u0085\u2028\u2029]/.test(title)) return boardError('Use a single-line public title of at most 256 bytes.')
  if (!Number.isSafeInteger(v) || v < 1) return boardError('Invalid Board version.')
  const raw = markdown.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!raw.trim() || /^---(?:\n|$)/.test(raw)) return boardError('Pass the public Markdown body without frontmatter. Kimaki writes the Board header.')
  const { body, notes } = prepareBlocks(raw)
  if (!publicBoardText(title) || CONTROL.test(body)) return boardError('The title holds a secret, or the Board has invalid text. Use a public title.')
  const actions = versioned && splitBoard(body).some((s) => s.fence?.kind === 'actions' && /"id"\s*:/.test(s.fence.body))
  const text = `---\npanel: board\ntitle: ${JSON.stringify(title)}\nv: ${v}\n${open ? 'open: true\n' : ''}${actions ? 'actions: 2\n' : ''}---\n${body}\n`
  if (Buffer.byteLength(text) > BOARD_LIMIT) return boardError('Board exceeds 1 MiB including its UTF-8 header. Shorten it: attach a long diff, log or image to the thread and reference it from a summary block.')
  return { text, body, notes, actions, digest: crypto.createHash('sha256').update(JSON.stringify([title, body])).digest('hex') }
}

export function validBoardPath(file: string) {
  const parts = file.split('/')
  return file.length <= 512 && !path.isAbsolute(file) && !path.win32.isAbsolute(file) && !/[\\:\x00-\x1f*?~]/.test(file) &&
    parts.every(p => p && !p.startsWith('.') && !/^(?:id_|wallet(?:[._-]|$)|keypair|credentials?(?:[._-]|$)|secrets?(?:[._-]|$))|\.(?:pem|p12|pfx|key|env)(?:\.|$)/i.test(p)) && /\.md$/i.test(file)
}

export async function readBoardFile(project: string, file: string, expectedRoot?: string): Promise<ConfigError | { body: string; root: string }> {
  if (!validBoardPath(file)) return boardError('Choose a visible project-relative Markdown file, without links, credentials or parent paths.')
  const failed = () => boardError('Cannot publish this file. Use a regular UTF-8 Markdown file inside the registered project, at most 1 MiB.')
  try {
    const root = await fs.promises.realpath(project)
    if ((expectedRoot && root !== expectedRoot) || root === path.parse(root).root || root === await fs.promises.realpath(os.homedir())) return failed()
    const absolute = path.join(root, file)
    if (await fs.promises.realpath(absolute) !== absolute) return failed()
    const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(BOARD_LIMIT)) return failed()
      if (process.platform === 'linux' && await fs.promises.realpath(`/proc/self/fd/${handle.fd}`) !== absolute) return failed()
      const buf = Buffer.alloc(BOARD_LIMIT + 1)
      let n = 0
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, n)
        if (!bytesRead) break
        n += bytesRead
      }
      const after = await fs.promises.lstat(absolute, { bigint: true })
      if (n > BOARD_LIMIT || BigInt(n) !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n || after.ctimeNs !== before.ctimeNs || await fs.promises.realpath(absolute) !== absolute) return failed()
      if (await fs.promises.realpath(project) !== root) return failed()
      return { root, body: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)) }
    } finally { await handle.close() }
  } catch { return failed() }
}

const TODO_OUTCOME: Record<string, 'pending' | 'running' | 'done' | 'skipped'> = { pending: 'pending', in_progress: 'running', completed: 'done', cancelled: 'skipped' }
export function publicTodoSteps(input: unknown): string | null {
  if (!input || typeof input !== 'object' || !('todos' in input) || !Array.isArray(input.todos) || input.todos.length > 128) return null
  const items: Array<{ label: string; outcome: string; active?: true }> = []
  let active = false
  for (const todo of input.todos) {
    if (!todo || typeof todo !== 'object' || typeof todo.content !== 'string' || !todo.content.trim() || todo.content.length > 512 || /[\r\n]/.test(todo.content) || !publicBoardText(todo.content)) return null
    const outcome = TODO_OUTCOME[String(todo.status)]
    if (!outcome) return null
    const text = todo.content.trim(), label = text.length > 120 ? `${text.slice(0, 119)}…` : text
    const first = outcome === 'running' && !active
    if (first) active = true
    items.push({ label, outcome, ...(first && { active: true as const }) })
  }
  if (items.length === 0) return ''
  while (items.length > 40) {
    const i = items.findIndex((item) => item.outcome === 'done' || item.outcome === 'skipped')
    items.splice(i < 0 ? 40 : i, i < 0 ? items.length - 40 : 1)
  }
  const parsed = parseBlock('steps', JSON.stringify({ id: 'steps', items }))
  return 'block' in parsed ? blockText(parsed.block) : null
}

export function boardWithSteps(body: string, steps: string | null) {
  return boardWithSection(body, 'Steps', steps)
}

export function boardWithSection(body: string, heading: string, steps: string | null) {
  if (steps === null) return body
  const lines = body.split('\n')
  let fence = '', i = -1, end = lines.length
  for (const [n, line] of lines.entries()) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (run?.[1]?.startsWith(fence) && !run[2]?.trim()) fence = ''
      continue
    }
    if (run) { fence = run[1]!; continue }
    if (i < 0 && new RegExp(`^ {0,3}##\\s+${heading}(?:\\s+#+)?\\s*$`, 'i').test(line)) i = n
    else if (i >= 0 && /^ {0,3}#{1,2}\s/.test(line)) { end = n; break }
  }
  const section = steps ? [`## ${heading}`, steps, ''] : []
  if (i < 0) return steps ? `${body.trimEnd()}\n\n${section.join('\n')}` : body
  return [...lines.slice(0, i), ...section, ...lines.slice(end)].join('\n')
}
