import fs from 'node:fs/promises'
import path from 'node:path'

import { inside } from './worktrees.ts'

const HEAD_BYTES = 4096
const oneLine = (text: string) => [...text.replace(/\s+/g, ' ').trim()].slice(0, 100).join('').trim() || undefined

export async function routineTitle({ name, prompt, directory }: { name?: unknown; prompt: string; directory: string | null }): Promise<string | undefined> {
  const given = typeof name === 'string' ? oneLine(name) : undefined
  if (given || !directory) return given
  const file = /(?:^|[\s`'"(<])([^\s`'"()<>]+\.md)(?![\w/])/.exec(prompt)?.[1]
  const head = file && await headOf(path.resolve(directory, file), directory).catch(() => null)
  const title = head && /^---\r?\n([\s\S]*?)\r?\n---/.exec(head)?.[1]?.match(/^title:[ \t]*(.+)$/m)?.[1]?.trim()
  if (!title || /^[>|][+-]?\d?$/.test(title)) return undefined
  return oneLine(/^(["']).*\1$/.test(title) ? title.slice(1, -1) : title)
}

async function headOf(file: string, directory: string): Promise<string | null> {
  const [real, root] = await Promise.all([fs.realpath(file), fs.realpath(directory)])
  if (!inside({ parent: root, candidate: real }) || !(await fs.stat(real)).isFile()) return null
  const handle = await fs.open(real)
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '')
  } finally {
    await handle.close()
  }
}
