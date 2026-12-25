import http from 'node:http'
import type { Duplex } from 'node:stream'
import { Events } from 'discord.js'
import WebSocket from 'ws'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { publishedSites, reservedPorts } from './workspace-items.ts'

const logger = createLogger('SITES')
const IDLE_MS = 10 * 60_000
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate'])

export const NAV_SCRIPT = '<script>(()=>{const s=()=>{try{parent.postMessage({type:"vocorum/site-location",href:location.href},"*")}catch{}};addEventListener("load",s);addEventListener("popstate",s);addEventListener("hashchange",s);for(const k of["pushState","replaceState"]){const o=history[k];history[k]=function(...a){const r=o.apply(this,a);s();return r}}})()</script>'

export function injectNav(html: Buffer): Buffer {
  const text = html.toString('utf8')
  const at = text.search(/<head[^>]*>/i)
  if (at >= 0) {
    const end = text.indexOf('>', at) + 1
    return Buffer.from(text.slice(0, end) + NAV_SCRIPT + text.slice(end))
  }
  return Buffer.from(NAV_SCRIPT + text)
}

type Open = { stream: number; port: number; method?: string; path?: string; headers?: Record<string, string | string[]>; inject?: string }

const frame = (stream: number, bytes: Buffer) => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(stream >>> 0)
  return Buffer.concat([head, bytes])
}

const forward = (headers: http.IncomingHttpHeaders | Record<string, string | string[] | undefined>) =>
  Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string | string[]] => entry[1] !== undefined && !HOP.has(entry[0].toLowerCase())))

export function createSiteRelay({ idleMs = IDLE_MS }: { idleMs?: number } = {}) {
  let socket: WebSocket | null = null
  let idle: NodeJS.Timeout | undefined
  let closed = false
  const streams = new Map<number, { write: (bytes: Buffer) => void; end: () => void; abort: () => void }>()
  const pending = new Map<number, Buffer[]>()
  const early = new Map<number, boolean>()

  const send = (value: unknown) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(value))
  const sendBytes = (stream: number, bytes: Buffer) => socket?.readyState === WebSocket.OPEN && bytes.length > 0 && socket.send(frame(stream, bytes))
  const finish = (stream: number, error?: string) => {
    if (!streams.delete(stream)) return
    send({ t: 'SITE_END', d: { stream, ...(error && { error }) } })
    touch()
  }
  function touch() {
    clearTimeout(idle)
    idle = setTimeout(() => {
      if (streams.size > 0) return touch()
      logger.log('relay idle for 10 minutes: closed')
      socket?.close(1000, 'idle')
    }, idleMs)
    idle.unref()
  }

  async function allowed(bot: Bot, port: number): Promise<boolean> {
    if (!Number.isInteger(port) || !Object.values(publishedSites(bot)).includes(port)) return false
    return !(await reservedPorts(bot)).has(port)
  }

  async function open(bot: Bot, d: Open, upgrade: boolean) {
    const { stream } = d
    if (!(await allowed(bot, d.port))) {
      logger.warn(`refused a request for port ${d.port}: not a site this bot published`)
      pending.delete(stream)
      early.delete(stream)
      return send({ t: 'SITE_END', d: { stream, error: 'refused' } })
    }
    const headers = forward(d.headers ?? {})
    const inject = d.inject === 'nav' && !upgrade
    if (inject) delete headers['accept-encoding']
    if (upgrade) Object.assign(headers, { connection: 'Upgrade', upgrade: String((d.headers ?? {})['upgrade'] ?? 'websocket') })
    const request = http.request({ host: '127.0.0.1', port: d.port, method: d.method ?? 'GET', path: d.path ?? '/', headers, setHost: true })
    let ended = false
    streams.set(stream, {
      write: (bytes) => request.write(bytes),
      end: () => {
        ended = true
        request.end()
      },
      abort: () => request.destroy(),
    })
    touch()
    request.on('error', (error: NodeJS.ErrnoException) => finish(stream, error.code === 'ECONNREFUSED' ? 'refused' : error.message))
    for (const bytes of pending.get(stream) ?? []) request.write(bytes)
    pending.delete(stream)
    if (early.has(stream)) {
      const aborted = early.get(stream)
      early.delete(stream)
      if (aborted) {
        request.destroy()
        streams.delete(stream)
        return
      }
      if (!upgrade) {
        ended = true
        request.end()
      }
    }
    if (upgrade) {
      request.on('upgrade', (response, site: Duplex, head) => {
        send({ t: 'SITE_HEAD', d: { stream, status: 101, headers: { ...forward(response.headers), connection: 'Upgrade', upgrade: String(response.headers.upgrade ?? 'websocket') } } })
        if (head.length > 0) sendBytes(stream, head)
        streams.set(stream, { write: (bytes) => site.write(bytes), end: () => site.end(), abort: () => site.destroy() })
        site.on('data', (bytes: Buffer) => sendBytes(stream, bytes))
        site.on('close', () => finish(stream))
        site.on('error', () => finish(stream))
      })
      request.on('response', (response) => {
        response.resume()
        finish(stream, 'refused')
      })
      if (!ended) request.end()
      return
    }
    request.on('response', (response) => {
      const type = String(response.headers['content-type'] ?? '')
      const plain = !response.headers['content-encoding'] || response.headers['content-encoding'] === 'identity'
      if (inject && type.startsWith('text/html') && plain) {
        const parts: Buffer[] = []
        response.on('data', (bytes: Buffer) => parts.push(bytes))
        response.on('end', () => {
          const body = injectNav(Buffer.concat(parts))
          send({ t: 'SITE_HEAD', d: { stream, status: response.statusCode ?? 502, headers: { ...forward(response.headers), 'content-length': String(body.length) } } })
          sendBytes(stream, body)
          finish(stream)
        })
      } else {
        send({ t: 'SITE_HEAD', d: { stream, status: response.statusCode ?? 502, headers: forward(response.headers) } })
        response.on('data', (bytes: Buffer) => sendBytes(stream, bytes))
        response.on('end', () => finish(stream))
      }
      response.on('error', (error) => finish(stream, error.message))
    })
  }

  function connect(bot: Bot) {
    if (closed || !bot.hubGateway || (socket && socket.readyState <= WebSocket.OPEN)) return
    const url = `${bot.hubGateway.replace(/^http/, 'ws')}/hub/workspace/relay`
    const ws = new WebSocket(url, { headers: { authorization: `Bot ${bot.token}` } })
    socket = ws
    ws.on('open', () => {
      logger.log('relay connected')
      touch()
    })
    ws.on('message', (data: Buffer, binary: boolean) => {
      touch()
      if (binary) {
        if (data.length < 4) return
        const id = data.readUInt32BE(0)
        const known = streams.get(id)
        if (known) known.write(data.subarray(4))
        else pending.set(id, [...(pending.get(id) ?? []), data.subarray(4)])
        return
      }
      let message: { t?: unknown; d?: Record<string, unknown> }
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      const d = message.d ?? {}
      const stream = typeof d['stream'] === 'number' ? d['stream'] : null
      if (stream === null) return
      if (message.t === 'SITE_OPEN' || message.t === 'SITE_UPGRADE') {
        return void open(bot, d as Open, message.t === 'SITE_UPGRADE').catch((error: Error) => {
          logger.warn(`site stream ${stream}: ${error.message}`)
          streams.get(stream)?.abort()
          streams.delete(stream)
          send({ t: 'SITE_END', d: { stream, error: error.message } })
        })
      }
      if (message.t === 'SITE_END') {
        const known = streams.get(stream)
        if (!known) return void early.set(stream, typeof d['error'] === 'string')
        if (typeof d['error'] === 'string') {
          known.abort()
          streams.delete(stream)
        } else known.end()
      }
    })
    ws.on('close', () => {
      if (socket === ws) socket = null
      clearTimeout(idle)
      for (const known of streams.values()) known.abort()
      streams.clear()
    })
    ws.on('error', (error) => logger.warn(`relay socket: ${error.message}`))
  }

  return {
    connect,
    start(bot: Bot): () => void {
      const onRaw = (packet: { t?: string }) => {
        if (packet.t === 'SITE_RELAY') connect(bot)
      }
      bot.discord.on(Events.Raw, onRaw)
      return () => {
        closed = true
        bot.discord.off(Events.Raw, onRaw)
        clearTimeout(idle)
        socket?.close(1001, 'stopping')
      }
    },
  }
}

export type SiteRelay = ReturnType<typeof createSiteRelay>
