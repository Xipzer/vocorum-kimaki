import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { mask } from './mask-secrets.ts'
import { maskSecrets } from './secret-mask.ts'

const exec = promisify(execFile)
export type Run = (command: string, args: string[]) => Promise<string>
const run: Run = async (command, args) => (await exec(command, args, { timeout: 10_000, maxBuffer: 16 << 20 })).stdout

export type MachineService = {
  unit: string
  description: string
  status: 'running' | 'waiting' | 'stopped' | 'failed' | 'restarting' | 'starting'
  since: string | null
  memory: number | null
  restarts: number
  error: string | null
}
const MOST = 300

const PROPS = ['Id', 'Description', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus', 'NRestarts', 'FragmentPath', 'ActiveEnterTimestamp', 'InactiveEnterTimestamp', 'MemoryCurrent', 'TriggeredBy']
const stamp = (text: string | undefined) => {
  const at = text && text !== 'n/a' ? Date.parse(text.replace(/^\w{3} /, '').replace(/ ([A-Z]{2,5})$/, '')) : NaN
  return Number.isNaN(at) ? null : new Date(at).toISOString()
}
const why = (result: string | undefined, code: string | undefined) => (code && code !== '0' && (result === 'exit-code' || !result) ? `exit ${code}` : result && result !== 'success' ? result.replace(/-/g, ' ') : null)

export async function linuxServices(call: Run = run, folder = path.join(os.homedir(), '.config/systemd/user')): Promise<MachineService[]> {
  const listed = await call('systemctl', ['--user', 'list-units', '--type=service', '--all', '--output=json', '--no-pager'])
  const names = (JSON.parse(listed) as Array<{ unit: string; load: string }>).filter((u) => /^[\w@.:-]+\.service$/.test(u.unit) && u.load !== 'not-found').map((u) => u.unit)
  if (!names.length) return []
  const shown = await call('systemctl', ['--user', 'show', ...names, `-p${PROPS.join(',')}`, '--no-pager'])
  return shown.split(/\n\n+/).flatMap((block): MachineService[] => {
    const u = Object.fromEntries(block.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    const file = u['FragmentPath'] ?? '', unit = u['Id'], once = file.includes('/transient/')
    if (!unit || !(once || file.startsWith(`${folder}/`))) return []
    const active = u['ActiveState'], sub = u['SubState']
    const status = active === 'failed' ? 'failed' : sub === 'auto-restart' ? 'restarting' : active === 'activating' || active === 'reloading' ? 'starting' : active === 'active' ? (sub === 'running' ? 'running' : 'waiting') : u['TriggeredBy'] ? 'waiting' : 'stopped'
    if (once && (status === 'stopped' || status === 'waiting')) return []
    return [{
      unit, status,
      description: once || u['Description'] === unit ? '' : (u['Description'] ?? ''),
      since: (active === 'active' ? stamp(u['ActiveEnterTimestamp']) : null) ?? stamp(u['InactiveEnterTimestamp']),
      memory: status === 'running' && /^\d+$/.test(u['MemoryCurrent'] ?? '') ? Number(u['MemoryCurrent']) : null,
      restarts: Number(u['NRestarts']) || 0,
      error: status === 'failed' || status === 'restarting' ? why(u['Result'], u['ExecMainStatus']) : null,
    }]
  })
}

const VENDOR = /^com\.(?:apple|google|jetbrains|valvesoftware|microsoft|adobe|spotify|dropbox|docker|oracle)\./
export function elapsed(text: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text)
  return m ? (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null
}

export async function macServices(call: Run = run, folder = path.join(os.homedir(), 'Library/LaunchAgents'), now = Date.now(), uid = os.userInfo().uid): Promise<MachineService[]> {
  const labels = (await fs.promises.readdir(folder).catch(() => [] as string[])).filter((file) => file.endsWith('.plist')).map((file) => file.slice(0, -6)).filter((label) => /^[\w.-]+$/.test(label) && !VENDOR.test(label))
  if (!labels.length) return []
  const loaded = new Map([...(await call('launchctl', ['print', `gui/${uid}`])).matchAll(/^\s+(\d+)\s+(\S+)\s+(\S+)$/gm)].map(([, pid, code, label]) => [label!, { pid: Number(pid) || null, code: Number(code) || 0 }]))
  const pids = labels.flatMap((label) => loaded.get(label)?.pid ?? [])
  const live = new Map((pids.length ? await call('ps', ['-o', 'pid=,etime=,rss=', '-p', pids.join(',')]).catch(() => '') : '').split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row.length === 3).map(([pid, up, rss]) => [Number(pid), { up: elapsed(up!), rss: Number(rss) * 1024 }]))
  return labels.map((label): MachineService => {
    const job = loaded.get(label), proc = job?.pid ? live.get(job.pid) : undefined
    const failed = Boolean(job && !job.pid && job.code > 0)
    return {
      unit: label, description: '', status: !job ? 'stopped' : job.pid ? 'running' : failed ? 'failed' : 'waiting',
      since: proc?.up != null ? new Date(now - proc.up * 1000).toISOString() : null, memory: proc?.rss || null, restarts: 0, error: failed ? `exit ${job!.code}` : null,
    }
  })
}

const RANK: Record<MachineService['status'], number> = { failed: 0, restarting: 1, running: 2, starting: 3, waiting: 4, stopped: 5 }
export async function machineServices(platform: NodeJS.Platform = process.platform): Promise<MachineService[] | null> {
  const all = await (platform === 'linux' ? linuxServices() : platform === 'darwin' ? macServices() : Promise.resolve(null)).catch(() => null)
  return all && all.sort((a, b) => RANK[a.status] - RANK[b.status] || a.unit.localeCompare(b.unit)).slice(0, MOST).map((s) => ({ ...s, description: maskSecrets(mask(s.description)).slice(0, 200) }))
}
