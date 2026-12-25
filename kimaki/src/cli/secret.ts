import { spawn } from 'node:child_process'
import { type Goke } from 'goke'

import { callBot } from '../lock-server.ts'
import { HUB_SECRET_NAME } from '../secret-name.ts'
import { createStreamMasker, secretMap } from '../secret-mask.ts'
import { DATA_DIR_HELP, dataDirOrDefault, fail, parseTarget } from './shared.ts'

function where(thread: string | undefined): { threadId: string } | { sessionId: string } {
  if (thread) {
    const target = parseTarget(thread)
    if (target instanceof Error || !target.threadId) fail(new Error('Pass --thread <thread ID or URL>'))
    return { threadId: target.threadId! }
  }
  const sessionId = process.env['OPENCODE_SESSION_ID']
  if (!sessionId) fail(new Error('Run it from an agent shell, or pass --thread'))
  return { sessionId: sessionId! }
}

export function registerSecretCommands(cli: Goke) {
  cli.command('secret run [...names]', 'Run a command with vault secrets as its environment variables; their values are masked in its output')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--thread <id>', 'Thread whose secrets to use (default: this agent shell\'s)')
    .example('kimaki secret run GITHUB_TOKEN -- gh repo list')
    .action(async (names: string[], options) => {
      const command = options['--'] ?? []
      if (names.length === 0 || command.length === 0) fail(new Error('Usage: kimaki secret run NAME [NAME...] -- <command> [args...]'))
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'secret.use', input: { names, ...where(options.thread) } })
      if (result instanceof Error) fail(result)
      const values = result.data.values
      const masks = secretMap(values)
      const child = spawn(command[0]!, command.slice(1), { env: { ...process.env, ...values }, stdio: ['inherit', 'pipe', 'pipe'] })
      for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
        const masker = createStreamMasker(masks)
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string) => out.write(masker.push(chunk)))
        stream.on('end', () => out.write(masker.end()))
      }
      const code = await new Promise<number>((resolve) => {
        child.on('error', (error) => {
          process.stderr.write(`Cannot run ${command[0]}: ${error.message}\n`)
          resolve(127)
        })
        child.on('close', (exit, signal) => resolve(exit ?? (signal ? 128 : 1)))
      })
      process.exitCode = code
    })

  cli.command('secret ask [...names]', 'Open a card in this thread on which the person puts in keys for the vault')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--thread <id>', 'Thread to ask in (default: this agent shell\'s)')
    .option('--for <words>', 'What they are for, in a few words')
    .option('--new', 'Ask also for those this thread has: their value no longer works')
    .example("kimaki secret ask RENDER_API_KEY RENDER_SERVICE_ID --for 'to deploy the shop'")
    .action(async (given: string[], options) => {
      const names = [...new Set(given.map((name) => name.toUpperCase()))]
      if (names.length === 0 || options['--']?.length) fail(new Error("Usage: kimaki secret ask NAME [NAME...] --for '<few words>'"))
      if (!names.every((name) => HUB_SECRET_NAME.test(name))) fail(new Error('Pass only names, never a value: capital letters, digits and _, starting with a letter (like GITHUB_TOKEN)'))
      const why = options.for?.trim()
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'secret.ask', input: { names, ...(why && { why }), ...(options.new && { renew: true }), ...where(options.thread) } })
      if (result instanceof Error) fail(result)
      const { id, names: asked, had } = result.data
      if (!id) return void process.stdout.write(`You may use all of them already: ${had.join(', ')}. Use them with \`kimaki secret run\`. If a value no longer works, ask with --new.\n`)
      process.stdout.write(`Asked for: ${asked.join(', ')}.${had.length ? ` You may use already: ${had.join(', ')}.` : ''}\nEnd your turn: you are woken with the names, or that it was dismissed.\n`)
    })

  cli.command('secret list', 'Names of the vault secrets this thread may use')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--thread <id>', 'Thread (default: this agent shell\'s)')
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'secret.names', input: where(options.thread) })
      if (result instanceof Error) fail(result)
      const { names, ask } = result.data
      process.stdout.write(names.length ? `${names.join('\n')}\n` : ask ? "No secrets for this thread yet. Ask for one: kimaki secret ask NAME --for '<few words>'\n" : 'No secrets for this thread. Add them in Vocorum, Settings, Secrets.\n')
    })
}
