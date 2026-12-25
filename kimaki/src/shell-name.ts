const NAME_CHARS = 72
const WORD_CHARS = 40
const THROUGH = new Set(['env', 'nice', 'ionice', 'nohup', 'timeout', 'sudo', 'exec', 'command', 'setsid', 'stdbuf', 'time', 'xargs', 'npx', 'then', 'do', 'else', '!', '{', '('])
const RUNS_SCRIPT = new Set(['bash', 'sh', 'zsh', 'node', 'python', 'python3', 'bun', 'deno', 'tsx', 'ruby', 'perl', '.', 'source'])
const SILENT = new Set(['cd', 'export', 'set', 'unset', 'local', 'read', 'trap', 'wait', 'for', 'while', 'until', 'if', 'elif', 'case', 'select', 'done', 'fi', 'esac', '}', ')', 'true', 'false', ':', '[', '[[', 'test', 'umask', 'exit', 'break', 'continue'])
const SMALL = new Set(['sleep', 'echo', 'printf', 'cat', 'ls', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'touch', 'chmod', 'date', 'sed', 'awk', 'grep', 'rg', 'head', 'tail', 'cut', 'sort', 'uniq', 'wc', 'tr', 'tee', 'kill', 'pkill', 'pgrep', 'find', 'stat', 'uptime', 'which', ...RUNS_SCRIPT])
const BARE = /^(?:run|job|main|index|start|go|do|tests?|build|round|suite|all|script|tool|[a-z]{0,2})[-_]?\d*$/i
const PLAIN_FOLDER = /^(?:\.{0,2}|~|tmp|bin|src|lib|dist|scripts?|tools?|opencode|home|\w{0,2})$/i
const TELLING = /[a-z]{4,}/i
const SCRIPT = /\.(?:sh|bash|py|js|cjs|mjs|ts|mts|rb|pl)$/

function commandsOf(script: string): string[][] {
  const commands: string[][] = [[]]
  const heredocs: Array<{ end: string; tabs: boolean }> = []
  let word: string | null = null, piped = false, i = 0
  const add = (text: string) => { word = (word ?? '') + text }
  const endWord = () => {
    if (word !== null && !piped) commands.at(-1)!.push(word)
    word = null
  }
  const endCommand = () => { endWord(); piped = false; commands.push([]) }
  const closing = (open: string, close: string) => {
    let depth = 0
    for (; i < script.length; i++) {
      if (script[i] === '\\') i++
      else if (script[i] === open) depth++
      else if (script[i] === close && --depth === 0) break
    }
  }
  for (; i < script.length; i++) {
    const c = script[i]!, next = script[i + 1]
    if (c === '\\') { if (next !== '\n') add(next ?? ''); i++ }
    else if (c === "'" || c === '"') {
      const from = ++i
      while (i < script.length && script[i] !== c) i += c === '"' && script[i] === '\\' ? 2 : 1
      add(script.slice(from, i))
    } else if (c === '$' && next === '(') { const from = i++; closing('(', ')'); add(script.slice(from, i + 1)) }
    else if (c === '`') { const from = i; i = script.indexOf('`', i + 1); if (i < 0) i = script.length; add(script.slice(from, i + 1)) }
    else if (c === '#' && word === null) { while (i + 1 < script.length && script[i + 1] !== '\n') i++ }
    else if ((c === '<' || c === '>') || (c === '&' && next === '>')) {
      if (word !== null && /^\d+$/.test(word)) word = null
      endWord()
      const found = /^(?:<<(-?)\s*(["']?)([\w.-]+)\2|<<<\s*|&?>[>|&]?\s*|<[>&]?\s*)/.exec(script.slice(i))
      i += (found?.[0].length ?? 1) - 1
      if (found?.[3]) heredocs.push({ end: found[3], tabs: found[1] === '-' })
      else if (!/^\s*\(/.test(script.slice(i + 1))) { const target = /^\s*(?:"[^"]*"|'[^']*'|[^\s;&|<>()])*/.exec(script.slice(i + 1)); i += target?.[0].length ?? 0 }
    } else if (c === '\n') {
      endCommand()
      while (heredocs.length) {
        const { end, tabs } = heredocs.shift()!
        for (;;) {
          const stop = script.indexOf('\n', i + 1), line = script.slice(i + 1, stop < 0 ? undefined : stop)
          i = stop < 0 ? script.length : stop
          if (stop < 0 || (tabs ? line.replace(/^\t+/, '') : line) === end) break
        }
      }
    } else if (c === ';' || c === '&' || c === '(' || c === ')') { endCommand(); if (next === c) i++ }
    else if (c === '|') { if (next === '|') { endCommand(); i++ } else { endWord(); piped = true } }
    else if (/\s/.test(c)) endWord()
    else add(c)
  }
  endWord()
  return commands.filter((one) => one.length > 0)
}

const short = (word: string) => (/^\w+:\/\//.test(word) ? word : word.replace(/\/+$/, '').split('/').at(-1) || word)

function said(words: string[], folder: string | undefined): { text: string; small: boolean } | null {
  let rest = words
  for (;;) {
    while (rest[0] !== undefined && /^\w+\+?=/.test(rest[0])) rest = rest.slice(1)
    if (rest[0] === undefined || !THROUGH.has(rest[0])) break
    rest = rest.slice(1)
    while (rest[0] !== undefined && (rest[0].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(rest[0]))) rest = rest.slice(1)
  }
  if (rest[0] === undefined || SILENT.has(rest[0])) return null
  const script = rest.findLastIndex((word, i) => SCRIPT.test(word) && i > 0 && (RUNS_SCRIPT.has(short(rest[i - 1]!)) || (i === 1 && word.startsWith('/') && !SMALL.has(short(rest[0]!)))))
  if (script > 0) rest = rest.slice(script)
  let first = short(rest[0]!)
  const more = rest.slice(1).filter((word) => word && !word.startsWith('-') && !word.includes('$') && (SMALL.has(first) || /\p{L}/u.test(word)) && !/[\n`{]/.test(word) && word.length <= WORD_CHARS).map(short)
  if (SCRIPT.test(first) && BARE.test(first.replace(SCRIPT, '')) && !more.some((word) => TELLING.test(word))) {
    const place = [...rest[0]!.split('/').slice(0, -1).reverse(), ...(folder?.split('/').reverse() ?? [])].find((name) => !PLAIN_FOLDER.test(name))
    if (place) first = `${place}/${first}`
  }
  return { text: [first, ...(RUNS_SCRIPT.has(first) ? [] : more)].join(' '), small: SMALL.has(first) }
}

export function nameOfCommand(command: string): string {
  const comment = /^\s*#(?!!)\s*(\S.*)/.exec(command)?.[1]
  if (comment) return comment
  const label = /\bkimaki job run\b[^\n]*?\s--label(?:=|\s+)(?:'([^']+)'|"([^"]+)")/.exec(command)
  if (label) return (label[1] ?? label[2])!
  let folder: string | undefined
  const all = commandsOf(command).map((words) => {
    if (words[0] === 'cd') folder = words[1]
    return said(words, folder)
  }).filter((one) => one !== null)
  const told = [...new Set((all.some((one) => !one.small) ? all.filter((one) => !one.small) : all).map((one) => one.text))]
  let name = ''
  for (const text of told) {
    if (name && name.length + text.length + 2 > NAME_CHARS) break
    name = name ? `${name}, ${text}` : text
  }
  return name || command
}
