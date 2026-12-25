#!/usr/bin/env bun
/**
 * What have zbc's consumers had to write themselves?
 *
 * Every consumer repo is a record of where zbc fell short: a module someone
 * wrote because there was no built-in, an edit to a built-in that did not do
 * what they needed, a shell script that gave up on `defineModule` entirely.
 * This collects that record so it can be mined for the next module and the
 * next module upgrade. It decides nothing — it produces the evidence a
 * reviewer reasons over.
 *
 * **The whole design is one distinction: divergence versus staleness.**
 * A copy-mode consumer's `cloudflare` is 400 diff-lines off this repo's
 * `cloudflare` — and almost all of that is not their idea, it is *our own
 * module from last year*, frozen at whatever `zbc add` copied. Diffing against
 * HEAD makes every stale copy look like a rich source of ideas, and a reviewer
 * who trusts that reads our own history back to us as consumer feedback.
 *
 * So every consumer module is hashed against **every historical revision** of
 * the template of the same name, not just its current one:
 *
 *   - matches some past revision exactly → `stale`. Teaches nothing. The fix
 *     is an upgrade on their side and there is no zbc change to make.
 *   - matches no revision → `divergent`. Someone edited our module. That edit
 *     is a patch already written against our own interface.
 *   - no upstream module of that name exists → `novel`. A resource we have no
 *     module for, and they needed it enough to build one.
 *
 * Only `divergent` and `novel` are material. Everything else is noise this
 * exists to remove, and on the first run it removes most of the corpus.
 *
 * A vendored app (`space`, `walgit`) gets the same question file by file, against
 * the history of its own repository: see "Vendored apps" below. Its material is
 * a consumer's edits and its own files, grouped per package in `appCases`.
 */
import { spawnSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  APP_MANIFEST,
  VENDORED_APPS,
  type VendoredApp,
} from '../packages/cli/src/utils/vendored-app'

// ---------------------------------------------------------------------------
// Pure core
// ---------------------------------------------------------------------------

export type Verdict = 'current' | 'stale' | 'divergent' | 'novel'

/** One historical revision of one upstream module file. */
export interface Revision {
  rev: string
  /** Where the file lived at `rev` — modules moved, so `git show <rev>:<file>` needs both. */
  file?: string
  /** Author date, YYYY-MM-DD. Only the oldest one is used, and see below. */
  date: string
  hash: string
  /** Hash of the normalised form, so a reformat still matches its ancestor. */
  normalizedHash: string
  content: string
}

/**
 * Strip the axes a formatter owns: quote style, trailing semicolons and
 * commas, indentation, blank lines.
 *
 * A consumer whose repo runs prettier while ours runs biome produces a file
 * that differs on every line and means nothing by any of it. crux's
 * `cloudflare` was exactly this — 0.538 similarity, zero real edits — and
 * without this it lands as `divergent`, the one verdict the whole exercise
 * treats as material. Comments are deliberately kept: a consumer's comment is
 * often the finding.
 */
export function normalize(source: string): string {
  return source
    .replace(/"/g, "'")
    .split('\n')
    .map((l) => l.trim().replace(/[;,]+$/, ''))
    .filter((l) => l.length > 0)
    .join('\n')
}

export interface Classification {
  verdict: Verdict
  /** True when the match needed normalisation — a reformat, not an edit. */
  formattingOnly?: boolean
  /** Set when `stale`: the upstream revision this is a verbatim copy of. */
  matchedRev?: string
  matchedPath?: string
  /** Set when `divergent`: the revision to diff against, i.e. the closest one. */
  nearestRev?: string
  /** Where that revision's file lived: `git show <nearestRev>:<nearestPath>`. */
  nearestPath?: string
  /** Set when `divergent`: 0..1 line overlap with `nearestRev`. */
  similarity?: number
}

export function hash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

export function revision(rev: string, content: string, date = '', file?: string): Revision {
  return {
    rev,
    file,
    date,
    hash: hash(content),
    normalizedHash: hash(normalize(content)),
    content,
  }
}

/**
 * Line-set overlap, 0..1 — Jaccard over non-blank trimmed lines.
 *
 * Only used to pick which historical revision a divergent file is closest to,
 * so a reviewer diffs against the version the consumer actually started from
 * rather than against HEAD. Nothing branches on the value itself.
 */
function meaningfulLines(source: string): Set<string> {
  return new Set(
    source
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0),
  )
}

export function similarity(a: string, b: string): number {
  const [x, y] = [meaningfulLines(a), meaningfulLines(b)]
  if (x.size === 0 && y.size === 0) return 1
  let shared = 0
  for (const line of x) if (y.has(line)) shared++
  return shared / (x.size + y.size - shared)
}

/**
 * Where does one consumer module sit relative to the upstream module of the
 * same name? `history` is every revision of that upstream file, newest first;
 * an empty history means no such built-in has ever existed. `shipped` is false
 * when main has since deleted the module, so even its last revision is stale.
 */
export function classify(content: string, history: Revision[], shipped = true): Classification {
  if (history.length === 0) return { verdict: 'novel' }
  const isNewest = (r: Revision) => shipped && r.rev === history[0].rev

  const h = hash(content)
  const exact = history.find((r) => r.hash === h)
  if (exact) {
    // Verbatim either way — but a copy of the newest revision is up to date,
    // while a copy of an older one is upgrade debt on the consumer's side.
    return {
      verdict: isNewest(exact) ? 'current' : 'stale',
      matchedRev: exact.rev,
      matchedPath: exact.file,
    }
  }

  // Not byte-identical, but a reformat is not an edit.
  const nh = hash(normalize(content))
  const reformatted = history.find((r) => r.normalizedHash === nh)
  if (reformatted) {
    return {
      verdict: isNewest(reformatted) ? 'current' : 'stale',
      matchedRev: reformatted.rev,
      matchedPath: reformatted.file,
      formattingOnly: true,
    }
  }

  let nearest = history[0]
  let best = -1
  for (const rev of history) {
    const score = similarity(content, rev.content)
    if (score > best) {
      best = score
      nearest = rev
    }
  }
  return {
    verdict: 'divergent',
    nearestRev: nearest.rev,
    nearestPath: nearest.file,
    similarity: Number(best.toFixed(3)),
  }
}

/**
 * Top-level keys of a `z.object({ … })` assigned to `field`.
 *
 * This is the convergence signal: when five consumers each wrote their own
 * `d1`, the keys they all chose are the interface and the keys only one chose
 * are the config surface. Brace-matched rather than parsed — it reads a shape
 * we author ourselves, and a module whose schema is built some other way
 * simply reports no keys rather than a wrong answer.
 */
export function schemaKeys(source: string, field: string): string[] {
  const marker = `${field}: z.object(`
  const open = source.indexOf(marker)
  if (open === -1) return []
  let i = source.indexOf('{', open + marker.length) // the object literal inside z.object(
  if (i === -1) return []
  let depth = 0
  const keys: string[] = []
  let line = ''
  for (; i < source.length; i++) {
    const c = source[i]
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') {
      depth--
      if (depth === 0) break
    }
    if (c === '\n') {
      if (depth === 1) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/)
        if (m) keys.push(m[1])
      }
      line = ''
    } else line += c
  }
  return keys
}

/** Provider CLIs a module should have wrapped. A hit outside a module is a gap. */
const PROVIDER_CLIS = [
  'wrangler',
  'flyctl',
  'fly ',
  'turso ',
  'gcloud',
  'vercel ',
  'aws ',
  'incus ',
  // Not a provider, but a resource no module declares.
  'gh api',
]

/**
 * A `sops` call, which `zbc secret get` replaces: `sops` then any option but
 * --version/--help, a subcommand, or a `\` continuation; or 'sops' as argv[0].
 * Matched by shape, not by the word, which is mostly error text and
 * `command -v` guards.
 */
export const SOPS_CALL =
  /\bsops(?:\s+(?:-{1,2}(?!(?:version|help|v|h)\b)[A-Za-z]|(?:decrypt|encrypt|exec-env|exec-file|set|unset|edit|updatekeys|rotate|filestatus|publish|keyservice|groups)\b)|\s*\\\s*$)|\[\s*['"]sops['"]\s*,|\b(?:spawn|exec)\w*\(\s*['"]sops['"]/

export interface EscapeHatch {
  file: string
  line: number
  tool: string
  snippet: string
}

/**
 * Provider CLI calls living outside `packages/infra/modules/`.
 *
 * The rarest and most valuable finding: not "the built-in was wrong" but
 * "nobody tried to write a module at all". That points at `defineModule`
 * rather than at any one module.
 *
 * `ours` is every line zbc's own workflows have had: `zbc init --ci github`
 * copies them into a consumer's .github/, so a call there can be our code —
 * the same rule the module index applies.
 */
export function findEscapeHatches(
  files: { path: string; content: string }[],
  ours: Set<string> = new Set(),
): EscapeHatch[] {
  const hatches: EscapeHatch[] = []
  for (const file of files) {
    if (file.path.includes('/modules/') || file.path.includes('node_modules')) continue
    const hashComments = /\.(sh|ya?ml)$/.test(file.path)
    file.content.split('\n').forEach((text, idx) => {
      const tool = PROVIDER_CLIS.find((t) => text.includes(t)) ?? (SOPS_CALL.test(text) && 'sops')
      if (!tool) return
      const t = text.trim()
      if (t.startsWith('*') || t.startsWith('//') || (hashComments && t.startsWith('#'))) return
      if (file.path.startsWith('.github/') && ours.has(t)) return
      hatches.push({
        file: file.path,
        line: idx + 1,
        tool: tool.trim(),
        snippet: text.trim().slice(0, 200),
      })
    })
  }
  return hatches
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(import.meta.dir, '..')
const TEMPLATE_MODULES = 'packages/cli/templates/infra/modules'
// Ignored whole by git: the survey quotes consumers' code and names them, and this repository is public.
const WORK = path.join(REPO_ROOT, '.consumer-survey')
const COMMITTED = 'docs/consumers/registry.json'
const PRIVATE = path.join(WORK, 'registry.local.json')

function run(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr?.trim()}`)
  return r.stdout
}

function tryRun(cmd: string, args: string[], cwd?: string): string | null {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return r.status === 0 ? r.stdout : null
}

/**
 * Everywhere a built-in's source has lived. Modules sat in packages/infra/ and
 * packages/cli/modules/ before settling under templates/ (d82840f), and some
 * were deleted outright (vercel in feee322, nats-server). A consumer's copy of
 * either is still our code: indexing only what main ships today reported one
 * consumer's byte-identical `vercel` as a consumer idea.
 */
const MODULE_HOMES = [TEMPLATE_MODULES, 'packages/cli/modules', 'packages/infra/modules']
const MODULE_FILE = new RegExp(`^(?:${MODULE_HOMES.join('|')})/([^/]+)/index\\.ts$`)

/** `git log --format='@%H %ad' --name-only` → one entry per module file per commit. */
export function parseModuleLog(
  log: string,
): { rev: string; date: string; file: string; name: string }[] {
  const entries: { rev: string; date: string; file: string; name: string }[] = []
  let rev = ''
  let date = ''
  for (const line of log.split('\n')) {
    if (line.startsWith('@')) {
      ;[rev, date] = line.slice(1).split(' ')
      continue
    }
    const m = line.match(MODULE_FILE)
    if (m && rev) entries.push({ rev, date, file: line, name: m[1] })
  }
  return entries
}

/** Every revision of every built-in module's `index.ts` main has ever had, newest first. */
export function buildAncestorIndex(repoRoot = REPO_ROOT): Record<string, Revision[]> {
  const log = run(
    'git',
    [
      'log',
      '--format=@%H %ad',
      '--date=short',
      '--name-only',
      // Without this a merge lists no files, and a blob only a merge produced
      // (two clean edits to one index.ts) is never indexed. `combined` lists a
      // path only when it differs from every parent, so a merge that just
      // carries a branch's blob over is not indexed a second time under its own rev.
      '--diff-merges=combined',
      '--',
      ...MODULE_HOMES.map((home) => `${home}/*/index.ts`),
    ],
    repoRoot,
  )
  const index: Record<string, Revision[]> = {}
  for (const { rev, date, file, name } of parseModuleLog(log)) {
    const content = tryRun('git', ['show', `${rev}:${file}`], repoRoot)
    if (content === null)
      continue // the commit that deleted it, or moved it away
    ;(index[name] ??= []).push(revision(rev, content, date, file))
  }
  return index
}

/** The built-ins HEAD ships. The ancestor index also holds ones it has deleted. */
export function shippedModules(repoRoot = REPO_ROOT): Set<string> {
  // From HEAD, not the worktree: git leaves a deleted module's directory behind
  // while it still holds an ignored file (.DS_Store, node_modules).
  const files = run(
    'git',
    ['ls-tree', '-r', '--name-only', 'HEAD', '--', TEMPLATE_MODULES],
    repoRoot,
  )
  return new Set(files.split('\n').flatMap((f) => f.match(MODULE_FILE)?.[1] ?? []))
}

/**
 * Every line zbc's own workflows have ever had — the templates `zbc init --ci
 * github` copies, and this repo's workflows they were drawn from.
 */
export function workflowLines(repoRoot = REPO_ROOT): Set<string> {
  const log = run(
    'git',
    [
      'log',
      '--format=@%H',
      '--name-only',
      '--diff-merges=combined',
      '--',
      'packages/cli/templates/workflows/*.yml',
      '.github/workflows/*.yml',
    ],
    repoRoot,
  )
  const lines = new Set<string>()
  let rev = ''
  for (const line of log.split('\n')) {
    if (line.startsWith('@')) rev = line.slice(1)
    else if (line && rev) {
      for (const l of tryRun('git', ['show', `${rev}:${line}`], repoRoot)?.split('\n') ?? []) {
        if (l.trim()) lines.add(l.trim())
      }
    }
  }
  return lines
}

export interface Consumer {
  id: string
  repo: string | null
  access: string
  mode: string
  tier: string
  /** Where zbc.config.ts sits, when it is not the repo root (one keeps it in `deploy/`). */
  root?: string
}

/**
 * Every consumer to survey: the committed registry's, then the private file's.
 * This repository is public, so a consumer in a private repository or a local
 * folder is registered only in the private file. The two share one set of ids.
 */
export function allConsumers(committed: Consumer[], unlisted: Consumer[]): Consumer[] {
  const seen = new Set(committed.map((c) => c.id))
  for (const c of unlisted) {
    if (seen.has(c.id)) {
      throw new Error(
        `${c.id} is registered twice: ${COMMITTED} and the private registry share one set of ids`,
      )
    }
    seen.add(c.id)
  }
  return [...committed, ...unlisted]
}

/** Get a consumer's tree on disk at its default branch: `checkout` is the repo, `dir` the zbc project. */
function fetchConsumer(c: Consumer): { checkout: string; dir: string; ref: string } {
  const { dir: checkout, ref } = fetchCheckout(c)
  return { checkout, ref, dir: path.join(checkout, c.root ?? '') }
}

/** Where escape hatches are looked for: the zbc project's, and the repo's own scripts and workflows. */
export function hatchDirs(root = ''): string[] {
  const inRoot = (sub: string) => path.posix.join(root, sub)
  return [...new Set(['scripts', inRoot('scripts'), inRoot('packages/infra'), '.github'])]
}

/** Run `cmd` with its stdout written to `file`: binary-safe, and its exit status checked. */
function runToFile(cmd: string, args: string[], file: string): void {
  const fd = fs.openSync(file, 'w')
  try {
    const r = spawnSync(cmd, args, { stdio: ['ignore', fd, 'pipe'], encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr?.trim()}`)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Unpack a git archive into `dir`. Through a file, not a shell pipe: a pipe
 * hides git's exit status, and bsdtar exits 0 on empty input.
 */
function extractArchive(dir: string, archive: (tarPath: string) => void): void {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const tarPath = `${dir}.tar` // beside the checkout, under the gitignored repos/
  try {
    archive(tarPath)
    run('tar', ['-xf', tarPath, '-C', dir])
  } finally {
    fs.rmSync(tarPath, { force: true })
  }
}

function fetchCheckout(c: Consumer): { dir: string; ref: string } {
  const dir = path.join(WORK, 'repos', c.id)
  fs.mkdirSync(path.dirname(dir), { recursive: true })

  if (c.access === 'github') {
    if (!c.repo) throw new Error(`${c.id}: access is github but no repo`)
    const url = `git@github.com:${c.repo}.git`
    if (fs.existsSync(path.join(dir, '.git'))) {
      // A consumer that moved host keeps its old clone here; follow the registry, not the cache.
      run('git', ['remote', 'set-url', 'origin', url], dir)
      run('git', ['fetch', '--depth', '1', 'origin', 'HEAD'], dir)
      run('git', ['reset', '--hard', 'FETCH_HEAD'], dir)
    } else {
      // A consumer that was local: or ssh: before leaves an archive here, and
      // clone refuses a directory that is not empty.
      fs.rmSync(dir, { recursive: true, force: true })
      run('git', ['clone', '--depth', '1', url, dir])
    }
    return { dir, ref: run('git', ['rev-parse', 'HEAD'], dir).trim() }
  }

  // local:<path>: a repo on this machine with no remote we can clone. One consumer's
  // agentgit.co credential helper lives in its checkout's own git config, so a fresh
  // clone cannot authenticate.
  if (c.access.startsWith('local:')) {
    const local = c.access.slice('local:'.length).replace(/^~(?=\/|$)/, process.env.HOME ?? '~')
    // Resolve HEAD once and archive that commit, so the recorded ref is the tree surveyed.
    const ref = run('git', ['-C', local, 'rev-parse', 'HEAD']).trim()
    extractArchive(dir, (tar) =>
      run('git', ['-C', local, 'archive', '--format=tar', '-o', tar, ref]),
    )
    return { dir, ref }
  }

  // ssh:<host>:<path> — a repo with no remote, read straight off the machine.
  const m = c.access.match(/^ssh:([^:]+):(.+)$/)
  if (!m) throw new Error(`${c.id}: unrecognised access ${c.access}`)
  const [, host, remotePath] = m
  const ref = run('ssh', [host, `git -C ${remotePath} rev-parse HEAD`]).trim()
  extractArchive(dir, (tar) =>
    runToFile('ssh', [host, `git -C ${remotePath} archive --format=tar ${ref}`], tar),
  )
  return { dir, ref }
}

/** The survey on disk for this consumer, when it is one that read the repo. */
export function lastGoodSurvey(id: string, dir = WORK): Record<string, unknown> | undefined {
  try {
    const { fetchError: _, ...last } = JSON.parse(
      fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'),
    )
    return Array.isArray(last.modules) ? last : undefined
  } catch {
    return undefined
  }
}

/**
 * A test or a fixture is not a thing done outside zbc: it quotes the commands
 * the real scripts run, and a fixture holds whatever the consumer's product
 * holds. Scanned, they were 148 of one consumer's 218 hatch lines, lines of
 * its mail and prompts among them.
 */
export function isTestOrFixture(file: string): boolean {
  return /(^|\/)(tests?|__tests__|fixtures?|__fixtures__|__snapshots__)\/|\.(test|spec)\.[cm]?[tj]sx?$/.test(
    file,
  )
}

function readTextFiles(root: string, subdirs: string[]): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = []
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full)
      } else if (
        /\.([cm]?[tj]s|json|ya?ml|sh)$/.test(entry.name) &&
        !isTestOrFixture(path.relative(root, full))
      ) {
        out.push({ path: path.relative(root, full), content: fs.readFileSync(full, 'utf8') })
      }
    }
  }
  for (const sub of subdirs) walk(path.join(root, sub))
  return out
}

export interface ModuleFinding {
  name: string
  /** `own` = they wrote it; `vendored` = it came from the subtree and was edited. */
  location: 'own' | 'vendored'
  path: string
  lines: number
  configKeys: string[]
  outputKeys: string[]
  verdict: Verdict
  formattingOnly?: boolean
  /**
   * When the upstream module of this name was first committed.
   *
   * A `divergent` verdict silently assumes the consumer forked our module. That
   * is false when ours is the younger one: `cloudflare-access` entered the
   * templates on 2026-08-19 by promoting one consumer's, and another's copy already
   * existed — so its `nearestRev` is not a fork point and diffing against it
   * compares two independent implementations as though one derived from the
   * other. Surfacing the date is what lets a reviewer catch that.
   */
  upstreamFirstSeen?: string
  /** Set when main once shipped a module of this name and has since deleted it. */
  upstreamDeleted?: true
  matchedRev?: string
  matchedPath?: string
  nearestRev?: string
  nearestPath?: string
  similarity?: number
}

function surveyModules(
  dir: string,
  index: Record<string, Revision[]>,
  shipped: Set<string>,
): ModuleFinding[] {
  const roots: [string, 'own' | 'vendored'][] = [
    ['packages/infra/modules', 'own'],
    ['vendor/zbc/modules', 'vendored'],
  ]
  const findings: ModuleFinding[] = []
  for (const [rel, location] of roots) {
    const base = path.join(dir, rel)
    if (!fs.existsSync(base)) continue
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = path.join(base, entry.name, 'index.ts')
      if (!fs.existsSync(file)) continue
      const content = fs.readFileSync(file, 'utf8')
      findings.push({
        name: entry.name,
        location,
        path: `${rel}/${entry.name}/index.ts`,
        lines: content.split('\n').length,
        configKeys: schemaKeys(content, 'configSchema'),
        outputKeys: schemaKeys(content, 'outputs'),
        upstreamFirstSeen: index[entry.name]?.at(-1)?.date,
        ...(index[entry.name] && !shipped.has(entry.name) && { upstreamDeleted: true }),
        ...classify(content, index[entry.name] ?? [], shipped.has(entry.name)),
      })
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// Vendored apps
// ---------------------------------------------------------------------------

const TEMPLATE_APPS = 'packages/cli/templates/apps'

/**
 * A vendored app (`space`) is a whole folder a consumer pulls as a subtree and
 * may change, so the question the modules get is asked of every file in it:
 * is this the newest copy we shipped, an older one, the consumer's edit, or a
 * file of the consumer's own?
 *
 * Hashes are git's blob ids, which is what makes this cheap: `git ls-tree`
 * names every file of every revision without reading one, and a consumer's
 * file is hashed the same way from its bytes. No normalising here, unlike the
 * modules: the folder is pulled, not retyped, so a reformat IS an edit.
 */
export type AppFileVerdict = 'current' | 'stale' | 'edited' | 'own'

export interface AppIndex {
  /** Every file HEAD ships, by its path in the app's folder, with its blob id. */
  newest: Map<string, string>
  /** Every blob id each path has ever had, HEAD's included. */
  ever: Map<string, Set<string>>
}

/** The id git gives a blob with these bytes. */
export function gitBlobHash(bytes: Uint8Array): string {
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/** `git ls-tree -r` of the app's folder at a revision: path in the folder → blob id. `''` is the top. */
function appTree(rev: string, prefix: string, repoRoot: string): Map<string, string> {
  const under = prefix ? ['--', prefix] : []
  const listing = tryRun('git', ['ls-tree', '-r', '-z', rev, ...under], repoRoot) ?? ''
  const tree = new Map<string, string>()
  for (const entry of listing.split('\0')) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(entry)
    if (match) tree.set(path.posix.relative(prefix, match[2]!), match[1]!)
  }
  return tree
}

/** Every revision of every file the folder `prefix` has had up to `tip`. */
function indexHistory(repoRoot: string, tip: string, prefix: string): AppIndex {
  const newest = appTree(tip, prefix, repoRoot)
  const ever = new Map<string, Set<string>>()
  const add = (tree: Map<string, string>) => {
    for (const [file, blob] of tree) {
      if (!ever.has(file)) ever.set(file, new Set())
      ever.get(file)!.add(blob)
    }
  }
  add(newest)
  const under = prefix ? ['--', prefix] : []
  const revs = run('git', ['log', '--format=%H', tip, ...under], repoRoot).split('\n')
  for (const rev of revs.filter(Boolean)) add(appTree(rev, prefix, repoRoot))
  return { newest, ever }
}

/** Every revision of every file an app template's folder has had on this branch. */
export function buildAppIndex(app: string, repoRoot = REPO_ROOT): AppIndex {
  return indexHistory(repoRoot, 'HEAD', `${TEMPLATE_APPS}/${app}`)
}

/**
 * A vendored app is written in its own repository, so its history is read from a
 * clone of that, kept in the survey's work folder and fetched on each run. A
 * fetch that fails throws: an old clone would call a current copy edited.
 */
function buildRepositoryIndex(app: VendoredApp, work: string): AppIndex {
  const clone = path.join(work, 'apps', app.name)
  if (!fs.existsSync(path.join(clone, '.git'))) {
    fs.rmSync(clone, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(clone), { recursive: true })
    run('git', ['clone', '--no-checkout', app.url, clone])
  }
  run('git', ['remote', 'set-url', 'origin', app.url], clone)
  run('git', ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'], clone)
  return indexHistory(clone, 'refs/remotes/origin/main', '')
}

export interface AppSources {
  /** The apps that have a repository of their own, by name. */
  apps: Record<string, VendoredApp>
  /** What one of our apps has ever shipped; empty for a name that is none of ours. */
  indexOf: (name: string) => AppIndex
}

/** Where each app's history is read from, built once per run and only for apps a consumer holds. */
export function appSources(
  repoRoot = REPO_ROOT,
  apps: Record<string, VendoredApp> = VENDORED_APPS,
  work = WORK,
): AppSources {
  const built = new Map<string, AppIndex>()
  return {
    apps,
    indexOf(name) {
      let index = built.get(name)
      if (!index) {
        index = Object.hasOwn(apps, name)
          ? buildRepositoryIndex(apps[name]!, work)
          : buildAppIndex(name, repoRoot)
        built.set(name, index)
      }
      return index
    },
  }
}

export function classifyAppFile(file: string, blob: string, index: AppIndex): AppFileVerdict {
  const shipped = index.ever.get(file)
  if (!shipped) return 'own'
  if (index.newest.get(file) === blob) return 'current'
  return shipped.has(blob) ? 'stale' : 'edited'
}

/** The package a path of the app's folder belongs to: what a case is grouped by. */
export function appPackageOf(file: string): string {
  const [first, second] = file.split('/')
  if (first === 'packages' && second) return second
  return file.includes('/') ? first! : '(root)'
}

export interface AppFinding {
  app: string
  /**
   * `pulled`: a subtree of the app's repository (at the folder `VENDORED_APPS`
   * names, stamped under `apps`). `template`: copied once by `zbc add` into the project's own folder
   * (stamped under `templates`). Absent reads as `pulled`.
   */
  copied?: 'pulled' | 'template'
  /** Where the copy sits, relative to the project root. */
  path?: string
  /** What the consumer's stamp says it pulled, when it has one. */
  ref?: string
  commit?: string
  /** A copied template's stamp: the CLI that copied it. */
  cliVersion?: string
  /** Whether the copy names the revision it came from; see `SourceRecord`. */
  source?: SourceRecord
  /** `edited` when any shipped file is the consumer's own version; else `stale` when any is an older copy or is gone; else `current`. */
  verdict: 'current' | 'stale' | 'edited'
  files: number
  current: number
  stale: string[]
  edited: string[]
  /** Files in the folder that no revision ever shipped. */
  own: string[]
  /** Files HEAD ships that the consumer's folder does not have. */
  removed: string[]
}

/**
 * A file `zbc add` leaves out of an app template's copy (its `registry.json`,
 * build debris) and the npm package leaves out of the CLI (tests). Not having
 * one is not a stale copy.
 */
export function isUncopied(file: string): boolean {
  return (
    file === 'registry.json' ||
    /(^|\/)(node_modules|\.wrangler)\//.test(file) ||
    /(^|\/)\.DS_Store$/.test(file) ||
    /\.test\.[cm]?[tj]sx?$/.test(file)
  )
}

/**
 * Classify every file of a consumer's copy of an app against everything the app's folder ever shipped.
 * `uncopied` names the files the copy was never given, so their absence is not read as an old copy.
 */
export function surveyApp(
  appDir: string,
  index: AppIndex,
  opts: { uncopied?: (file: string) => boolean } = {},
): Omit<AppFinding, 'app' | 'ref' | 'commit'> {
  const seen = new Set<string>()
  const stale: string[] = []
  const edited: string[] = []
  const own: string[] = []
  let current = 0
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full)
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      const file = path.relative(appDir, full).split(path.sep).join('/')
      seen.add(file)
      // git's blob for a symbolic link is the path it points to.
      const bytes = entry.isSymbolicLink()
        ? Buffer.from(fs.readlinkSync(full))
        : fs.readFileSync(full)
      const verdict = classifyAppFile(file, gitBlobHash(bytes), index)
      if (verdict === 'current') current++
      else if (verdict === 'stale') stale.push(file)
      else if (verdict === 'edited') edited.push(file)
      else own.push(file)
    }
  }
  walk(appDir)
  const removed = [...index.newest.keys()].filter(
    (file) => !seen.has(file) && !opts.uncopied?.(file),
  )
  return {
    verdict: edited.length > 0 ? 'edited' : stale.length + removed.length > 0 ? 'stale' : 'current',
    files: seen.size,
    current,
    stale: stale.toSorted(),
    edited: edited.toSorted(),
    own: own.toSorted(),
    removed: removed.toSorted(),
  }
}

/**
 * Whether a copy says which revision of its source it is.
 *
 * Every copy a consumer holds is a copy of something of ours, and a reader can
 * tell a consumer's change from an older copy only by knowing which revision it
 * started from (ADR-0025). So each copy read is reported with what it records:
 *
 *   - the engine: a subtree stamp names the zbc-core tag it pulled, which is
 *     a commit of zbc-core; a copy-mode stamp names only the CLI version and
 *     no revision of any repository, so it records nothing here;
 *   - a pulled app: the stamp's repository, ref and commit;
 *   - a copied app template: the stamp's CLI version and, when that CLI knew it,
 *     the commit of the templates it shipped. A version alone is not recorded:
 *     it names a release, not the revision of the files.
 */
export interface SourceRecord {
  /** `engine`, `app:<name>` (pulled) or `template:<name>` (copied once). */
  copy: string
  recorded: boolean
  repository?: string
  ref?: string
  commit?: string
  cliVersion?: string
}

export interface StampFile {
  mode?: string
  cliVersion?: string
  coreRef?: string
  apps?: Record<string, { url?: string; ref?: string; commit?: string }>
  templates?: Record<string, { cliVersion?: string; commit?: string; path?: string }>
}

function readStampFile(dir: string): StampFile {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, '.zbc-vendor.json'), 'utf8')) as StampFile
  } catch {
    return {}
  }
}

/** What the engine's copy records, or undefined when the consumer holds no copy of the engine. */
export function engineSource(
  stamp: StampFile,
  holds: { subtree: boolean; copied: boolean },
): SourceRecord | undefined {
  if (!holds.subtree && !holds.copied) return undefined
  const recorded = holds.subtree && stamp.mode === 'subtree' && typeof stamp.coreRef === 'string'
  return {
    copy: 'engine',
    recorded,
    ...(recorded && { repository: 'zbc-core', ref: stamp.coreRef }),
    ...(stamp.cliVersion && { cliVersion: stamp.cliVersion }),
  }
}

/** Whether a copy of the engine's files was copied into the project (a symlink is this repository consuming itself). */
function copiedEngine(dir: string): boolean {
  try {
    const src = path.join(dir, 'packages/infra/src')
    return fs.existsSync(src) && !fs.lstatSync(src).isSymbolicLink()
  } catch {
    return false
  }
}

/** The source records a consumer's stamp gives its copies: the engine's, then each app's. */
export function sourcesOf(dir: string, apps: AppFinding[]): SourceRecord[] {
  const engine = engineSource(readStampFile(dir), {
    subtree: fs.existsSync(path.join(dir, 'vendor/zbc/src')),
    copied: copiedEngine(dir),
  })
  return [...(engine ? [engine] : []), ...apps.flatMap((a) => (a.source ? [a.source] : []))]
}

/**
 * Every app of ours the consumer holds a copy of: pulled as a subtree (a vendored
 * app into the folder `VENDORED_APPS` names, any other into `vendor/<app>`), or
 * copied once into a folder of its own (the stamp's `templates`). Each is read
 * file by file against everything the app ever shipped.
 */
export function surveyApps(
  dir: string,
  repoRoot = REPO_ROOT,
  from: AppSources = appSources(repoRoot),
): AppFinding[] {
  const stamp = readStampFile(dir)
  const findings: AppFinding[] = []

  const vendor = path.join(dir, 'vendor')
  const underVendor = fs.existsSync(vendor)
    ? fs
        .readdirSync(vendor, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !Object.hasOwn(from.apps, e.name))
        .map((e) => ({ name: e.name, prefix: `vendor/${e.name}` }))
    : []
  for (const { name, prefix } of [...Object.values(from.apps), ...underVendor]) {
    const where = path.join(dir, prefix)
    if (!fs.existsSync(where)) continue
    const stamped = stamp.apps?.[name]
    // A folder the stamp says was copied there is read below, unless a pull came after.
    const copied = stamp.templates?.[name]?.path
    if (!stamped && copied && path.join(dir, copied) === where) continue
    // An app is a folder with the app's manifest, or one the stamp says was pulled;
    // `vendor/zbc` is the engine and has neither.
    if (!stamped && !fs.existsSync(path.join(where, APP_MANIFEST))) continue
    const index = from.indexOf(name)
    if (index.newest.size === 0) continue // not an app of ours
    findings.push({
      app: name,
      copied: 'pulled',
      path: prefix,
      ...(stamped?.ref && { ref: stamped.ref }),
      ...(stamped?.commit && { commit: stamped.commit }),
      source: {
        copy: `app:${name}`,
        recorded: Boolean(stamped?.ref && stamped.commit),
        ...(stamped?.url && { repository: stamped.url }),
        ...(stamped?.ref && { ref: stamped.ref }),
        ...(stamped?.commit && { commit: stamped.commit }),
      },
      ...surveyApp(where, index),
    })
  }

  // A template copied once is read where its stamp says it landed, as a pulled app is.
  for (const [name, stamped] of Object.entries(stamp.templates ?? {})) {
    if (typeof stamped?.path !== 'string') continue
    const where = path.join(dir, stamped.path)
    // A stamp may not point outside the project it sits in, and a template is a folder of its own:
    // a path of "" or "." is the whole project, and reading it would call every file the project's own.
    const inside = path.relative(dir, where)
    if (inside === '' || inside.startsWith('..')) {
      console.error(
        `  ${name}: the stamp's path ${JSON.stringify(stamped.path)} is not a folder of its own, skipped`,
      )
      continue
    }
    if (!fs.existsSync(where)) continue
    // Pulled over the copied folder: already read above.
    if (findings.some((f) => f.app === name && path.join(dir, f.path!) === where)) continue
    const index = from.indexOf(name)
    if (index.newest.size === 0) continue // not an app of ours
    findings.push({
      app: name,
      copied: 'template',
      path: stamped.path,
      ...(stamped.commit && { commit: stamped.commit }),
      ...(stamped.cliVersion && { cliVersion: stamped.cliVersion }),
      source: {
        copy: `template:${name}`,
        recorded: Boolean(stamped.commit),
        ...(stamped.commit && { commit: stamped.commit }),
        ...(stamped.cliVersion && { cliVersion: stamped.cliVersion }),
      },
      ...surveyApp(where, index, { uncopied: isUncopied }),
    })
  }
  return findings
}

/** The material of the vendored apps, per app and package: a consumer's edits and its own files. */
export function appCases(
  surveys: { id: unknown; apps?: AppFinding[] }[],
): { app: string; package: string; consumers: number; implementations: unknown[] }[] {
  const grouped = new Map<string, { consumer: unknown; edited: string[]; own: string[] }[]>()
  for (const survey of surveys) {
    for (const finding of survey.apps ?? []) {
      const byPackage = new Map<string, { edited: string[]; own: string[] }>()
      const put = (file: string, kind: 'edited' | 'own') => {
        // A template is one app's files in a folder of the project's own: its top folders are not packages.
        const name = finding.copied === 'template' ? '(root)' : appPackageOf(file)
        if (!byPackage.has(name)) byPackage.set(name, { edited: [], own: [] })
        byPackage.get(name)![kind].push(file)
      }
      for (const file of finding.edited) put(file, 'edited')
      for (const file of finding.own) put(file, 'own')
      for (const [name, files] of byPackage) {
        const key = `${finding.app}\0${name}`
        if (!grouped.has(key)) grouped.set(key, [])
        grouped.get(key)!.push({ consumer: survey.id, ...files })
      }
    }
  }
  return [...grouped]
    .map(([key, implementations]) => {
      const [app, name] = key.split('\0')
      return { app: app!, package: name!, consumers: implementations.length, implementations }
    })
    .toSorted((a, b) => b.consumers - a.consumers || a.package.localeCompare(b.package))
}

function surveyEnvironments(dir: string): Record<string, string[]> {
  const base = path.join(dir, 'packages/infra/environments')
  if (!fs.existsSync(base)) return {}
  const envs: Record<string, string[]> = {}
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    envs[entry.name] = fs
      .readdirSync(path.join(base, entry.name))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => f.replace(/\.ts$/, ''))
  }
  return envs
}

function main() {
  const registry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, COMMITTED), 'utf8'))
  const unlisted: Consumer[] = fs.existsSync(PRIVATE)
    ? JSON.parse(fs.readFileSync(PRIVATE, 'utf8')).consumers
    : []
  const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const consumers = allConsumers(registry.consumers, unlisted).filter(
    (c) => c.tier !== 'self' && (only.length === 0 || only.includes(c.id)),
  )
  if (consumers.length === 0) {
    const privately = fs.existsSync(PRIVATE) ? `lists ${unlisted.length}` : 'does not exist'
    console.error(
      only.length > 0
        ? `no registered consumer is named ${only.join(' or ')}`
        : `no consumer to survey: ${COMMITTED} lists ${registry.consumers.length} and ${path.relative(REPO_ROOT, PRIVATE)} ${privately}`,
    )
    process.exit(1)
  }

  fs.mkdirSync(WORK, { recursive: true })
  console.error('indexing template history…')
  const index = buildAncestorIndex()
  const shipped = shippedModules()
  const ours = workflowLines()
  const apps = appSources()

  const rollup: Record<string, unknown>[] = []
  for (const c of consumers) {
    console.error(`surveying ${c.id}…`)
    let survey: Record<string, unknown>
    try {
      const { checkout, dir, ref } = fetchConsumer(c)
      // Paths are reported from the checkout root, where the skill and the cases resolve them.
      const modules = surveyModules(dir, index, shipped).map((m) => ({
        ...m,
        path: path.posix.join(c.root ?? '', m.path),
      }))
      const held = surveyApps(dir, REPO_ROOT, apps)
      survey = {
        id: c.id,
        repo: c.repo,
        root: c.root,
        mode: c.mode,
        tier: c.tier,
        ref,
        surveyedAt: new Date().toISOString(),
        environments: surveyEnvironments(dir),
        modules,
        apps: held,
        sources: sourcesOf(dir, held),
        escapeHatches: findEscapeHatches(readTextFiles(checkout, hatchDirs(c.root)), ours),
      }
    } catch (err) {
      const error = String(err instanceof Error ? err.message : err)
      // A consumer that cannot be read today keeps the last survey that could read it,
      // marked with why: an unreachable repo otherwise drops out of every case it is
      // evidence for, and the run still prints its totals as if nothing happened.
      const last = lastGoodSurvey(c.id)
      survey = last ? { ...last, fetchError: error } : { id: c.id, error }
      console.error(
        last
          ? `  ${c.id}: unreadable, kept the survey of ${String(last.surveyedAt).slice(0, 10)} (${error})`
          : `  ${c.id}: unreadable, no earlier survey to keep (${error})`,
      )
    }
    fs.writeFileSync(path.join(WORK, `${c.id}.json`), `${JSON.stringify(survey, null, 2)}\n`)
    rollup.push(survey)
  }

  // Group the material by module name — the deliverable is per module, not per repo.
  const byModule: Record<string, unknown[]> = {}
  for (const s of rollup) {
    for (const m of (s.modules as ModuleFinding[] | undefined) ?? []) {
      if (m.verdict === 'current' || m.verdict === 'stale') continue
      ;(byModule[m.name] ??= []).push({ consumer: s.id, ...m })
    }
  }
  const cases = Object.entries(byModule)
    .map(([name, impls]) => ({
      module: name,
      kind: shipped.has(name) ? 'upgrade' : index[name] ? 'deleted-upstream' : 'new',
      consumers: impls.length,
      implementations: impls,
    }))
    .toSorted((a, b) => b.consumers - a.consumers)

  const vendored = rollup.flatMap((s) => (s.apps as AppFinding[] | undefined) ?? [])
  const ofApps = appCases(rollup as { id: unknown; apps?: AppFinding[] }[])
  // Every copy read, and the ones that say nothing about the revision they came from.
  const sources = rollup.flatMap((s) =>
    ((s.sources as SourceRecord[] | undefined) ?? []).map((r) => ({ consumer: s.id, ...r })),
  )
  const unrecorded = sources
    .filter((r) => !r.recorded)
    .map((r) => ({ consumer: r.consumer, copy: r.copy }))
  fs.writeFileSync(
    path.join(WORK, 'index.json'),
    `${JSON.stringify({ cases, appCases: ofApps, copies: { read: sources.length, unrecorded } }, null, 2)}\n`,
  )

  const all = rollup.flatMap((s) => (s.modules as ModuleFinding[]) ?? [])
  const count = (v: Verdict) => all.filter((m) => m.verdict === v).length
  console.error(
    `\n${all.length} consumer modules: ${count('current')} current, ${count('stale')} stale, ` +
      `${count('divergent')} divergent, ${count('novel')} novel`,
  )
  const copies = (v: AppFinding['verdict']) => vendored.filter((a) => a.verdict === v).length
  console.error(
    `${vendored.length} vendored app copies: ${copies('current')} current, ${copies('stale')} stale, ${copies('edited')} edited`,
  )
  console.error(
    `${sources.length} copies read, ${unrecorded.length} record no source revision` +
      (unrecorded.length > 0
        ? `: ${unrecorded.map((r) => `${r.consumer} ${r.copy}`).join(', ')}`
        : ''),
  )
  console.error(
    `${cases.length} cases, ${ofApps.length} app cases → ${path.relative(REPO_ROOT, WORK)}/index.json`,
  )
}

if (import.meta.main) main()
