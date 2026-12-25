import { type Goke } from 'goke'

import { action, DATA_DIR_HELP, dataDirOrDefault, fail, SESSION_HELP, targetOrEnv } from './shared.ts'

const numberOf = (flag: string, value: unknown): number | undefined => {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) fail(new Error(`${flag} must be a number`))
  return parsed
}

export function registerJobCommands(cli: Goke) {
  cli.command('job run', 'Run a command with a live job card: it moves on each change, closes when the command ends, and Cancel stops the command')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', 'Session ID (default: OPENCODE_SESSION_ID)')
    .option('--id <name>', 'Job name: 1 to 32 of a-z, 0-9 and -')
    .option('--label <text>', 'What the job is')
    .option('--match <regex>', 'Reads progress from each line printed: group 1 is the value, group 2 the total. Without a number, matching lines are counted')
    .option('--max <n>', 'Total, when the lines do not say it')
    .option('--unit <text>', 'Unit of value and max, e.g. GB')
    .option('--wake', 'Prompt the session once when the command has ended')
    .example("kimaki job run --id train --label 'Training run' --match 'step (\\d+)/(\\d+)' --unit steps -- python train.py")
    .action(async (options) => {
      const command = options['--'] ?? []
      if (!options.id || !options.label?.trim() || command.length === 0) fail(new Error("Usage: kimaki job run --id <name> --label '<what>' [--match '<regex>'] -- <command> [args...]"))
      const { sessionId } = targetOrEnv(options.session) as { sessionId?: string }
      if (!sessionId) fail(new Error('Pass --session <session id>'))
      let match: RegExp | undefined
      try { match = options.match === undefined ? undefined : new RegExp(options.match) } catch (error) { fail(error as Error) }
      const { runJobCommand } = await import('../job-command.ts')
      process.exitCode = await runJobCommand({
        command, match, sessionId, dataDir: dataDirOrDefault(options.dataDir), id: String(options.id), label: options.label.trim().slice(0, 80),
        max: numberOf('--max', options.max), unit: options.unit?.slice(0, 12), wake: options.wake === true,
      })
    })

  cli.command('job set', 'Show or update a live job card in the thread (same --id: the same card, edited in place)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name: 1 to 32 of a-z, 0-9 and -')
    .option('--label <text>', 'What the job is (needed on the first call)')
    .option('--value <n>', 'Progress so far')
    .option('--max <n>', 'Total')
    .option('--unit <text>', 'Unit of value and max, e.g. GB')
    .option('--detail <text>', 'A short extra, e.g. "8 files" or the last log line')
    .option('--stale-after <seconds>', 'Close as stale after this long without an update (default 120)')
    .option('--waiting', 'It waits for a lock or a slot, not working yet (the next set without it: running)')
    .example("kimaki job set --id dl --label 'Model download' --value 33.2 --max 304.5 --unit GB")
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.set', dataDir: options.dataDir, input: {
        ...targetOrEnv(options.session), id: String(options.id), label: options.label, unit: options.unit, detail: options.detail,
        value: numberOf('--value', options.value), max: numberOf('--max', options.max), staleAfterS: numberOf('--stale-after', options.staleAfter),
        ...(options.waiting === true && { waiting: true }),
      } })
    })

  cli.command('job done', 'Close a live job card')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name')
    .option('--failed <why>', 'The job failed: shown on the card')
    .option('--wake', 'Prompt the session once now that the job has ended')
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.done', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), id: String(options.id), ...(options.failed !== undefined && { failed: String(options.failed) }), ...(options.wake && { wake: true }) } })
    })

  cli.command('job remove', 'Remove a job card started by mistake')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--id <name>', 'Job name')
    .action(async (options) => {
      if (!options.id) fail(new Error('Pass --id <name>'))
      await action({ route: 'job.remove', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), id: String(options.id) } })
    })

  cli.command('job list', 'Live job cards of this session (or of every session with --all)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--all', 'Every session of this bot')
    .action(async (options) => {
      await action({ route: 'job.list', dataDir: options.dataDir, input: options.all ? {} : targetOrEnv(options.session) })
    })
}
