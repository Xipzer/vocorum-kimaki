import { Plugin, Skill } from '@opencode/plugin'
import type { SessionContext } from '@opencode/plugin/promise/session'
import { Schema } from 'effect'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

import { autostartBot } from '../autostart.ts'
import { readBuiltinSkills } from '../builtin-skills.ts'
import { fileEditTool, recordToolEdits } from '../file-edit-log.ts'
import { askNotes } from './asks.ts'
import { registerCacheHour } from './cache-hour.ts'
import { createReminders, registerWarmup } from './coordinator.ts'
import { createStoredMetadata } from './message-metadata.ts'
import { registerLent } from './lent.ts'
import { registerRoom } from './room.ts'
import { pointedNotes } from './pointed.ts'
import { NOTES_KEY, readNotes, untoldNotes } from './prompt-notes.ts'
import { gitTrace } from './git-trace.ts'
import { prefixCommand } from './shell-prefix.ts'
import { registerWorkspace, WORKSPACE_TOOL } from './workspace.ts'
import { turnContext, localTimestamp } from '../system-prompt.ts'
import { PLUGIN_NAME, SESSION_MARK } from '../edition.ts'

const exec = promisify(execFile)

const decodeSkill = Schema.decodeUnknownSync(Skill.Info)

const TAKES = 'Only with background: true. How long it will run, such as 40s, 8m or 2h: the user sees a clock. Only for work with a length of its own (a test run, a build, a copy, a training), and when you can compare it with an earlier run, a count or a size. Leave it out for anything that waits for an event, a turn, a queue, a person or another agent. A wrong time is worse than none.'

const BRANCH_PREFIX = '[current git branch is '
// Prompt metadata key: when OpenCode admitted the prompt (epoch ms).
const SENT_KEY = 'sentAt'
const handed = (metadata: unknown) => Reflect.get(Object(Reflect.get(Object(metadata), 'sender')), 'kind') === 'agent' && Reflect.get(Object(Reflect.get(Object(metadata), 'discord')), 'added') === true

export default Plugin.define({
  id: PLUGIN_NAME,
  async setup(ctx) {
    if (PLUGIN_NAME === 'kimaki') autostartBot()
    await registerWorkspace(ctx)
    await registerLent(ctx)
    const room = await registerRoom(ctx)
    // Skills are per location, not per session, so OpenCode lists them in every
    // session, TUI included. Descriptions say they are for Kimaki sessions only;
    // the bot denies disabled ones per session (--disable-skills). A failed read
    // only loses the skills.
    const skills = await readBuiltinSkills()
    if (!(skills instanceof Error)) {
      await ctx.skill.transform((editor) => {
        for (const skill of skills) {
          editor.add(decodeSkill(skill))
        }
      })
    }
    async function marker(sessionID: string) {
      const session = await ctx.session.get({ sessionID }).catch(() => null)
      const value: unknown = session?.metadata?.[SESSION_MARK]
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const current = new Map(Object.entries(value))
      if (!session?.parentID) return current
      const parent = await ctx.session.get({ sessionID: session.parentID }).catch(() => null)
      const parentMarker = parent?.metadata?.[SESSION_MARK]
      if (parentMarker && typeof parentMarker === 'object' && !Array.isArray(parentMarker) && parentMarker['threadId'] === current.get('threadId')) return marker(session.parentID)
      return current
    }
    const reminders = createReminders(ctx)
    // Root sessions keep the user's question permission. Subagents also inherit the root's
    // session rules, but nobody answers them in Discord: they get no question tool.
    async function isKimakiSubagent(sessionID: string) {
      const session = await ctx.session.get({ sessionID }).catch(() => null)
      if (!session?.parentID) return false
      return Boolean(await marker(sessionID))
    }
    // The tool list hides it; this also denies calls that reach it another way (Code Mode).
    await ctx.permission.hook('evaluate', async (event) => {
      if (event.action !== 'question' || !(await isKimakiSubagent(event.sessionID))) return
      event.effect = 'deny'
      event.message = 'Subagents cannot ask the user. Report the open question to the session that started you.'
    })
    await ctx.session.hook('prompt', async (event) => {
      const info = await marker(event.sessionID)
      if (!info) return
      const [due, asks, pointed, branch] = await Promise.all([
        reminders.due(event.sessionID),
        askNotes({ sessionId: event.sessionID, dataDir: info.get('dataDir'), lockPort: info.get('lockPort'), text: event.prompt.text, metadata: event.metadata }),
        pointedNotes({ sessionId: event.sessionID, dataDir: info.get('dataDir'), lockPort: info.get('lockPort'), text: event.prompt.text, metadata: event.metadata }),
        exec('git', ['branch', '--show-current'], { cwd: ctx.location.directory, timeout: 5000 }).catch(() => null),
      ])
      const name = branch?.stdout.trim()
      event.metadata = {
        ...event.metadata,
        [SENT_KEY]: Date.now(),
        [NOTES_KEY]: [...(name ? [{ head: BRANCH_PREFIX, text: `${BRANCH_PREFIX}${name}]` }] : []), ...due, ...asks, ...pointed],
      }
    })
    // Runs for every request kind: turns (context), compaction and generate (OpenCode
    // `warming` keep-alive requests). All kinds must get the same system text, tools
    // and messages, or the provider prompt cache misses.
    const storedMetadata = createStoredMetadata((sessionID) => ctx.session.context({ sessionID }))
    const shapeRequest = async (event: SessionContext) => {
      if (await room.only(event)) return
      // The only prompt change for every session, TUI included. The ID never
      // changes in a session, so the cached prompt prefix stays stable.
      event.system.push({ type: 'text', text: `OpenCode session ID: ${event.sessionID}` })
      if (!(await marker(event.sessionID))) {
        delete event.tools[WORKSPACE_TOOL]
        return
      }
      // Same tools on every request of a session, so the cached prompt prefix stays stable.
      if (event.tools['question'] && (await isKimakiSubagent(event.sessionID))) delete event.tools['question']
      const prompts: Array<{ message: SessionContext['messages'][number]; metadata: Readonly<Record<string, unknown>> | undefined }> = []
      for (const message of event.messages) {
        if (message.role !== 'user') continue
        prompts.push({ message, metadata: message.metadata ?? (message.id ? await storedMetadata(event.sessionID, message.id) : undefined) })
      }
      const notes = untoldNotes(prompts.map(({ message, metadata }) => ({
        texts: message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
        notes: readNotes(metadata),
      })))
      for (const [index, { message, metadata }] of prompts.entries()) {
        // TODO: build a new Message once plugins can import OpenCode's Message class;
        // a copy from another module instance may fail its instanceof checks.
        Array.prototype.unshift.call(message.content, ...(notes[index] ?? []).map((text) => ({ type: 'text', text })))
        const sentAt = metadata?.[SENT_KEY]
        for (const text of [typeof sentAt === 'number' && !handed(metadata) ? `[sent at ${localTimestamp(sentAt)}]` : null, turnContext(metadata)]) {
          if (text) Array.prototype.push.call(message.content, { type: 'text', text })
        }
      }
      await reminders.fill(event)
      // Extra inputs only for the Discord tool line. OpenCode decodes the real
      // inputs with Schema.Struct, which ignores unknown keys.
      const extras = {
        shell: {
          description: { type: 'string', description: 'Short 5-10 word summary of what this command does, shown in Discord' },
          hasSideEffect: { type: 'boolean', description: 'True if Discord should show this command so the user is aware it runs. False hides it' },
          takes: { type: 'string', description: TAKES },
        },
        // Discord shows one line per execute call; the tool calls inside the script get none.
        execute: { description: { type: 'string', description: 'Short 5-10 word summary of what this script does, shown in Discord' } },
      }
      for (const [name, properties] of Object.entries(extras)) {
        const tool = event.tools[name]
        const input = tool?.input
        if (!tool || !input || typeof input !== 'object' || Array.isArray(input)) continue
        tool.input = { ...input, properties: {
          ...(input.properties && typeof input.properties === 'object' ? input.properties : {}),
          ...properties,
        } }
      }
    }
    await ctx.session.hook('context', shapeRequest)
    await ctx.session.hook('compaction', shapeRequest)
    await ctx.session.hook('generate', shapeRequest)
    // On Windows the shell is often PowerShell or cmd.exe, which cannot run the POSIX
    // prefix, and Git Bash splits a `C:\...` PATH entry on `:`. There shell create.before
    // swaps the prefix for env vars, which every shell inherits (MSYS converts the
    // Windows PATH itself). That hook has no session or tool call, so the prefixed
    // command, unique per tool call, is the key.
    const windowsShells = new Map<string, { command: string; bin: string; env: Record<string, string> }>()
    await ctx.tool.hook('execute.before', async (event) => {
      if (event.tool !== 'shell' || !event.input || typeof event.input !== 'object' || Array.isArray(event.input)) return
      const info = await marker(event.sessionID)
      const dataDir = info?.get('dataDir')
      const lockPort = info?.get('lockPort')
      if (typeof dataDir !== 'string' || typeof lockPort !== 'number') return
      if (!('command' in event.input) || typeof event.input.command !== 'string') return
      const bin = path.join(dataDir, 'bin')
      const env = { KIMAKI_DATA_DIR: dataDir, KIMAKI_LOCK_PORT: String(lockPort), KIMAKI_TOOL_CALL: `${event.messageID}:${event.id}`, ...gitTrace(dataDir) }
      const command = event.input.command
      const prefixed = prefixCommand(command, { bin, env })
      event.input.command = prefixed
      if (process.platform === 'win32') windowsShells.set(prefixed, { command, bin, env })
    })
    if (process.platform === 'win32') {
      await ctx.shell.hook('create.before', (event) => {
        const pending = windowsShells.get(event.command)
        if (!pending) return
        windowsShells.delete(event.command)
        event.command = pending.command
        // Spread from process.env, so the key keeps its Windows case (usually `Path`).
        const keys = Object.keys(event.env).filter((key) => key.toUpperCase() === 'PATH')
        for (const key of keys.length > 0 ? keys : ['Path']) {
          event.env[key] = [pending.bin, event.env[key]].filter(Boolean).join(path.delimiter)
        }
        Object.assign(event.env, pending.env)
      })
    }
    const stopWarmup = await registerWarmup(ctx, await registerCacheHour(ctx))
    // File edits feed `kimaki session editors` (v1-compatible JSONL index).
    await ctx.tool.hook('execute.after', async (event) => {
      if (event.status !== 'completed' || !fileEditTool(event.tool)) return
      const dataDir = (await marker(event.sessionID))?.get('dataDir')
      if (typeof dataDir !== 'string') return
      // Plugins stay silent: a failed append only loses one index entry.
      const recorded = await recordToolEdits({ dataDir, directory: ctx.location.directory, sessionId: event.sessionID, tool: event.tool, input: event.input })
      if (recorded instanceof Error) return
    })
    return stopWarmup
  },
})
