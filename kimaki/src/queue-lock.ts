import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

type Owner = { dataDir: string; peerDataDirs: readonly string[] }
const STALE_MS = 60_000
const LOOK_MS = 20

const folderOf = ({ dataDir, peerDataDirs }: Owner) => path.join([dataDir, ...peerDataDirs].map((dir) => path.resolve(dir)).sort()[0]!, 'queue-locks')
const fileOf = (owner: Owner, sessionID: string) => path.join(folderOf(owner), sessionID.replace(/\W/g, ''))

function held(file: string): { said: string; left: boolean } | null {
  try {
    const left = Date.now() - fs.statSync(file).mtimeMs > STALE_MS
    return { said: fs.readFileSync(file, 'utf8'), left }
  } catch {
    return null
  }
}

function clear(file: string, said: string) {
  const aside = `${file}.${crypto.randomUUID()}`
  try {
    fs.renameSync(file, aside)
    if (fs.readFileSync(aside, 'utf8') !== said) fs.linkSync(aside, file)
  } catch {}
  try { fs.rmSync(aside, { force: true }) } catch {}
}

export function freeQueueLocks(owner: Owner, needed: (sessionID: string) => boolean) {
  if (!owner.peerDataDirs?.length) return
  const folder = folderOf(owner)
  for (const session of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    const file = path.join(folder, session)
    try { if (!needed(session) && held(file)?.said.endsWith(` ${path.resolve(owner.dataDir)}`)) fs.rmSync(file) } catch {}
  }
}

export async function withQueueLock<T>(owner: Owner, sessionID: string, task: () => Promise<T>, open = () => false): Promise<T> {
  if (!owner.peerDataDirs?.length) return task()
  const file = fileOf(owner, sessionID), name = path.resolve(owner.dataDir)
  let mine = `${crypto.randomUUID()} ${name}`
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }) } catch { return task() }
  for (;;) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return task()
    }
    const other = held(file)
    if (other?.left) clear(file, other.said)
    else if (other?.said.endsWith(` ${name}`)) {
      mine = other.said
      break
    }
    await sleep(LOOK_MS)
  }
  try {
    return await task()
  } finally {
    try { if (!open() && fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file) } catch {}
  }
}
