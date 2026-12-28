import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Events } from 'discord.js'

import { mask } from './mask-secrets.ts'
import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { machineServices } from './machine-services.ts'
import { maskSecrets } from './secret-mask.ts'

const logger = createLogger('MACHINE')

const TAIL_BYTES = 512 * 1024
export const MAX_SAMPLING_MS = 60_000

type Times = Array<{ idle: number; total: number }>
const cpuTimes = (): Times => os.cpus().map(({ times: t }) => ({ idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }))

export async function sample(before: Times | null): Promise<{ times: Times; body: Record<string, unknown> }> {
  const times = cpuTimes()
  const cpu = times.map((core, n) => {
    const was = before?.[n]
    const spent = was ? core.total - was.total : 0
    return was && spent > 0 ? Math.round((1 - (core.idle - was.idle) / spent) * 1000) / 10 : 0
  })
  const disk = await fs.promises.statfs(os.homedir()).catch(() => null)
  return {
    times,
    body: {
      cpu,
      mem: { used: os.totalmem() - os.freemem(), total: os.totalmem() },
      disk: disk ? { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize } : { used: 0, total: 0 },
    },
  }
}

export type LogLine = { at: number; level: 'info' | 'warn' | 'error'; text: string }
const LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+([A-Z]+)\s+(.*)$/
const LEVELS: Record<string, LogLine['level']> = { WARN: 'warn', ERROR: 'error' }

export async function tailLog(file: string, count: number, label = ''): Promise<LogLine[]> {
  const handle = await fs.promises.open(file, 'r').catch(() => null)
  if (!handle) return []
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    const raw = buffer.toString('utf8').split('\n')
    if (length < size) raw.shift()
    const out: LogLine[] = []
    for (const line of raw) {
      if (!line.trim()) continue
      const m = LINE.exec(line)
      if (m) out.push({ at: Date.parse(m[1]!), level: LEVELS[m[2]!] ?? 'info', text: `${label}${m[3]!}` })
      else if (out.length) out[out.length - 1]!.text += `\n${line}`
    }
    return out.slice(-count).map((entry) => ({ ...entry, text: maskSecrets(mask(entry.text)).slice(0, 4000) }))
  } finally {
    await handle.close()
  }
}

export function createMachineStatus({ maxSamplingMs = MAX_SAMPLING_MS, services = machineServices }: { maxSamplingMs?: number; services?: typeof machineServices } = {}) {
  return {
    start(bot: Bot): () => void {
      if (!bot.hubGateway) return () => undefined
      const hub = bot.hubGateway
      const put = (route: string, body: unknown) =>
        fetch(`${hub}${route}`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
          .then((response) => (response.ok ? null : response.status), () => 'no answer')

      let timer: ReturnType<typeof setInterval> | undefined
      let until = 0
      let last: Times | null = null
      let pace = 0
      const stopSampling = () => {
        clearInterval(timer)
        timer = undefined
        last = null
      }
      const tick = async () => {
        if (Date.now() > until) return stopSampling()
        const { times, body } = await sample(last)
        last = times
        const response = await fetch(`${hub}/hub/machines/stats`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }).catch(() => null)
        if (!response?.ok) return void logger.warn(`machine numbers not taken: ${response?.status ?? 'no answer'}`)
        const answer = (await response.json().catch(() => null)) as { every_s?: unknown } | null
        if (answer && answer.every_s === 0) stopSampling()
        else if (answer && typeof answer.every_s === 'number' && answer.every_s > 0) until = Date.now() + maxSamplingMs
      }
      const onRaw = (packet: { t?: string; d?: unknown }) => {
        const d = packet.d && typeof packet.d === 'object' ? (packet.d as Record<string, unknown>) : null
        if (!d) return
        if (packet.t === 'MACHINE_STATS') {
          const every = Number(d['every_s'])
          if (!Number.isFinite(every) || every <= 0) return stopSampling()
          until = Date.now() + maxSamplingMs
          if (timer && every === pace) return
          stopSampling()
          pace = every
          last = cpuTimes()
          timer = setInterval(() => void tick(), Math.max(1, every) * 1000)
          timer.unref()
        }
        if (packet.t === 'MACHINE_SERVICES' && typeof d['request'] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d['request'])) {
          const request = d['request']
          void services().then(async (all) => {
            const failed = await put(`/hub/machines/services/${request}`, all ? { services: all } : { error: 'unavailable' })
            if (failed !== null) logger.warn(`services not taken: ${failed}`)
          })
        }
        if (packet.t === 'MACHINE_LOG' && typeof d['request'] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d['request'])) {
          const request = d['request']
          const count = Math.min(1000, Math.max(1, Number(d['lines']) || 200))
          void (async () => {
            const lines = await tailLog(path.join(bot.dataDir, 'kimaki.log'), count)
            const failed = await put(`/hub/machines/log/${request}`, { lines })
            if (failed !== null) logger.warn(`log tail not taken: ${failed}`)
          })()
        }
      }
      bot.discord.on(Events.Raw, onRaw)
      return () => {
        bot.discord.off(Events.Raw, onRaw)
        stopSampling()
      }
    },
  }
}

export type MachineStatus = ReturnType<typeof createMachineStatus>
