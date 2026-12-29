import { type Goke } from 'goke'

export function registerTerminalCommands(cli: Goke, { missing }: { missing?: (afresh: boolean) => string | null } = {}) {
  cli.command('terminal <state>', 'This machine\'s switch for the Vocorum Dashboard terminal: on, off, status, never-from-app or from-app (the hub has its own switch too)')
    .example('kimaki terminal status')
    .action(async (state: string) => {
      const { setTerminalEnabled, setTerminalFromApp, switchFile, terminalEnabled, terminalFromApp, terminalMissingNow } = await import('../terminal.ts')
      const why = (missing ?? terminalMissingNow)(state === 'on')
      if (state === 'on' && why) {
        console.error(why)
        process.exit(1)
      }
      if (state === 'on' || state === 'off') setTerminalEnabled(state === 'on')
      else if (state === 'never-from-app' || state === 'from-app') setTerminalFromApp(state === 'from-app')
      else if (state !== 'status') {
        console.error('Use on, off, status, never-from-app or from-app.')
        process.exit(1)
      }
      console.log(`Terminal on this machine: ${terminalEnabled() ? 'on' : 'off'}${terminalFromApp() ? '' : ', never turned from the app'} (${switchFile()})`)
      if (why) console.log(why)
    })
}
