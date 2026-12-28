import { Events, type Client } from 'discord.js'

import type { Replied } from './replied.ts'
import type { Route } from './routes.ts'

const CHOICES = ['queue', 'fork', 'add'] as const
export type Delivery = (typeof CHOICES)[number]
export type Obligation = { id:string; revision:number }
export type Spoken = { unheard: string[]; line?: true }
export type Start = { model: string; variant: string | null }
export type Capture = { delivery?:Delivery; obligation?:Obligation; spoken?:Spoken; replied?:Replied; start?:Start; again?:true }

export function readStart(raw: unknown): Start | null {
  const start = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['start'] : undefined
  const { model, variant } = (start && typeof start === 'object' ? start : {}) as Record<string, unknown>
  return typeof model === 'string' && model ? { model, variant: typeof variant === 'string' && variant ? variant : null } : null
}

const KEEP = 1000

export function createDeliveries() {
  const byMessage = new Map<string, Capture>()
  return {
    watch(discord: Pick<Client, 'on' | 'off'>, onOwed?: (channelId:string, messageId:string, captured:Capture)=>void, onReady?: ()=>void) {
      const onRaw = (packet: { t?: unknown; d?: unknown }) => {
        if (packet.t === 'READY') return onReady?.()
        if (packet.t !== 'MESSAGE_CREATE' || !packet.d || typeof packet.d !== 'object') return
        const { id, delivery, obligation, talk } = packet.d as { id?: unknown; delivery?: unknown; obligation?: Obligation & { with?: { unheard?: unknown; line?: unknown } }; talk?: unknown }
        if (typeof id !== 'string') return
        const captured: Capture = {}
        const start = readStart(packet.d)
        if (start) captured.start = start
        const choice = CHOICES.find((known) => known === delivery)
        if (choice) captured.delivery = choice
        if (typeof obligation?.id === 'string' && obligation.id && Number.isSafeInteger(obligation.revision) && obligation.revision>=0) {
          captured.obligation = { id:obligation.id, revision:obligation.revision }
        }
        if (talk === true) {
          const unheard = obligation?.with?.unheard
          captured.spoken = { unheard: Array.isArray(unheard) ? unheard.filter((from): from is string => typeof from === 'string').slice(-8).map((from) => from.slice(0, 100)) : [], ...(obligation?.with?.line === true && { line: true }) }
        }
        if (!captured.delivery && !captured.obligation && !captured.spoken && !captured.start) { byMessage.delete(id); return }
        byMessage.set(id, captured)
        const channelId = (packet.d as {channel_id?:unknown}).channel_id
        if (captured.obligation && typeof channelId === 'string') onOwed?.(channelId,id,captured)
        if (byMessage.size > KEEP) byMessage.delete(byMessage.keys().next().value!)
      }
      discord.on(Events.Raw, onRaw)
      return () => void discord.off(Events.Raw, onRaw)
    },
    capture(messageId:string):Capture { return byMessage.get(messageId) ?? {} },
    add(messageId: string, more: Capture) {
      byMessage.set(messageId, { ...byMessage.get(messageId), ...more })
      if (byMessage.size > KEEP) byMessage.delete(byMessage.keys().next().value!)
    },
    of(messageId: string): Delivery | undefined {
      return byMessage.get(messageId)?.delivery
    },
  }
}

export function withDelivery(route: Route, delivery: Delivery | undefined): Route {
  if (!delivery) return route
  if (route.kind === 'command') return delivery === 'queue' ? { ...route, queue: true } : delivery === 'add' && !route.queue ? { ...route, add: true } : route
  if (delivery === 'add') return route.kind === 'steer' ? { ...route, kind: 'add' } : route
  if (route.kind === 'steer' || route.kind === 'queue' || route.kind === 'btw' || route.kind === 'fork') {
    return { ...route, kind: delivery === 'queue' ? 'queue' : 'fork' }
  }
  return route
}
