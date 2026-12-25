export const MAX_GUILD_COMMANDS = 100

const DYNAMIC_SUFFIX = /-(agent|cmd|skill|mcp-prompt)$/

const LEGACY_KIMAKI_COMMANDS: ReadonlySet<string> = new Set([
  'abort', 'accept', 'accept-always', 'add-dir', 'add-directory', 'add-new-project', 'add-project', 'agent', 'btw',
  'clear-queue', 'compact', 'context-usage', 'create-new-project', 'diff', 'disable-worktrees', 'enable-worktrees', 'fork',
  'fork-subagent', 'last-sessions', 'login', 'mcp', 'memory-snapshot', 'merge-worktree', 'model', 'model-variant',
  'new-session', 'new-worktree', 'queue', 'queue-command', 'redo', 'reject', 'remove-project', 'restart-opencode-server',
  'resume', 'resume-session', 'run-shell-command', 'screenshare', 'screenshare-stop', 'session', 'session-id', 'share',
  'sqlitedb', 'stop', 'stop-opencode-server', 'tasks', 'toggle-mention-mode', 'toggle-worktrees', 'transcription-key',
  'transcription-url', 'undo', 'unset-model-override', 'upgrade-and-restart', 'verbosity', 'vscode', 'worktrees',
])

export function preservePatterns(raw: string | undefined): RegExp[] {
  return (raw ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((part) => new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`))
}

export function isKimakiCommand({ name, current, preserve = [] }: { name: string; current: ReadonlySet<string>; preserve?: readonly RegExp[] }): boolean {
  if (current.has(name)) return true
  if (preserve.some((pattern) => pattern.test(name))) return false
  return LEGACY_KIMAKI_COMMANDS.has(name) || DYNAMIC_SUFFIX.test(name)
}

export function keepForeignCommands<T extends { name: string }>({
  built,
  fixedCount,
  live,
  preserve = [],
  limit = MAX_GUILD_COMMANDS,
}: {
  built: readonly T[]
  fixedCount: number
  live: readonly { name: string }[]
  preserve?: readonly RegExp[]
  limit?: number
}): { wanted: T[]; kept: string[]; skipped: string[]; droppedForeign: string[] } {
  const current = new Set(built.map((command) => command.name))
  const foreign = live.filter((command) => !isKimakiCommand({ name: command.name, current, preserve })).map((command) => command.name)
  const fixed = built.slice(0, fixedCount)
  const room = Math.max(0, limit - fixed.length)
  const kept = foreign.slice(0, room)
  const dynamic = built.slice(fixedCount, fixedCount + Math.max(0, room - kept.length))
  return {
    wanted: [...fixed, ...dynamic],
    kept,
    skipped: built.slice(fixedCount + dynamic.length).map((command) => command.name),
    droppedForeign: foreign.slice(room),
  }
}
