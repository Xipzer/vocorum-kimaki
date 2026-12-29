import fs from 'node:fs'
import path from 'node:path'

import { createLogger } from './logger.ts'

const logger = createLogger('STATE')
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

export function keptState(file: string): Record<string, unknown> {
  try {
    const value = readState(file)
    if (Array.isArray(value)) throw Error('invalid state')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    if (error.code === undefined) {
      const aside = `${file}.damaged-${Date.now()}`
      fs.renameSync(file, aside)
      failed.delete(path.resolve(file))
      logger.warn(`${path.basename(file)} was empty or damaged, as a power cut leaves a file. What it held is lost here; it lies beside as ${path.basename(aside)}`)
      return {}
    }
    logger.warn(`${path.basename(file)} cannot be read, and is left as it is:`, error)
    return {}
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
  writeWhole(file, value)
}

export function writeWhole(file: string, value: unknown) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, {mode:0o600, flag:'wx', flush:true})
    fs.renameSync(temp,file)
    settleDir(path.dirname(file))
  } finally { fs.rmSync(temp,{force:true}) }
}
