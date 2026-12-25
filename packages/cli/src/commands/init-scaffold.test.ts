import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * What `zbc init` and `zbc add` write into a consumer's repository.
 *
 * Two promises are held here. A new project starts with the domain-docs
 * pattern (a CLAUDE.md section and docs/agents/domain.md), and nothing zbc
 * writes into it carries an em dash: a consumer that forbids them gets one
 * back on every scaffold it cannot strip without making the next `zbc update`
 * read the file as edited (#245 rewrote the engine and the modules for this).
 */

const CLI = path.resolve(import.meta.dir, '../index.ts')
const TEMPLATES = path.resolve(import.meta.dir, '../../templates')
const EM_DASH = String.fromCharCode(0x2014)

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
})

function tmpdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function init(cwd: string, args: string[] = []): string {
  const res = spawnSync('bun', [CLI, 'init', 'testproj', ...args], { cwd, encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`zbc init failed:\n${res.stdout}\n${res.stderr}`)
  return res.stdout
}

function filesUnder(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function withEmDash(files: string[], root: string): string[] {
  return files
    .filter((f) => !/\.(png|jpg|jpeg|gif|webp|ico|woff2?|pdf)$/i.test(f))
    .filter((f) => fs.readFileSync(f, 'utf8').includes(EM_DASH))
    .map((f) => path.relative(root, f))
}

/**
 * App templates `zbc add` copies that still carry em dashes. Each is a large,
 * actively developed codebase of its own, so rewriting its comments belongs in
 * a change of its own; this list may only shrink.
 */
const EXEMPT_APPS = ['walgit']

describe('what zbc init scaffolds', () => {
  test('a new project starts with the domain-docs pattern', () => {
    const dir = tmpdir('zbc-scaffold-')
    init(dir)
    const claude = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')
    expect(claude).toContain('## Domain docs')
    expect(claude).toContain('docs/agents/domain.md')
    expect(claude).toContain('CONTEXT.md')
    const domain = fs.readFileSync(path.join(dir, 'docs/agents/domain.md'), 'utf8')
    expect(domain).toContain('`CONTEXT.md` and `CONTEXT-MAP.md` are the names here')
    expect(domain).toContain('docs/adr/')
    // Created when the first term or decision appears, never up front.
    expect(fs.existsSync(path.join(dir, 'CONTEXT.md'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'docs/adr'))).toBe(false)
  })

  test('a repository that already has its own docs/agents/domain.md keeps it', () => {
    const dir = tmpdir('zbc-scaffold-')
    fs.mkdirSync(path.join(dir, 'docs/agents'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'docs/agents/domain.md'), "the host's own\n")
    init(dir)
    expect(fs.readFileSync(path.join(dir, 'docs/agents/domain.md'), 'utf8')).toBe(
      "the host's own\n",
    )
  })

  test('nothing it writes carries an em dash', () => {
    const dir = tmpdir('zbc-scaffold-')
    init(dir, ['--ci', 'github'])
    expect(withEmDash(filesUnder(dir), dir)).toEqual([])
  })
})

describe('what the templates carry', () => {
  test('no template zbc init or zbc add copies contains an em dash', () => {
    const files = filesUnder(TEMPLATES).filter((f) => {
      const rel = path.relative(TEMPLATES, f)
      // The fingerprints `zbc update` reads are not copied anywhere.
      if (rel === 'history.json') return false
      const [top, app] = rel.split(path.sep)
      return !(top === 'apps' && EXEMPT_APPS.includes(app ?? ''))
    })
    expect(withEmDash(files, TEMPLATES)).toEqual([])
  })
})

test('--no-sops writes no .sops.yaml, and no next step points at one', () => {
  const cwd = tmpdir('zbc-init-no-sops-')

  const said = init(cwd, ['--no-sops'])

  expect(fs.existsSync(path.join(cwd, '.sops.yaml'))).toBe(false)
  expect(fs.existsSync(path.join(cwd, 'zbc.config.ts'))).toBe(true)
  expect(said).not.toContain('.sops.yaml')
  expect(said).toContain('2. bunx @zabaca/zbc add turso')
})

/** Whether git would leave `file` out of a commit in `cwd`. */
function ignores(cwd: string, file: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', '--no-index', file], { cwd }).status === 0
}

function expectDevVarsIgnored(cwd: string): void {
  spawnSync('git', ['init', '-q'], { cwd })
  expect(ignores(cwd, '.dev.vars')).toBe(true)
  expect(ignores(cwd, 'packages/web/.dev.vars')).toBe(true)
  expect(ignores(cwd, 'packages/web/.dev.vars.production')).toBe(true)
  expect(ignores(cwd, 'packages/web/.dev.vars.example')).toBe(false)
}

describe("wrangler's local secrets", () => {
  test('a new project keeps them out of git, and commits the example', () => {
    const cwd = tmpdir('zbc-init-dev-vars-')
    init(cwd)
    expectDevVarsIgnored(cwd)
  })

  test('a .gitignore that was there gets the lines, once, and init says so', () => {
    const cwd = tmpdir('zbc-init-dev-vars-')
    // No newline at its end: the last line must survive.
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'node_modules\n.dev.vars')
    const read = () => fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8')

    expect(init(cwd)).toContain('add .dev.vars* and !.dev.vars.example to .gitignore')
    expect(read()).toBe('node_modules\n.dev.vars\n.dev.vars*\n!.dev.vars.example\n')
    expectDevVarsIgnored(cwd)

    expect(init(cwd)).not.toContain('to .gitignore')
    expect(read()).toBe('node_modules\n.dev.vars\n.dev.vars*\n!.dev.vars.example\n')
  })
})
