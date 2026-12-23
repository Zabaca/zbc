import { execSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { expect } from 'bun:test'

/**
 * A project and a stand-in for zbc-core, both local git repositories, with the
 * CLI run against them as a project runs it.
 */

export const CLI = path.resolve(import.meta.dir, '../index.ts')
export const TEMPLATES = path.resolve(import.meta.dir, '../../templates/infra')
const OXFMT = path.resolve(import.meta.dir, '../../../../node_modules/.bin/oxfmt')

const roots: string[] = []
/** Every test file that makes repositories here calls this from its own `afterEach`. */
export function removeRepos(): void {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
}

export function sh(cwd: string, cmd: string): string {
  return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function tmpdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

export function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), content)
}

export const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8')

export function commit(cwd: string, message: string): void {
  sh(cwd, 'git add -A')
  execSync('git commit -q --allow-empty -F -', { cwd, input: message })
}

export function makeRepo(prefix: string): string {
  const dir = tmpdir(prefix)
  sh(dir, 'git init -q -b main && git config user.email t@t && git config user.name t')
  commit(dir, 'init')
  return dir
}

/** The content of a file as a formatter set up unlike ours leaves it. */
export function reformatted(content: string, name = 'file.ts'): string {
  const dir = tmpdir('format-')
  write(dir, '.oxfmtrc.json', '{ "semi": true, "singleQuote": false, "printWidth": 40 }\n')
  write(dir, name, content)
  sh(dir, `${JSON.stringify(OXFMT)} -c .oxfmtrc.json ${name}`)
  return read(dir, name)
}

/** A module file with room between two lines, so edits to each merge or conflict apart. */
export const moduleAt = (top: string, bottom = 'base') =>
  `export const top = '${top}'\n\n\n\n\n\n\n\nexport const bottom = '${bottom}'\n`
export const MODULE = 'modules/thing/index.ts'
export const VENDORED = `vendor/zbc/${MODULE}`

export function release(core: string, content: string): void {
  write(core, MODULE, content)
  commit(core, 'release')
}

export function makeCore(): string {
  const core = makeRepo('core-')
  write(core, 'src/define-module.ts', 'export const defineModule = 1\n')
  release(core, moduleAt('one'))
  return core
}

export function zbc(cwd: string, args: string[]): { status: number; out: string } {
  const res = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8' })
  return { status: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` }
}

export const update = (consumer: string, core: string) =>
  zbc(consumer, ['update', '--core-url', core, '--core-ref', 'main'])

export function consumerOf(core: string): string {
  const consumer = makeRepo('consumer-')
  const res = zbc(consumer, [
    'init',
    'testproj',
    '--subtree',
    '--core-url',
    core,
    '--core-ref',
    'main',
  ])
  expect(res.status).toBe(0)
  commit(consumer, 'scaffold')
  return consumer
}

export const head = (cwd: string) => sh(cwd, 'git rev-parse HEAD').trim()
export const clean = (cwd: string) => sh(cwd, 'git status --porcelain')

/**
 * What a squash-merged pull request leaves: the same files in one commit on one
 * line of history. GitHub puts the branch's messages in it, or does not.
 */
export function squashEverything(consumer: string, keepTrailers: boolean): void {
  const messages = sh(consumer, 'git log --format=%B')
  sh(consumer, 'git checkout -q --orphan squashed')
  commit(consumer, keepTrailers ? `zbc (#1)\n\n${messages}` : 'zbc (#1)')
  sh(consumer, 'git branch -qD main && git branch -qm main')
}
