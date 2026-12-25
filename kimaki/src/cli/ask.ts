import { type Goke } from 'goke'

import { action, DATA_DIR_HELP, fail, SESSION_HELP, targetOrEnv } from './shared.ts'

const numberOf = (value: string) => (/^\d+$/.test(value) ? Number(value) : fail(new Error(`Not the number of an ask: ${value}`)))

export function registerAskCommands(cli: Goke) {
  cli.command('ask list', 'What the person asked in this session and is not done yet')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--every-session', 'Of every session of this bot')
    .option('--closed', 'Also those that are done')
    .action(async (options) => {
      await action({ route: 'ask.list', dataDir: options.dataDir, input: { ...(options.everySession ? { everySession: true } : targetOrEnv(options.session)), ...(options.closed && { closed: true }) } })
    })

  cli.command('ask split <number> <...asks>', 'A message that asks several things: one ask for each')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .example("kimaki ask split 7 'the borders of the cards' 'why search finds nothing'")
    .action(async (number, asks, options) => {
      await action({ route: 'ask.split', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), n: numberOf(number), asks } })
    })

  cli.command('ask set <number> <state>', 'Say what became of an ask: done, doing, waiting-you, waiting-agent, not-doing or open')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--note <text>', 'What proves it, why not, or what it waits for')
    .example("kimaki ask set 7 done --note 'the test for it is green'")
    .action(async (number, state, options) => {
      await action({ route: 'ask.set', dataDir: options.dataDir, input: { ...targetOrEnv(options.session), n: numberOf(number), state, ...(options.note && { note: String(options.note) }) } })
    })
}
