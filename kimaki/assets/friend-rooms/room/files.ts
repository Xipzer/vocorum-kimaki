// The files of a room: which of the owner's stay hidden, what was changed, what goes into his folder, and the way back.
//
//   shared folder ─ list ─▶ was.json, as it was when the room was made ─┬─ what the room has now   ─▶ changes
//                                                                       └─ what the folder has now ─▶ `yours`: he changed it too
//   take ─▶ what stood there goes to back/ first ─▶ the new one takes its place ─▶ putBack: all as it was
//
// Without a whole list nothing was changed: a room that was never finished gives nothing back.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { secretsOf } from '../secret-patterns.ts'

/** An error with what the app is told. */
export class RoomError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

/** `yours`: the owner changed it as well since. `care`: it starts something by itself, or tells an agent what to do.
 *  `hidden`: his holds a key, so the room had it empty. What was written there has nothing of his in it, and never replaces it. */
export type Change = { file: string; how: 'new' | 'changed' | 'gone'; size: number; program: boolean; care: boolean; hidden: boolean; yours: boolean
  /** Lines, of texts that are not too large. */
  added?: number; removed?: number }
export type Left = { file: string; why: string }
/** Of a file as it was: size, date, rights, kind; and 1 when the room has it empty or without a key. */
type Was = [size: number, date: number, mode: number, kind: 'f' | 'd' | 'l' | 'o', hidden?: 1]

const GB = 1e9, FILES = 400_000
export const MOST = { copy: 2 * GB, free: 10 * GB, one: 0.5 * GB, take: 2 * GB, read: 200_000, compared: 200 }

// By their name. Capitals don't matter. Code with such a word in its name (credentials.ts) is none.
const DATA = '(json|ya?ml|toml|ini|env|txt|csv|xml|cfg|conf|properties|enc)'
const SECRETS = new RegExp(`^(${[
  '\\.env(\\..*)?', '.*\\.env', '\\.dev\\.vars', '.*\\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate)', '.*\\.tfstate\\.backup', 'id_(rsa|dsa|ecdsa|ed25519)(_.*|-.*|\\..*)?', '\\.npmrc', '\\.netrc', '_netrc', '\\.pypirc', '\\.htpasswd', '\\.git-credentials', '\\.pgpass',
  `\\.?credentials(\\.${DATA})?`, 'service-?_?account.*\\.json', `secrets?(\\.${DATA})?`, 'kubeconfig(\\..*)?', 'id\\.json', '.*keypair.*\\.json', '.*wallet.*\\.json', '.*mnemonic.*', '\\.vault_pass.*',
].join('|')})$`, 'i')
const EXAMPLE = /^\.env\.(example|sample|template|dist|defaults)$|\.pub$/i
export const secretName = (file: string) => { const name = path.basename(file); return SECRETS.test(name) && !EXAMPLE.test(name) }
const GIT_CONFIG = /(^|\/)\.git\/(.*\/)?config(\.worktree)?$/
/** Git keeps a login in the address of a remote, and in a header. */
export const gitWithoutLogin = (text: string) => text.replace(/(\w:\/\/)[^\s/@"]+@/g, '$1').replace(/^([ \t]*(?:extraheader|password|token|helper)[ \t]*=).*$/gim, '$1')
/** Packages are public, and there are too many of them to look into. */
const PACKAGES = /(^|\/)(node_modules|\.venv|venv|site-packages)\//

// Files that start something by themselves, or tell a program or an agent what to do, once they lie in the owner's folder. A list can't
// be whole: what is taken is to be looked at like any change by somebody else.
const CARE = [
  /(^|\/)\.git(\/|$)/, /(^|\/)\.(git[a-z]+|husky|github|gitlab-ci\.yml|vscode|idea|claude|opencode|cursor[a-z]*|codex|gemini|devcontainer|direnv|envrc|npmrc|yarnrc.*|pnpmfile.*|cargo|mise.*|tool-versions|pre-commit.*|bash.*|zsh.*|profile)(\/|$)/i,
  /(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL)(\.[a-z]+)?\.md$/i, /(^|\/)(package\.json|makefile|justfile|dockerfile.*|docker-compose.*|build\.rs|cargo\.toml|setup\.(py|cfg)|pyproject\.toml|conftest\.py|sitecustomize\.py|rakefile|gemfile|build\.gradle.*|pom\.xml|cmakelists\.txt|opencode\.jsonc?|\.?mcp\.json)$/i,
  /\.(sh|bash|zsh|fish|bat|cmd|ps1|command|desktop|service|plist|pth)$/i, /\.config\.[cm]?[jt]s$/i, /(^|\/)(node_modules|\.venv|venv)(\/|$)/,
  // A sign that no eye sees, or that turns the reading around.
  /[\p{C}\p{Zl}\p{Zp}]/u,
]

const kindOf = (s: fs.Stats): Was[3] => (s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'o')
const wasOf = (s: fs.Stats, hidden = false): Was => (hidden ? [s.size, s.mtimeMs, s.mode & 0o7777, kindOf(s), 1] : [s.size, s.mtimeMs, s.mode & 0o7777, kindOf(s)])
const same = (w: Was, s: fs.Stats) => w[0] === s.size && Math.abs(w[1] - s.mtimeMs) < 1 && (w[2] & 0o100) === (s.mode & 0o100) && w[3] === kindOf(s)

/** Everything under a folder, by lstat: no link is followed. */
export function* walk(root: string, at = ''): Generator<[string, fs.Stats]> {
  let names: string[] = []
  // One he may not read himself, or that is gone meanwhile.
  try { names = fs.readdirSync(path.join(root, at)) } catch (error) { if (!at) throw error }
  for (const name of names) {
    const file = at ? `${at}/${name}` : name, s = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })
    if (!s) continue
    yield [file, s]
    if (s.isDirectory()) yield* walk(root, file)
  }
}

/** Whether every folder on the way is a real one, or not there yet. */
function straight(root: string, file: string) {
  const parts = file.split('/')
  if (path.isAbsolute(file) || parts.some((p) => !p || p === '.' || p === '..')) return false
  for (let i = 1; i < parts.length; i++) {
    const s = fs.lstatSync(path.join(root, ...parts.slice(0, i)), { throwIfNoEntry: false })
    if (!s) return true
    if (!s.isDirectory()) return false
  }
  return true
}

/** The folder as it is, and what in it stays hidden: by name, and small texts that hold a key. `show`: he said they may be seen. */
export function lookOver(folder: string, show: readonly string[] = []) {
  const all = new Map<string, fs.Stats>(), named: string[] = [], keys: string[] = [], git: string[] = []
  let size = 0
  for (const [file, s] of walk(folder)) {
    if (all.size >= FILES) throw new RoomError(400, 'This folder has too many files. Choose one inside it.')
    all.set(file, s); size += s.isFile() ? s.size : 0
    if (!s.isFile()) continue
    if (GIT_CONFIG.test(file)) git.push(file)
    else if (secretName(file)) { if (!PACKAGES.test(file)) named.push(file) }
    else if (s.size > 8 && s.size <= 256_000 && !PACKAGES.test(file) && !/(^|\/)\.git\//.test(file) && holdsKey(path.join(folder, file))) keys.push(file)
  }
  const seen = new Set(show)
  return { all, size, git, named: named.filter((f) => !seen.has(f)), keys: keys.filter((f) => !seen.has(f)) }
}
function holdsKey(file: string) {
  try { const b = fs.readFileSync(file); return !b.subarray(0, 4_000).includes(0) && secretsOf(b.toString()).length > 0 } catch { return false }
}

/** What a room keeps beside what runs in it: `dir` is out of its reach, `made` is where its files lie. */
export class RoomFiles {
  private readonly dir: string
  private readonly share: string
  private readonly layer: boolean
  readonly made: string
  /** `layer`: an overlay's upper folder, which has only what is not as it was. Else a copy of all. */
  constructor(dir: string, share: string, layer: boolean) {
    this.dir = dir; this.share = share; this.layer = layer
    this.made = path.join(dir, layer ? 'up' : 'in/copy')
  }
  private get list() { return path.join(this.dir, 'was.json') }
  private get back() { return path.join(this.dir, 'back') }

  /** Hides what is to be hidden, and writes down how all of it was. The last step of making a room. */
  keep(over: ReturnType<typeof lookOver>) {
    const was = new Map<string, Was>([...(this.layer ? over.all : walk(this.made))].map(([f, s]) => [f, wasOf(s)]))
    for (const file of [...over.named, ...over.keys, ...over.git]) this.hide(file, was)
    fs.writeFileSync(`${this.list}.part`, JSON.stringify([...was]), { mode: 0o600 })
    fs.renameSync(`${this.list}.part`, this.list)
  }
  /** A layer shows what the owner makes meanwhile: a new file with a key's name is hidden before the next command. */
  again() {
    const was = this.layer ? this.read() : null
    if (!was) return
    let more = false
    for (const [file, s] of walk(this.share)) if (s.isFile() && !was.get(file)?.[4] && (secretName(file) || GIT_CONFIG.test(file)) && !PACKAGES.test(file) && !this.shown.has(file) && this.hide(file, was)) more = true
    if (more) fs.writeFileSync(this.list, JSON.stringify([...was]))
  }
  private shown = new Set<string>()
  show(files: readonly string[]) { this.shown = new Set(files) }

  private hide(file: string, was: Map<string, Was>) {
    const at = path.join(this.made, file), from = path.join(this.share, file)
    if (!straight(this.made, file)) return false
    const there = fs.lstatSync(at, { throwIfNoEntry: false })
    if (this.layer ? there : !there?.isFile()) return false
    let text = ''
    try { if (GIT_CONFIG.test(file)) text = gitWithoutLogin(fs.readFileSync(from, 'utf8')) } catch { /* empty then */ }
    if (this.layer) {
      // Folders of an upper layer show their own rights and dates.
      const parts = file.split('/').slice(0, -1)
      for (let i = 1; i <= parts.length; i++) {
        const d = parts.slice(0, i).join('/'), s = fs.lstatSync(path.join(this.share, d), { throwIfNoEntry: false })
        if (!fs.existsSync(path.join(this.made, d))) { fs.mkdirSync(path.join(this.made, d), { mode: 0o700 }); if (s) fs.chmodSync(path.join(this.made, d), s.mode & 0o777) }
      }
    }
    // Anew and not written over: a copy may be read only.
    fs.rmSync(at, { force: true })
    fs.writeFileSync(at, text, { mode: 0o600 })
    was.set(file, wasOf(fs.lstatSync(at), true))
    return true
  }

  private read(): Map<string, Was> | null {
    try { return new Map(JSON.parse(fs.readFileSync(this.list, 'utf8')) as [string, Was][]) } catch { return null }
  }

  /** What differs from how it was, by kind, size, date and rights. */
  changes(): Change[] {
    const all = this.differ()
    for (const c of all.slice(0, MOST.compared)) {
      const { before, after } = this.texts(c), n = (before !== null || c.how === 'new') && (after !== null || c.how === 'gone') ? linesApart(before ?? '', after ?? '') : null
      if (n) Object.assign(c, n)
    }
    return all
  }
  private differ(): Change[] {
    const was = this.read(), out = new Map<string, Change>()
    if (!was) return []
    const theirs = new Map(walk(this.made))
    const say = (file: string, how: Change['how'], s: fs.Stats | null) => {
      const w = was.get(file), now = fs.lstatSync(path.join(this.share, file), { throwIfNoEntry: false }), program = !!s && s.isFile() && (s.mode & 0o111) !== 0
      // Taken already, or he did the same himself.
      if (s ? now && s.isFile() && same(wasOf(s), now) : !now) return
      out.set(file, {
        file, how, size: s ? s.size : 0, program,
        care: (!!s && !s.isFile()) || (!s && w?.[3] !== 'f') || w?.[4] === 1 || secretName(file) || CARE.some((c) => c.test(file)) || (program && !((w?.[2] ?? 0) & 0o111)),
        hidden: !!now && (w?.[4] === 1 || secretName(file) || GIT_CONFIG.test(file)),
        // A hidden one is not compared: the room's is another by itself.
        yours: w?.[4] === 1 ? false : w && w[3] !== 'd' ? !now || !same(w, now) : !!now && !now.isDirectory(),
      })
    }
    const gone = (file: string) => { const w = was.get(file); if (w && w[3] !== 'd') say(file, 'gone', null) }
    if (this.layer) {
      // In an overlay's upper folder a thing that is gone stands as a device 0:0, and a folder made anew hides what was in it.
      const hidden = [...anew(this.made)].map((d) => `${d}/`)
      for (const [file, s] of theirs) {
        const w = was.get(file)
        if (s.isCharacterDevice()) { gone(file); if (w?.[3] === 'd') hidden.push(`${file}/`) }
        else if (!s.isDirectory()) { if (!w || !same(w, s)) say(file, w && w[3] !== 'd' ? 'changed' : 'new', s); if (w?.[3] === 'd') hidden.push(`${file}/`) }
        else if (w && w[3] !== 'd') gone(file)
      }
      if (hidden.length) for (const file of was.keys()) if (!theirs.has(file) && hidden.some((d) => file.startsWith(d))) gone(file)
    } else {
      for (const [file, s] of theirs) if (!s.isDirectory()) { const w = was.get(file); if (!w || !same(w, s)) say(file, w && w[3] !== 'd' ? 'changed' : 'new', s) }
      for (const [file, w] of was) if (w[3] !== 'd' && (!theirs.has(file) || theirs.get(file)!.isDirectory())) gone(file)
    }
    return [...out.values()].sort((a, b) => (a.file < b.file ? -1 : 1))
  }

  /** What stands in his folder now, and what would come: null where there is none, or it is no text or too large, or is hidden. */
  private texts(c: Change): { before: string | null; after: string | null } {
    return c.hidden ? { before: null, after: null } : { before: textOf(this.share, c.file), after: c.how === 'gone' ? null : textOf(this.made, c.file) }
  }
  look(file: string) {
    const c = this.differ().find((x) => x.file === file)
    if (!c) throw new RoomError(404, 'This file is not changed.')
    return this.texts(c)
  }

  /** Puts these into the owner's folder: ordinary files only, and never along a link. Gives back what was not taken, and why.
   *  `yours`: those where he chose theirs over his own change. */
  take(files: readonly string[], { yours = [] as readonly string[] } = {}): Left[] {
    const all = new Map(this.differ().map((c) => [c.file, c])), chosen = new Set(yours), left: Left[] = []
    let sum = 0
    fs.mkdirSync(this.back, { recursive: true, mode: 0o700 })
    for (const file of new Set(files)) {
      const c = all.get(file), no = (why: string) => { left.push({ file, why }) }
      if (!c) { no('not changed'); continue }
      if (c.yours && !chosen.has(file)) { no('you changed it too'); continue }
      const to = path.join(this.share, file), from = path.join(this.made, file)
      if (!straight(this.share, file)) { no('its folder leads elsewhere'); continue }
      const there = fs.lstatSync(to, { throwIfNoEntry: false })
      if (there && !there.isFile()) { no('something else stands there'); continue }
      if (c.hidden) { no('yours has a key in it'); continue }
      if (c.how === 'gone') { if (there) { this.note(file, to, null, null); fs.rmSync(to, { force: true }) } continue }
      if (!straight(this.made, file) || !fs.lstatSync(from).isFile()) { no('not an ordinary file'); continue }
      if (c.size > MOST.one || (sum += c.size) > MOST.take) { no('too large'); continue }
      const beside = path.join(path.dirname(to), `.${crypto.randomBytes(6).toString('hex')}.vocorum`)
      try {
        const dir = fs.mkdirSync(path.dirname(to), { recursive: true }) ?? null
        fs.copyFileSync(from, beside, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
        // His file keeps who may read it; whether it is a program comes with the change. The date too, or it would look changed again.
        const s = fs.lstatSync(from), as = there ? there.mode & 0o666 : 0o644
        fs.chmodSync(beside, as | (s.mode & 0o100 ? (as & 0o444) >> 2 : 0))
        fs.utimesSync(beside, s.atime, s.mtimeMs / 1000)
        this.note(file, there ? to : null, fs.lstatSync(beside), dir)
        fs.renameSync(beside, to)
      } catch (error) { fs.rmSync(beside, { force: true }); no((error as Error).message) }
    }
    return left
  }

  /** Written down before it happens: what stood there, and what comes. */
  private note(file: string, old: string | null, now: fs.Stats | null, dir: string | null) {
    const kept = old && crypto.randomBytes(8).toString('hex')
    if (old && kept) {
      const s = fs.lstatSync(old), at = path.join(this.back, kept)
      fs.copyFileSync(old, at, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      fs.chmodSync(at, s.mode & 0o777); fs.utimesSync(at, s.atime, s.mtimeMs / 1000)
    }
    fs.appendFileSync(path.join(this.back, 'list'), `${JSON.stringify({ file, kept, now: now && wasOf(now), dir: dir && path.relative(this.share, dir) })}\n`, { mode: 0o600 })
  }
  get canPutBack() { return fs.existsSync(path.join(this.back, 'list')) }
  /** All that was taken goes, and what stood there comes back; not where he changed it since. */
  putBack(): Left[] {
    const list = path.join(this.back, 'list'), left: Left[] = [], stay: string[] = []
    if (!fs.existsSync(list)) throw new RoomError(410, 'There is nothing to put back any more.')
    for (const line of fs.readFileSync(list, 'utf8').split('\n').filter(Boolean).reverse()) {
      const { file, kept, now, dir } = JSON.parse(line) as { file: string; kept: string | null; now: Was | null; dir: string | null }
      const to = path.join(this.share, file), there = straight(this.share, file) ? fs.lstatSync(to, { throwIfNoEntry: false }) : null
      const no = (why: string) => { left.push({ file, why }); stay.unshift(line) }
      if (there === null) { no('its folder leads elsewhere'); continue }
      // Noted, but it never came to it.
      const old = kept && fs.lstatSync(path.join(this.back, kept), { throwIfNoEntry: false })
      if (kept && old && there && same(wasOf(old), there)) continue
      if (!kept && !there) continue
      if (now ? !there || !same(now, there) : there) { no('you changed it since'); continue }
      try {
        if (kept) {
          const beside = path.join(path.dirname(to), `.${kept}.vocorum`)
          fs.mkdirSync(path.dirname(to), { recursive: true })
          fs.copyFileSync(path.join(this.back, kept), beside, fs.constants.COPYFILE_FICLONE)
          const s = fs.lstatSync(path.join(this.back, kept))
          fs.chmodSync(beside, s.mode & 0o777); fs.utimesSync(beside, s.atime, s.mtimeMs / 1000)
          fs.renameSync(beside, to)
        } else fs.rmSync(to)
        // Folders that were made for it, while nothing else is in them.
        if (dir) for (let d = path.dirname(to), top = path.join(this.share, dir); `${d}/`.startsWith(`${top}/`); d = path.dirname(d)) { try { fs.rmdirSync(d) } catch { break } }
      } catch (error) { no((error as Error).message) }
    }
    if (stay.length) fs.writeFileSync(list, `${stay.join('\n')}\n`, { mode: 0o600 })
    else fs.rmSync(this.back, { recursive: true, force: true })
    return left
  }
}

function textOf(root: string, file: string): string | null {
  if (!straight(root, file)) return null
  try {
    const at = path.join(root, file), s = fs.lstatSync(at)
    if (!s.isFile() || s.size > MOST.read) return null
    const b = fs.readFileSync(at), t = b.toString('utf8')
    return b.includes(0) || t.includes('\uFFFD') ? null : t
  } catch { return null }
}
/** How many lines came and went (Myers' shortest way between the two). Null: too far apart to count. */
export function linesApart(before: string, after: string): { added: number; removed: number } | null {
  const lines = (t: string) => (t === '' ? [] : t.replace(/\n$/, '').split('\n')), a = lines(before), b = lines(after)
  while (a.length && b.length && a.at(-1) === b.at(-1)) { a.pop(); b.pop() }
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  a.splice(0, same); b.splice(0, same)
  if (!a.length || !b.length) return { added: b.length, removed: a.length }
  const at = new Map<number, number>([[1, 0]])
  for (let d = 0; d <= Math.min(a.length + b.length, 1_500); d++) for (let k = -d; k <= d; k += 2) {
    let x = k === -d || (k !== d && at.get(k - 1)! < at.get(k + 1)!) ? at.get(k + 1)! : at.get(k - 1)! + 1
    while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++
    at.set(k, x)
    if (x >= a.length && x - k >= b.length) { const added = (d + b.length - a.length) / 2; return { added, removed: d - added } }
  }
  return null
}

/** Folders of an overlay that hide what was in them. Node can't read what a file system notes beside a file, perl can. */
function anew(up: string): Set<string> {
  const nr = process.arch === 'arm64' ? 9 : 192
  const out = execFileSync('perl', ['-MFile::Find', '-e', `find({no_chdir=>1,wanted=>sub{return unless -d $_ && !-l $_; my $p="$_\\0"; my $n="user.overlay.opaque\\0"; my $v="\\0"x8; my $r=syscall(${nr},$p,$n,$v,8); print substr($_,1+length $ARGV[0]),"\\0" if $r>0 && $v=~/^y/}}, $ARGV[0])`, up], { maxBuffer: 1 << 26, encoding: 'utf8' })
  return new Set(out.split('\0').filter(Boolean))
}
