export const ANALYTICS = false
export const REPORT_BUGS = 'This Kimaki is changed for Vocorum: report its faults at https://github.com/Xipzer/vocorum/issues, never to Kimaki\'s own author or on remorses/kimaki, and only when the user asks for it.'
export const PLUGIN_NAME: string = 'vocorum-kimaki'
export const SESSION_MARK: string = 'vocorum-kimaki'
export const SKILL_PREFIX: string = 'vocorum-'
export const TRANSCRIBES: string | null = null
export const OPENCODE_MISSING: string | null = 'OpenCode 2 is not on this computer, and this Kimaki downloads nothing by itself. Install it with `npm i -g @opencode/cli`, or run `vocorum kimaki connect` again, then start this agent again.'
export const SHOWING_CHANGES: string | null = `## showing diffs

The user cannot see tool output. After editing files, say in plain words what you changed and where; a short excerpt in a code block is fine.
Never upload code, diffs or files to a web service by yourself. Only when the user asks for a page or a link to a diff: say once that critique.work is a public server, then run \`bunx critique --web "What the change does" --filter "src/config.ts"\` with every file you edited as \`--filter\`, and give the printed URL.`
