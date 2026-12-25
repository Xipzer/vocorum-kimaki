import fs from 'node:fs'
import path from 'node:path'

const failed = new Set<string>()
export function readState(file: string) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value === null || typeof value !== 'object') throw Error('invalid state')
    return value
  } catch (error) {
    if (error.code !== 'ENOENT') failed.add(path.resolve(file))
    throw error
  }
}

export function settleDir(dir: string) {
  if (process.platform === 'win32') return
  const handle = fs.openSync(dir, 'r')
  try { fs.fsyncSync(handle) } finally { fs.closeSync(handle) }
}

export function saveState(file: string, value: unknown) {
  if (failed.has(path.resolve(file))) throw Error(`Refusing to replace unreadable ${path.basename(file)}`)
  try {
    const prior = readState(file)
    if (Array.isArray(prior) !== Array.isArray(value)) throw Error('incompatible state')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, {mode:0o600, flag:'wx', flush:true})
    fs.renameSync(temp,file)
    settleDir(path.dirname(file))
  } finally { fs.rmSync(temp,{force:true}) }
}
