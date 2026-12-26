const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const QUOTED = `'(?:[^']|'\\\\'')*'`
const PREFIX = new RegExp(`^export PATH=${QUOTED}:"\\$PATH"(?: (?:KIMAKI|GIT_TRACE2)_[A-Z_]+=${QUOTED})+; `)

export function prefixCommand(command: string, { bin, env }: { bin: string; env: Record<string, string> }): string {
  return `export PATH=${quote(bin)}:"$PATH" ${Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(' ')}; ${command}`
}

export const agentsCommand = (command: string) => command.replace(PREFIX, '')
