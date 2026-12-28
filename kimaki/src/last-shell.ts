import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TAKEN = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh'])
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

const script = (shell: string, own: boolean) => `${fs.existsSync('/bin/bash') ? '#!/bin/bash -p' : '#!/bin/sh'}
# Written by Kimaki at each start: what an agent runs comes after everything else (last-shell.ts).
export SHELL=${quote(shell)}
${own ? `{ echo 700 > /proc/$$/oom_score_adj; } 2>/dev/null
_kimaki_where() { _kimaki_in=; while read -r _kimaki_line; do case $_kimaki_line in 0::*) _kimaki_in=\${_kimaki_line##*/};; esac; done < /proc/self/cgroup; } 2>/dev/null
_kimaki_where
case $_kimaki_in in
  *.scope) _kimaki_with="PartOf as 1 $_kimaki_in" _kimaki_n=5;;
  *.service) _kimaki_with="BindsTo as 1 $_kimaki_in" _kimaki_n=5;;
  *) _kimaki_with= _kimaki_n=4;;
esac
_kimaki_scope=kimaki-run-$$-$(date +%s 2>/dev/null).scope
if busctl --user --timeout=3 --quiet call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\
  StartTransientUnit 'ssa(sv)a(sa(sv))' "$_kimaki_scope" fail $_kimaki_n PIDs au 1 $$ CollectMode s inactive-or-failed CPUWeight t 1 IOWeight t 1 $_kimaki_with 0 >/dev/null 2>&1
then for _kimaki_try in 1 2 3 4 5 6 7 8 9 10; do _kimaki_where; [ "$_kimaki_in" = "$_kimaki_scope" ] && break; sleep 0.02; done
fi
` : ''}exec nice -n 10 "$SHELL" "$@"
`

export function lastShell({ dataDir, own, shell = process.env['SHELL'], platform = process.platform }: { dataDir: string; own: boolean; shell?: string; platform?: NodeJS.Platform }): string | null {
  if (platform === 'win32') return null
  const real = shell && TAKEN.has(path.basename(shell)) && fs.existsSync(shell) ? shell : ['/bin/bash', '/usr/bin/bash', '/bin/sh'].find((file) => fs.existsSync(file))
  if (!real) return null
  const start = Buffer.alloc(2), fd = fs.openSync(real, 'r')
  try { fs.readSync(fd, start, 0, 2, 0) } finally { fs.closeSync(fd) }
  if (start.toString() === '#!') return null
  const file = path.join(dataDir, 'shell', path.basename(real)), body = script(real, own)
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${file}.new`, body, { mode: 0o755 })
    fs.renameSync(`${file}.new`, file)
  }
  execFileSync(file, ['-c', ':'], { timeout: 10_000, stdio: 'ignore' })
  return file
}

const last = (pid: number | 'self') => Number(fs.readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8'))

export function raiseOpencode(serviceFile = path.join(process.env['XDG_STATE_HOME'] || path.join(os.homedir(), '.local/state'), 'opencode', 'service.json')): boolean {
  if (process.platform !== 'linux') return false
  const { pid } = JSON.parse(fs.readFileSync(serviceFile, 'utf8')) as { pid: number }
  if (last(pid) < 700 || last('self') >= 700) return false
  fs.writeFileSync(`/proc/${pid}/oom_score_adj`, String(last('self')))
  const scope = /\/(kimaki-run-[\d-]+\.scope)$/m.exec(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'))?.[1]
  if (scope) execFileSync('systemctl', ['--user', 'set-property', '--runtime', scope, 'CPUWeight=100', 'IOWeight=100'], { timeout: 10_000, stdio: 'ignore' })
  return true
}
