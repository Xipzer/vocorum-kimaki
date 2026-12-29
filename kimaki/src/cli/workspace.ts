import type { Goke } from 'goke'
import { callBot } from '../lock-server.ts'
import type { openDraft as OpenDraft } from '../workspace-mail.ts'
import { DATA_DIR_HELP, SESSION_HELP, dataDirOrDefault, fail, targetOrEnv } from './shared.ts'

export function registerWorkspaceCommand(cli: Goke) {
  cli.command('workspace <op> [id] [file]', 'Publish a page or document beside a session thread (put), a live web app of this machine (site), ask the reader to look (show), remove it (close), say that a Briefing no longer waits for an answer (form), keep an email draft for the person to check (put --kind email; email-open, email-state, email-bounced), or list what this machine published (list)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--title <title>', 'Title shown for the item (kept from the last version when left out)')
    .option('--kind <kind>', 'html (one self-contained page), doc, briefing (a Briefing .json) or email (a draft .json that goes out only when the person presses Send); taken from the file when left out')
    .option('--show', 'With put: also ask the reader to look. It never opens anything by itself')
    .option('--port <port>', 'site: the port the web app listens on, on this machine')
    .option('--path <path>', 'site: the path to open first (default /)')
    .option('--bind', 'With put: publish the file again after each save (ten quiet seconds). --unbind stops it')
    .option('--state <state>', 'form: closed (nothing is asked any more) or open')
    .option('--why <why>', 'form closed: "not needed" or replaced')
    .option('--to <addresses>', 'email-open: the To and CC addresses of the mail about to go, with commas')
    .option('--conversation <id>', 'email-open: the conversation it answers in')
    .option('--note <text>', 'email-bounced: what came back')
    .option('--unbind', 'With put: stop publishing on save')
    .action(async (operation, id, file, options) => {
      if (operation === 'list') {
        const listed = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'workspace.list', input: {} })
        if (listed instanceof Error) fail(listed)
        process.stdout.write(`${JSON.stringify(listed.data)}\n`)
        return
      }
      if (operation === 'email-open') {
        const to = String(options.to ?? '').split(',').map((address) => address.trim()).filter(Boolean)
        if (!to.length && !options.conversation) fail(new Error('workspace email-open needs --to <addresses>.'))
        const { openDraft } = await import('../workspace-mail.ts')
        let open: ReturnType<typeof OpenDraft>
        try { open = openDraft(dataDirOrDefault(options.dataDir), { to, ...(options.conversation && { conversation: String(options.conversation) }) }) } catch (error) { fail(new Error(`The email drafts cannot be read: ${(error as Error).message}`)) }
        process.stdout.write(`${JSON.stringify(open)}\n`)
        return
      }
      if (operation !== 'put' && operation !== 'show' && operation !== 'close' && operation !== 'site' && operation !== 'form' && operation !== 'email-bounced' && operation !== 'email-state') fail(new Error('Use workspace put|site|show|close|form|email-open|email-state|email-bounced|list.'))
      if (!id) fail(new Error(`workspace ${operation} needs the item id.`))
      const port = options.port === undefined ? undefined : Number(options.port)
      if (operation === 'site' && !(Number.isInteger(port) && port! > 0 && port! < 65536)) fail(new Error('workspace site needs --port <1-65535>.'))
      if (operation !== 'site' && (options.port !== undefined || options.path !== undefined)) fail(new Error('--port and --path go with workspace site.'))
      if (operation === 'form' ? !['open', 'closed'].includes(options.state!) || ![undefined, 'not needed', 'replaced'].includes(options.why) : options.state !== undefined || options.why !== undefined) fail(new Error('workspace form needs --state closed or open, and may say --why "not needed" or replaced.'))
      if ((operation === 'email-bounced') !== (options.note !== undefined)) fail(new Error('workspace email-bounced needs --note <what came back>; --note goes with nothing else.'))
      if (operation === 'put' && !file) fail(new Error('workspace put needs the file.'))
      if (options.kind !== undefined && options.kind !== 'html' && options.kind !== 'doc' && options.kind !== 'briefing' && options.kind !== 'email') fail(new Error('--kind is html, doc, briefing or email.'))
      const target = targetOrEnv(options.session)
      if (!target.threadId && !target.sessionId) fail(new Error('Pass --session <root session or thread> outside an agent shell.'))
      const input = {
        ...target,
        callerSessionId: operation === 'email-bounced' ? undefined : process.env['OPENCODE_SESSION_ID'] || undefined,
        op: operation as 'put' | 'show' | 'close' | 'site' | 'form' | 'email-bounced' | 'email-state',
        ...(operation === 'email-bounced' && { note: String(options.note) }),
        id: String(id),
        ...(operation === 'site' && { port: port!, ...(options.path && { path: String(options.path) }) }),
        ...(operation === 'form' && { state: options.state as 'open' | 'closed', ...(options.why && { why: options.why as 'replaced' | 'not needed' }) }),
        ...(operation !== 'close' && operation !== 'form' && operation !== 'email-bounced' && operation !== 'email-state' && { ...(file && operation !== 'site' && { file: String(file) }), ...(options.title && { title: String(options.title) }), ...(options.kind && { kind: options.kind as 'html' | 'doc' | 'briefing' | 'email' }), ...(options.show && { show: true }), ...(operation === 'put' && (options.bind || options.unbind) && { bind: !options.unbind }) }),
      }
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'workspace', input })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${JSON.stringify(result.data)}\n`)
    })
}
