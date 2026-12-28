import { Events } from 'discord.js'

import { projectOf, sessionDirectory, type Bot } from './bot.ts'
import { catalogReady } from './sessions.ts'

export const SOON_FEATURE = 'soon'

async function folderOf(bot: Bot, chat: string): Promise<string | null> {
  const session = bot.store.getState().roots[chat]
  if (session) {
    const directory = await sessionDirectory(bot, session)
    return directory instanceof Error ? null : directory
  }
  const project = await projectOf(bot, chat)
  return project instanceof Error ? null : (project?.directory ?? null)
}

export function startSoon(bot: Bot): () => void {
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'SOON') return
    const chat = (packet.d as { thread?: unknown } | null)?.thread
    if (typeof chat !== 'string' || !/^\d{1,20}$/.test(chat)) return
    void folderOf(bot, chat).then((directory) => (directory ? catalogReady(bot, directory) : undefined)).catch(() => {})
  }
  bot.discord.on(Events.Raw, onRaw)
  return () => void bot.discord.off(Events.Raw, onRaw)
}
