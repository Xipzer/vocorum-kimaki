import { execFile } from 'node:child_process'
import os from 'node:os'

export type MachineNode = { hostname: string; tailnet: { host_name: string; dns_name: string } | null }

export function tailnetOf(status: unknown): MachineNode['tailnet'] {
  const s = status as { BackendState?: unknown; Self?: { HostName?: unknown; DNSName?: unknown } } | null
  if (!s || s.BackendState !== 'Running' || typeof s.Self?.HostName !== 'string' || typeof s.Self.DNSName !== 'string') return null
  return { host_name: s.Self.HostName, dns_name: s.Self.DNSName }
}

function readTailnet(): Promise<MachineNode['tailnet']> {
  return new Promise((resolve) => {
    execFile('tailscale', ['status', '--json'], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null)
      try {
        resolve(tailnetOf(JSON.parse(stdout)))
      } catch {
        resolve(null)
      }
    })
  })
}

let node: Promise<MachineNode> | null = null

export function machineNode(read: () => Promise<MachineNode['tailnet']> = readTailnet): Promise<MachineNode> {
  node ??= read().catch(() => null).then((tailnet) => ({ hostname: os.hostname(), tailnet }))
  return node
}

export function nodeForHello(wait = 1_000, read?: () => Promise<MachineNode['tailnet']>): Promise<MachineNode | undefined> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([machineNode(read), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), wait) })]).finally(() => clearTimeout(timer))
}

export function forgetMachineNode() {
  node = null
}
