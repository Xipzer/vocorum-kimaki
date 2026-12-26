import fs from 'node:fs'
import { createRequire } from 'node:module'

export function ownVersion(from: string = import.meta.url): string {
  try {
    return fs.readFileSync(new URL('./VERSION', from), 'utf8').trim()
  } catch {
    return (createRequire(from)('../package.json') as { version: string }).version
  }
}
