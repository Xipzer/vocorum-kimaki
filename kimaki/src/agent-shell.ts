const bash = {
  name: 'bash',
  nowhere: '> /dev/null',
  noErrors: '2>/dev/null',
  aPager: '| tail',
  search: 'grep -r',
  temp: (file: string) => `/tmp/${file}`,
  word: (path: string) => path,
  told: (command: string, text: string) => `${command} <<'EOF'\n${text}\nEOF`,
  saved: (file: string, text: string) => `cat > ${file} <<'EOF'\n${text}\nEOF`,
  readInto: (file: string, command: string, out: string) => `cat ${file} | ${command} -o /tmp/${out}`,
  unquoted: "Words with an apostrophe or longer than a line go in with `--prompt-file <<'EOF'` instead, as they are.",
  firstWords: (command: string) => `$(${command} | awk '{print $1}')`,
  newest: (folder: string) => `$(find ${folder} -name '*.md' -mtime -3)   # last 3 days`,
  repositories: (folders: readonly string[]) => `find ${folders.join(' ')} -maxdepth 3 -name .git -prune 2>/dev/null`,
}
export type AgentShell = typeof bash

const LETTERS = '$OutputEncoding=[Text.UTF8Encoding]::new()'
const word = (path: string) => (/\s/.test(path) ? `'${path.replaceAll("'", "''")}'` : path)
const powershell: AgentShell = {
  name: 'ps1',
  nowhere: '> $null',
  noErrors: '2>$null',
  aPager: '| select',
  search: 'sls',
  temp: (file) => `$env:TMP\\${file}`,
  word,
  told: (command, text) => `${LETTERS}\n@'\n${text}\n'@ | ${command}`,
  saved: (file, text) => `@'\n${text}\n'@ | Out-File ${file} utf8`,
  readInto: (file, command, out) => `cmd /c '${command} -o "%TMP%\\${out}" < ${file.replaceAll('/', '\\')}'`,
  unquoted: "Words with quotes or line breaks go in with `--prompt-file`, as below. Join commands with `;` or `if($?){...}`.",
  firstWords: (command) => `(${command} | %{$_.Split()[0]})`,
  newest: (folder) => `${word(folder)} --sortr modified`,
  repositories: (folders) => `(dir -LiteralPath ${folders.join(', ')} -Force -Recurse -Depth 2 -Filter .git 2>$null).FullName`,
}

export const agentShell = (platform: NodeJS.Platform = process.platform): AgentShell => (platform === 'win32' ? powershell : bash)
