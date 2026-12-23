#!/usr/bin/env bun
/**
 * Writes packages/cli/templates/history.json: the fingerprints of every revision
 * of every file the engine `src/` and each built-in module have ever held.
 * `zbc update` reads it in a copy-mode project to tell our own old code, which
 * it may replace, from a file the consumer wrote or edited, which it may not.
 *
 *   bun scripts/template-history.ts          # add what is missing
 *   bun scripts/template-history.ts --check  # exit 1 if a template file is not listed
 *
 * The list only grows: what is already in the file stays, the files in the
 * working tree are added, and so is every blob git history holds for them. A
 * shallow clone has little history to add and loses nothing by it, which is why
 * the check that runs in CI asks only that today's files are listed.
 */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  exactPrint,
  shapePrint,
  type TemplateHistory,
} from '../packages/cli/src/utils/template-history'

const REPO_ROOT = path.resolve(import.meta.dir, '..')
const TEMPLATES = 'packages/cli/templates'
const OUT = path.join(REPO_ROOT, TEMPLATES, 'history.json')

/** Everywhere the engine and the modules have lived; they settled under templates/ in d82840f. */
const SRC_HOMES = [`${TEMPLATES}/infra/src`, 'packages/infra/src']
const MODULE_HOMES = [
  `${TEMPLATES}/infra/modules`,
  'packages/cli/modules',
  'packages/infra/modules',
]

/** `src`, a module's name, or undefined for a path that is neither (or a test, which is never copied). */
export function unitOf(file: string): string | undefined {
  if (file.endsWith('.test.ts') || file.includes('/node_modules/')) return undefined
  for (const home of SRC_HOMES) if (file.startsWith(`${home}/`)) return 'src'
  for (const home of MODULE_HOMES) {
    if (!file.startsWith(`${home}/`)) continue
    const [name, ...rest] = file.slice(home.length + 1).split('/')
    return rest.length > 0 ? `module:${name}` : undefined
  }
  return undefined
}

function git(args: string[], input?: string): Buffer {
  const r = spawnSync('git', args, { cwd: REPO_ROOT, input, maxBuffer: 1024 * 1024 * 1024 })
  if (r.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr?.toString().trim()}`)
  return r.stdout
}

/**
 * Every (unit, file name, blob) the homes have held in any commit reachable from
 * HEAD: by blob, each `unit:extension` it was held as, the extension saying how
 * it is read.
 */
function historicalBlobs(): Map<string, Set<string>> {
  const homes = [...SRC_HOMES, ...MODULE_HOMES]
  const commits = git(['rev-list', '--full-history', 'HEAD', '--', ...homes])
    .toString()
    .split('\n')
    .filter(Boolean)
  const blobs = new Map<string, Set<string>>()
  for (const commit of commits) {
    const tree = git(['ls-tree', '-r', commit, '--', ...homes]).toString()
    for (const line of tree.split('\n')) {
      const [, sha, file] = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/) ?? []
      if (!sha || !file) continue
      const unit = unitOf(file)
      if (!unit) continue
      let units = blobs.get(sha)
      if (!units) blobs.set(sha, (units = new Set()))
      units.add(`${unit}\n${file}`)
    }
  }
  return blobs
}

/** `git cat-file --batch` over many blobs at once. */
function readBlobs(shas: string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (shas.length === 0) return out
  const buf = git(['cat-file', '--batch'], `${shas.join('\n')}\n`)
  let at = 0
  while (at < buf.length) {
    const eol = buf.indexOf(0x0a, at)
    const [sha = '', , size = '0'] = buf.subarray(at, eol).toString().split(' ')
    const start = eol + 1
    const end = start + Number(size)
    out.set(sha, buf.subarray(start, end).toString('utf8'))
    at = end + 1
  }
  return out
}

function walk(dir: string, base = ''): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const rel = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walk(dir, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/** Per `exact` or `shape` and unit: `exact src`, `shape module:d1`. */
type Found = Map<string, Set<string>>

function add(into: Found, key: string, print: string): void {
  let prints = into.get(key)
  if (!prints) into.set(key, (prints = new Set()))
  prints.add(print)
}

function record(into: Found, unit: string, file: string, content: string): void {
  add(into, `exact ${unit}`, exactPrint(content))
  const shape = shapePrint(content, file)
  if (shape !== null) add(into, `shape ${unit}`, shape)
}

/** The fingerprints of what the working tree ships today. */
export function currentFingerprints(repoRoot = REPO_ROOT): Found {
  const found: Found = new Map()
  const infra = path.join(repoRoot, TEMPLATES, 'infra')
  for (const sub of ['src', 'modules']) {
    for (const rel of walk(path.join(infra, sub))) {
      const unit = unitOf(`${TEMPLATES}/infra/${sub}/${rel}`)
      if (unit) record(found, unit, rel, fs.readFileSync(path.join(infra, sub, rel), 'utf8'))
    }
  }
  return found
}

function readExisting(): Found {
  const found: Found = new Map()
  if (!fs.existsSync(OUT)) return found
  const parsed = JSON.parse(fs.readFileSync(OUT, 'utf8')) as TemplateHistory
  const units = { src: parsed.src, ...parsed.modules }
  for (const [name, prints] of Object.entries(units)) {
    const unit = name === 'src' ? 'src' : `module:${name}`
    for (const print of prints.exact) add(found, `exact ${unit}`, print)
    for (const print of prints.shape) add(found, `shape ${unit}`, print)
  }
  return found
}

function merge(into: Found, from: Found): void {
  for (const [key, prints] of from) for (const print of prints) add(into, key, print)
}

function main() {
  const known = readExisting()
  const current = currentFingerprints()

  if (process.argv.includes('--check')) {
    const missing = [...current].filter(([unit, prints]) =>
      [...prints].some((print) => !known.get(unit)?.has(print)),
    )
    if (missing.length === 0) return
    console.error(
      `templates/history.json does not list today's ${missing.map(([u]) => u).join(', ')}.\n` +
        'Run: bun scripts/template-history.ts',
    )
    process.exit(1)
  }

  merge(known, current)
  const blobs = historicalBlobs()
  const contents = readBlobs([...blobs.keys()])
  for (const [sha, held] of blobs) {
    for (const entry of held) {
      const [unit = '', file = ''] = entry.split('\n')
      record(known, unit, file, contents.get(sha) ?? '')
    }
  }

  const prints = (unit: string) => ({
    exact: [...(known.get(`exact ${unit}`) ?? [])].toSorted(),
    shape: [...(known.get(`shape ${unit}`) ?? [])].toSorted(),
  })
  const history: TemplateHistory = { src: prints('src'), modules: {} }
  const modules = [...known.keys()].filter((key) => key.startsWith('exact module:'))
  for (const key of modules.toSorted()) {
    const unit = key.slice('exact '.length)
    history.modules[unit.slice('module:'.length)] = prints(unit)
  }
  fs.writeFileSync(OUT, `${JSON.stringify(history)}\n`)
  console.error(
    `${[...known.values()].reduce((n, p) => n + p.size, 0)} fingerprints of the engine and ${modules.length} modules → ${path.relative(REPO_ROOT, OUT)}`,
  )
}

if (import.meta.main) main()
