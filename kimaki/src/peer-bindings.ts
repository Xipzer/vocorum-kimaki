import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import type { Bot } from './bot.ts'
import { readState } from './fork-state.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('BINDINGS')
export const missingSession = 'No agent is connected to this thread. Send a message in the project channel to start a new session.'

export function loadPeerBindings(bot: Bot, wanted?: string) {
  if (!bot.hubUrl || (wanted && bot.store.getState().roots[wanted])) return
  const state = bot.store.getState()
  const roots: Record<string,string> = {}
  const sessionThreads: Record<string,string> = {}
  for (const dir of bot.peerDataDirs) {
    try {
      let copies: Record<string,{thread:string}> = {}
      try { copies = readState(path.join(dir,'hub-threads.json')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      const db = new DatabaseSync(path.join(dir,'kimaki.db'),{readOnly:true})
      try {
        const rows = db.prepare(`SELECT thread_id,session_id FROM thread_sessions WHERE thread_id NOT IN (SELECT channel_id FROM channel_directories) ORDER BY updated_at DESC`)
        for (const row of rows.iterate()) {
          const peer = String(row.thread_id)
          const thread = copies[peer]?.thread ?? peer
          const session = String(row.session_id)
          if ((wanted && thread !== wanted) || !/^\d{1,20}$/.test(thread) || !session.startsWith('ses_')) continue
          if (state.roots[thread] || roots[thread] || state.sessionThreads[session] || sessionThreads[session]) continue
          roots[thread] = session
          sessionThreads[session] = thread
        }
      } finally { db.close() }
    } catch (error) { logger.warn('Could not read peer bindings',error) }
  }
  if (Object.keys(roots).length) bot.store.setState({roots:{...state.roots,...roots}, sessionThreads:{...state.sessionThreads,...sessionThreads}})
}
