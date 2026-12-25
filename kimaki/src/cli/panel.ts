import type { Goke } from 'goke'

import { fail } from './shared.ts'

export function registerPanelCommand(cli: Goke) {
  cli.command('panel [...args]', 'Gone: use `kimaki workspace put <id> <file>`')
    .allowUnknownOptions()
    .hidden()
    .action(() => fail(new Error('Boards are gone and nothing was published. Put a page or a document beside the thread: the kimaki_workspace tool, or `kimaki workspace put <id> <file>`.')))
}
