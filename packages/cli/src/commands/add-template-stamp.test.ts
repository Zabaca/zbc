import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import pkg from '../../package.json' with { type: 'json' }

/**
 * An app template is copied into a project once, and from then on the copy is
 * the project's own to change (ADR-0025). `zbc add` records where it came
 * from, so a later reader can tell the project's changes from an older copy of
 * ours. These spawn the real CLI into a throwaway project and read what lands.
 */

const CLI = path.resolve(import.meta.dir, '../index.ts')
const STAMP = '.zbc-vendor.json'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
})

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-add-template-'))
  roots.push(dir)
  fs.writeFileSync(
    path.join(dir, 'zbc.config.ts'),
    "export default { project: 'p', environments: ['production'] }\n",
  )
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, workspaces: ['packages/*'] }),
  )
  fs.mkdirSync(path.join(dir, 'packages/infra'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'packages/infra/package.json'),
    '{"name":"@p/infra","version":"0.0.0"}\n',
  )
  return dir
}

function zbc(cwd: string, args: string[]): { status: number; out: string } {
  const res = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8' })
  return { status: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` }
}

const stamp = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, STAMP), 'utf8'))

test('an app template copied once records the CLI that copied it and where it landed', () => {
  const dir = project()
  const res = zbc(dir, ['add', 'key-broker', '--no-prompt'])
  expect(res.status).toBe(0)
  expect(fs.existsSync(path.join(dir, 'packages/key-broker/package.json'))).toBe(true)

  const recorded = stamp(dir).templates['key-broker']
  expect(recorded.cliVersion).toBe(pkg.version)
  expect(recorded.path).toBe('packages/key-broker')
  expect(recorded.copiedAt).toBeString()
  // The commit is the CLI's to know: a checkout with edits to its templates, as this one may be, names none.
  if ('commit' in recorded) expect(recorded.commit).toMatch(/^[0-9a-f]{40}$/)
})

test('a second add finds the copy there and leaves its record alone', () => {
  const dir = project()
  expect(zbc(dir, ['add', 'key-broker', '--no-prompt']).status).toBe(0)
  const first = fs.readFileSync(path.join(dir, STAMP), 'utf8')
  const res = zbc(dir, ['add', 'key-broker', '--no-prompt'])
  expect(res.status).toBe(0)
  expect(res.out).toContain('already scaffolded')
  expect(fs.readFileSync(path.join(dir, STAMP), 'utf8')).toBe(first)
})

test("the engine's own stamp is kept when a template is added after it", () => {
  const dir = project()
  fs.writeFileSync(
    path.join(dir, STAMP),
    `${JSON.stringify({ mode: 'copy', cliVersion: '0.30.0', vendoredAt: '2026-12-01T00:00:00.000Z' }, null, 2)}\n`,
  )
  expect(zbc(dir, ['add', 'key-broker', '--no-prompt']).status).toBe(0)
  expect(stamp(dir)).toMatchObject({
    mode: 'copy',
    cliVersion: '0.30.0',
    vendoredAt: '2026-12-01T00:00:00.000Z',
    templates: { 'key-broker': { path: 'packages/key-broker' } },
  })
})

test('a stamp that cannot be read does not stop the add, and is not written over', () => {
  const dir = project()
  fs.writeFileSync(path.join(dir, STAMP), '{not json')
  const res = zbc(dir, ['add', 'key-broker', '--no-prompt'])
  expect(res.status).toBe(0)
  expect(res.out).toContain(`not recorded in ${STAMP}`)
  expect(fs.existsSync(path.join(dir, 'packages/key-broker/package.json'))).toBe(true)
  expect(fs.readFileSync(path.join(dir, STAMP), 'utf8')).toBe('{not json')
})

test('a built-in module adds no template record: a module is the engine, which the engine stamp covers', () => {
  const dir = project()
  expect(zbc(dir, ['add', 'cloudflare-api', '--no-prompt']).status).toBe(0)
  expect(fs.existsSync(path.join(dir, STAMP))).toBe(false)
})

test("a template's bunfig, held without its extension so a pack keeps it, lands with it", () => {
  const dir = project()
  expect(zbc(dir, ['add', 'warehouse', '--no-prompt']).status).toBe(0)
  expect(fs.readFileSync(path.join(dir, 'packages/warehouse/bunfig.toml'), 'utf8')).toContain(
    'preload',
  )
  expect(fs.existsSync(path.join(dir, 'packages/warehouse/bunfig'))).toBe(false)
}, 240_000)
