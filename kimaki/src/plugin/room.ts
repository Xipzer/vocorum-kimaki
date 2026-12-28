import { Rpc, type Plugin } from '@opencode/plugin'
import type { SessionContext } from '@opencode/plugin/promise/session'

import { noteFromBot } from './bot-call.ts'

export const ROOM_TOOL = 'room'
export const ROOM_MARK = 'kimaki-room'
export type RoomRun = { words: string; tool: string; question: string; dataDir: string; lockPort: number }

export const ROOM_RPC = 'kimaki-room'
const RoomRpc = Rpc.define({ id: ROOM_RPC, methods: { set: { input: { type: 'object' }, output: { type: 'object' } } }, events: {} })
const SHARED = Symbol.for('kimaki.rooms')
const told = (): Map<string, RoomRun> => Reflect.get(globalThis, SHARED) ?? (Reflect.set(globalThis, SHARED, new Map()), Reflect.get(globalThis, SHARED))

const INPUT = { type: 'object', required: ['command'], additionalProperties: false, properties: { command: { type: 'string' } } } as const
const PATIENCE_MS = 10 * 60_000

export async function registerRoom(ctx: Plugin.Context) {
  const roomOf = async (sessionID: string): Promise<RoomRun | null> => {
    const known = told().get(sessionID)
    if (known) return known
    const mark = (await ctx.session.get({ sessionID }).catch(() => null))?.metadata?.[ROOM_MARK]
    return mark && typeof mark === 'object' ? (mark as RoomRun) : null
  }
  await ctx.tool.transform((editor) => editor.add({
    name: ROOM_TOOL, options: { codemode: false }, description: 'One command in a closed room.', input: INPUT,
    async execute(value, { sessionID }) {
      const room = await roomOf(sessionID), command: unknown = Object(value)['command']
      if (!room) return { content: 'No room.' }
      if (typeof command !== 'string' || !command.trim()) return { content: 'Pass a command.' }
      return { content: (await noteFromBot({ route: 'friend.room', ...room, body: { sessionId: sessionID, command }, patienceMs: PATIENCE_MS })) ?? 'It was not run.' }
    },
  }))
  await ctx.rpc.register(RoomRpc, {
    set: async (input: unknown) => {
      const { sessionID, room } = Object(input) as { sessionID: string; room: RoomRun | null }
      if (room) told().set(sessionID, room)
      else told().delete(sessionID)
      return { taken: true }
    },
  })
  await ctx.session.hook('title', async (event) => {
    if (await roomOf(event.sessionID)) event.result = 'A question'
  })
  return {
    async only(event: SessionContext): Promise<boolean> {
      const room = await roomOf(event.sessionID)
      if (!room) {
        delete event.tools[ROOM_TOOL]
        return false
      }
      for (const name of Object.keys(event.tools)) if (name !== ROOM_TOOL) delete event.tools[name]
      const tool = event.tools[ROOM_TOOL]
      if (tool) Object.assign(tool, { description: room.tool, input: INPUT })
      event.system.splice(0, event.system.length, { type: 'text', text: room.words })
      const kept = event.messages.filter((message) => {
        if (message.role === 'system') return false
        if (message.role !== 'user') return true
        const parts = message.content.filter((part) => part.type === 'text' && part.text === room.question)
        Array.prototype.splice.call(message.content, 0, message.content.length, ...parts)
        return parts.length > 0
      })
      event.messages.splice(0, event.messages.length, ...kept)
      return true
    },
  }
}
