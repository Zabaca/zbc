import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * `zbc add <unknown>` tells the caller what it could have asked for, and that
 * sentence is the only place the built-in registry is enumerated for a human.
 *
 * It was a hand-written literal, and it went stale the first time modules were
 * added to `templates/infra/modules/` — the four host primitives contributed
 * contributed later resolved perfectly well and were named nowhere, so
 * the only way to discover them was to already know they existed. Every other
 * "Available:" in this CLI computes its list (`apply.ts`, `destroy.ts`,
 * `engine/resolve.ts` all join a live array); this one is now the same shape,
 * and this file is what stops it drifting back.
 *
 * The census is walked here with `readdirSync`, where the implementation globs
 * through `Bun.file(...).exists()`. Two different mechanisms on purpose: a test
 * that recomputed the implementation would agree with it while both were wrong.
 */

import { oneLine } from './add'

const CLI = path.resolve(import.meta.dir, '../index.ts')
const MODULES = path.resolve(import.meta.dir, '../../templates/infra/modules')
const APPS = path.resolve(import.meta.dir, '../../templates/apps')

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
})

/** Directories holding a registry.json — what `zbc add` can actually resolve. */
function census(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'registry.json')))
    .map((e) => e.name)
    .toSorted()
}

/** The smallest tree `zbc add` will get as far as resolution in. */
function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-add-registry-'))
  roots.push(dir)
  fs.writeFileSync(
    path.join(dir, 'zbc.config.ts'),
    "export default { project: 'p', environments: ['production'] }\n",
  )
  fs.mkdirSync(path.join(dir, 'packages/infra'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'packages/infra/package.json'), '{"name":"@p/infra"}\n')
  return dir
}

/** citty wraps and colours its error line, so flatten before matching — a
 *  line-oriented match cannot see a claim that wrapped. */
function addUnknown(): string {
  const res = spawnSync('bun', [CLI, 'add', 'no-such-module', '--no-prompt'], {
    cwd: project(),
    encoding: 'utf8',
  })
  expect(res.status).not.toBe(0)
  return `${res.stdout}\n${res.stderr}`.replace(/\s+/g, ' ')
}

test('the built-in registry census is non-empty and holds the promoted host primitives', () => {
  const modules = census(MODULES)
  const apps = census(APPS)
  // Floors, because every assertion below is vacuously true against an empty
  // walk — a mistyped MODULES would otherwise pass silently.
  expect(modules.length).toBeGreaterThanOrEqual(12)
  expect(apps.length).toBeGreaterThanOrEqual(2)
  // Named rather than counted: the group this file exists because of.
  expect(modules).toContain('host-dir')
  expect(modules).toContain('host-exec')
  expect(modules).toContain('host-symlink')
  expect(modules).toContain('systemd-mask')
})

test('`zbc add <unknown>` names every module and app it could have resolved', () => {
  const expected = [...census(MODULES), ...census(APPS)].toSorted()
  // Narrowed rather than asserted: `?.[1]` is `string | undefined`, and calling
  // `.split` on it straight away both fails the typecheck and — when the CLI
  // ever stops printing the list — reports a TypeError instead of the fact that
  // there was no list to compare.
  const available = addUnknown().match(/Available: ([^.]+)\./)?.[1]
  if (available === undefined) {
    throw new Error('`zbc add <unknown>` printed no "Available: …" list to compare against')
  }
  const listed = available
    .split(',')
    .map((s) => s.trim())
    .toSorted()

  // Set equality, not substring containment: "cloudflare" is a prefix of
  // "cloudflare-token", so a `toContain` sweep passes on a list missing the
  // short name entirely.
  expect(listed).toEqual(expected)
})

/** `zbc add --list`, run in `cwd`. */
function addList(cwd: string): { status: number | null; lines: string[]; stderr: string } {
  const res = spawnSync('bun', [CLI, 'add', '--list'], { cwd, encoding: 'utf8' })
  return {
    status: res.status,
    lines: res.stdout.split('\n').filter((l) => l !== ''),
    stderr: res.stderr,
  }
}

/** The name, kind and description columns of a `--list` line. */
function columns(line: string): { name: string; kind: string; description: string } {
  const m = line.match(/^(\S+)\s+(module|app|library)\s+(.+)$/)
  if (!m) throw new Error(`not a list line: ${line}`)
  return { name: m[1]!, kind: m[2]!, description: m[3]! }
}

test('`zbc add --list` offers every name `zbc add <name>` resolves, plus the vendored apps', () => {
  const { status, lines } = addList(project())
  expect(status).toBe(0)

  const listed = lines.map((l) => columns(l).name).toSorted()
  expect(listed).toEqual([...census(MODULES), ...census(APPS), 'space', 'walgit'].toSorted())
})

test('`zbc add --list` gives each entry its kind and one line from its registry.json', () => {
  const { lines } = addList(project())
  for (const line of lines) {
    const { name, kind, description } = columns(line)
    expect(description.length).toBeGreaterThan(0)
    expect(description.length).toBeLessThanOrEqual(90)

    if (name === 'space' || name === 'walgit') {
      expect(kind).toBe('app')
      continue
    }
    const dir = fs.existsSync(path.join(MODULES, name, 'registry.json'))
      ? path.join(MODULES, name)
      : path.join(APPS, name)
    const registry = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8')) as {
      kind?: string
      description?: string
    }
    expect(kind).toBe(registry.kind ?? 'module')
    // The line is the front of the manifest's own description, not a second text.
    const front = description.replace(/…$/, '')
    expect((registry.description ?? '').replace(/\s+/g, ' ')).toStartWith(front)
  }
})

test('`zbc add --list` works outside a project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-add-list-bare-'))
  roots.push(dir)
  const { status, lines } = addList(dir)
  expect(status).toBe(0)
  expect(lines.map((l) => columns(l).name)).toContain('cloudflare')
})

test('`zbc add --list` in a vendored project also offers what vendor/zbc ships', () => {
  const dir = project()
  fs.mkdirSync(path.join(dir, 'vendor/zbc/src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'vendor/zbc/src/define-module.ts'), '')
  fs.mkdirSync(path.join(dir, 'vendor/zbc/modules/only-vendored'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'vendor/zbc/modules/only-vendored/registry.json'),
    JSON.stringify({ name: 'only-vendored', description: 'Shipped by the vendored copy alone.' }),
  )

  const { lines } = addList(dir)
  const entry = lines.map(columns).find((e) => e.name === 'only-vendored')
  expect(entry).toEqual({
    name: 'only-vendored',
    kind: 'module',
    description: 'Shipped by the vendored copy alone.',
  })
})

test('`zbc add` with neither a name nor --list points at --list', () => {
  const res = spawnSync('bun', [CLI, 'add'], { cwd: project(), encoding: 'utf8' })
  expect(res.status).not.toBe(0)
  expect(res.stderr).toContain('zbc add --list')
})

test('a description is cut to its first sentence, then to one line', () => {
  expect(oneLine('First sentence. Second sentence.')).toBe('First sentence.')
  expect(oneLine('No full stop at all')).toBe('No full stop at all')
  expect(oneLine('  spread\n  over   lines. More. ')).toBe('spread over lines.')
  expect(oneLine(undefined)).toBe('(no description)')
  const long = oneLine(`${'word '.repeat(60)}end.`)
  expect(long.length).toBeLessThanOrEqual(90)
  expect(long.endsWith('…')).toBe(true)
})
