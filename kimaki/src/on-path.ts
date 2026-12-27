import fs from 'node:fs'
import path from 'node:path'

export function onPath(program: string): boolean {
  const names = process.platform === 'win32' ? [`${program}.exe`, `${program}.com`] : [program]
  return (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean).some((folder) => names.some((name) => {
    try {
      fs.accessSync(path.join(folder, name), fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  }))
}
