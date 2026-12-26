import type { V2Event } from '@opencode/client'

import type { Bot } from './bot.ts'
import { hubJson, hubSender } from './hub-sender.ts'

const PROGRESS_CHARS = 4_000
const TOOLS_KEPT = 50

type Tool = { id: string; name: string; title?: string; status: 'running' | 'done' | 'failed'; progress?: string; called?: boolean }
type Run = {
  run: string
  block: string | null
  text: string
  hubLength: number | null
  tools: Map<string, Tool>
  toolsDirty: boolean
  reasoningDirty: boolean
  answer: { block: string | null; text: string; hubLength: number | null; dirty: boolean; refused: boolean }
  ended: boolean
  generation: number
}

function titleOf(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined
  for (const key of ['description', 'command', 'filePath', 'path', 'pattern', 'url', 'query']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').slice(0, 200)
  }
  return undefined
}

export function liveTools(tools: Iterable<Tool>): Array<Omit<Tool, 'called'>> {
  return [...tools].filter((tool) => tool.called && tool.status === 'running').map(({ called: _called, ...tool }) => tool)
}

function progressOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const output = metadata?.['output']
  return typeof output === 'string' && output ? output.slice(-PROGRESS_CHARS) : undefined
}

export function createHubLive({ hubUrl }: { hubUrl: string | null }) {
  let bot: Bot | null = null
  let on = false
  let lastSeq = 0
  const seq = () => (lastSeq = Math.max(Date.now(), lastSeq + 1))
  const runs = new Map<string, Run>()

  function flush(thread: string) {
    const r = runs.get(thread)
    if (!r || !bot || !hubUrl || !on) return
    const terminal = r.ended
    hubSender(bot).submit(`live:${thread}`, { latest: !terminal, delay: terminal ? 0 : 90, send: () => send(thread, r, terminal) })
  }

  function answerOf({ answer }: Run) {
    const from = answer.hubLength ?? 0
    return { block: answer.block, offset: from, text: answer.text.slice(from) }
  }

  async function send(thread: string, r: Run, terminal: boolean) {
    if (!bot || !on) return false
    if (!terminal && (r.ended || runs.get(thread) !== r)) return true
    const generation = ++r.generation
    if (terminal && r.answer.dirty && r.answer.block && !r.answer.refused) {
      r.answer.dirty = false
      await hubJson(bot.token, `${hubUrl}/hub/live/${thread}`, { seq: seq(), run: r.run, answer: answerOf(r) }).catch(() => null)
      if (r.generation !== generation) return false
    }
    const block = r.block
    const offset = r.hubLength ?? 0
    const body: Record<string, unknown> = { seq: seq(), run: r.run }
    if (r.ended) Object.assign(body, { reasoning: null, tools: [] })
    else {
      if (r.reasoningDirty && r.block) body['reasoning'] = { block: r.block, offset, text: r.text.slice(offset) }
      if (r.toolsDirty) body['tools'] = liveTools(r.tools.values())
      if (r.answer.dirty && r.answer.block && !r.answer.refused) body['answer'] = answerOf(r)
    }
    const length = r.text.length
    const answerBlock = r.answer.block
    const answerLength = r.answer.text.length
    r.toolsDirty = false
    const response = await hubJson(bot.token, `${hubUrl}/hub/live/${thread}`, body).catch(() => null)
    const answer = await response?.json().catch(() => null) as { length?: unknown; answer_length?: unknown; stale?: unknown } | null
    if (r.generation !== generation) return false
    if (terminal) {
      if (!response?.ok) return false
      if (runs.get(thread) === r) runs.delete(thread)
      return true
    }
    if (r.ended || runs.get(thread) !== r) return true
    if (!response?.ok) {
      r.toolsDirty ||= 'tools' in body
      if (r.block === block && response?.status === 409) { r.hubLength = null; r.reasoningDirty = !!block }
      if (r.answer.block === answerBlock && response?.status === 409 && 'answer' in body) { r.answer.hubLength = null; r.answer.dirty = true }
      return false
    }
    if (body['answer'] && r.answer.block === answerBlock) {
      if (answer?.answer_length === undefined && !answer?.stale) r.answer.refused = true
      r.answer.hubLength = answer?.answer_length === answerLength ? answerLength : null
      r.answer.dirty = r.answer.text.length !== answerLength || r.answer.hubLength === null
    }
    if (r.block === block && body['reasoning']) {
      r.hubLength = answer?.length === length ? length : null
      r.reasoningDirty = r.text.length !== length
    }
    return true
  }

  function runOf(thread: string, at: string): Run {
    let r = runs.get(thread)
    if (!r || r.ended) {
      r = { run: at, block: null, text: '', hubLength: null, tools: new Map(), toolsDirty: false, reasoningDirty: false, answer: { block: null, text: '', hubLength: null, dirty: false, refused: false }, ended: false, generation: 0 }
      runs.set(thread, r)
    }
    return r
  }

  function observe(event: V2Event) {
    if (!bot || !on) return
    const data = (event as { data?: { sessionID?: string } }).data
    const sessionId = data?.sessionID
    if (!sessionId) return
    const thread = bot.store.getState().sessionThreads[sessionId]
    if (!thread || bot.store.getState().roots[thread] !== sessionId) return
    switch (event.type) {
      case 'session.execution.started': {
        const r = runs.get(thread)
        if (r && !r.ended) return
        runOf(thread, event.id)
        return
      }
      case 'session.reasoning.started': {
        const r = runOf(thread, event.id)
        r.block = `${event.data.assistantMessageID}:${event.data.ordinal}`
        r.text = ''
        r.hubLength = null
        r.reasoningDirty = true
        return void flush(thread)
      }
      case 'session.reasoning.delta': {
        const r = runs.get(thread)
        if (!r || r.block !== `${event.data.assistantMessageID}:${event.data.ordinal}`) return
        r.text += event.data.delta
        r.reasoningDirty = true
        return void flush(thread)
      }
      case 'session.text.started': {
        const r = runOf(thread, event.id)
        r.answer = { ...r.answer, block: `${event.data.assistantMessageID}:${event.data.ordinal}`, text: '', hubLength: null, dirty: true }
        return void flush(thread)
      }
      case 'session.text.delta': {
        const r = runs.get(thread)
        if (!r || r.answer.block !== `${event.data.assistantMessageID}:${event.data.ordinal}`) return
        r.answer.text += event.data.delta
        r.answer.dirty = true
        return void flush(thread)
      }
      case 'session.text.ended': {
        const r = runs.get(thread)
        if (!r || r.answer.block !== `${event.data.assistantMessageID}:${event.data.ordinal}` || r.answer.text === event.data.text) return
        r.answer.text = event.data.text
        r.answer.hubLength = null
        r.answer.dirty = true
        return void flush(thread)
      }
      case 'session.tool.input.started': {
        const r = runOf(thread, event.id)
        r.tools.set(event.data.id, { id: event.data.id, name: event.data.name, status: 'running' })
        while (r.tools.size > TOOLS_KEPT) r.tools.delete(r.tools.keys().next().value!)
        r.toolsDirty = true
        return void flush(thread)
      }
      case 'session.tool.called':
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const r = runs.get(thread)
        const tool = r?.tools.get(event.data.id)
        if (!r || !tool) return
        if (event.type === 'session.tool.called') { tool.called = true; const title = titleOf(event.data.input); if (title) tool.title = title }
        if (event.type === 'session.tool.progress') { const progress = progressOf(event.data.metadata); if (progress) tool.progress = progress }
        if (event.type === 'session.tool.success') tool.status = 'done'
        if (event.type === 'session.tool.failed') tool.status = 'failed'
        r.toolsDirty = true
        return void flush(thread)
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const r = runs.get(thread)
        if (!r || r.ended) return
        r.ended = true
        return void flush(thread)
      }
    }
  }

  return {
    setOn(value: boolean) {
      on = value && !!hubUrl
      if (!on || !bot) return
      for (const [thread, r] of runs) {
        if (r.ended) continue
        r.generation++
        r.hubLength = null
        r.reasoningDirty = !!r.block
        r.toolsDirty = true
        r.answer.hubLength = null
        r.answer.dirty = !!r.answer.block
        flush(thread)
      }
      hubSender(bot).wake()
    },
    start(b: Bot) {
      bot = b
      if (!hubUrl) return () => undefined
      const off = b.opencode.subscribe(observe)
      return () => { on = false; off(); runs.clear() }
    },
  }
}

export type HubLive = ReturnType<typeof createHubLive>
