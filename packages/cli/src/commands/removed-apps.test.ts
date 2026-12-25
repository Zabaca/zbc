import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { REMOVED_APPS } from '../utils/removed-apps'

/**
 * The warehouse template left zbc. Asking for it says where the job went and
 * writes nothing; a project that added it keeps its copy. These spawn the real
 * CLI into a throwaway project.
 */

const CLI = path.resolve(import.meta.dir, '../index.ts')
const LINE = REMOVED_APPS.warehouse!.line

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
})

function write(dir: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`)
  return res.stdout
}

/** A committed project, with these files beside the ones every project has. */
function project(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-removed-'))
  roots.push(dir)
  write(dir, 'zbc.config.ts', "export default { project: 'p', environments: ['production'] }\n")
  write(dir, 'package.json', '{"name":"p","private":true,"workspaces":["packages/*"]}\n')
  write(dir, 'packages/infra/package.json', '{"name":"@p/infra","version":"0.0.0"}\n')
  for (const [file, content] of Object.entries(files)) write(dir, file, content)
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'start'])
  return dir
}

function zbc(cwd: string, args: string[]): { status: number; out: string } {
  const res = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8' })
  return { status: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` }
}

const COPY = {
  'packages/warehouse/package.json': '{"name":"@zbc/warehouse","private":true}\n',
  'packages/warehouse/worker/index.ts': '// the project changed this\n',
}

test('`zbc add warehouse` says it is gone, names croft and changes nothing', () => {
  const dir = project()
  const res = zbc(dir, ['add', 'warehouse'])
  expect(res.status).toBe(1)
  expect(res.out.trim()).toBe(LINE)
  expect(LINE).toContain('https://github.com/Zabaca/croft')
  expect(git(dir, ['status', '--porcelain'])).toBe('')
})

test('`zbc add --list` no longer has the warehouse', () => {
  const res = zbc(project(), ['add', '--list'])
  expect(res.status).toBe(0)
  expect(res.out).toContain('secret-relay')
  expect(res.out).not.toMatch(/^warehouse\s/m)
})

test.each([
  ['with no stamp', {}],
  [
    'recorded in the stamp',
    {
      '.zbc-vendor.json': `${JSON.stringify({
        mode: 'copy',
        cliVersion: '0.30.0',
        vendoredAt: '',
        templates: { warehouse: { cliVersion: '0.30.0', path: 'packages/warehouse' } },
      })}\n`,
    },
  ],
])('`zbc update` leaves a copy added before (%s) alone and says the line', (_, stamp) => {
  const dir = project({ ...COPY, ...stamp })
  const res = zbc(dir, ['update'])
  expect(res.status).toBe(0)
  expect(res.out.split('\n')).toContain(LINE)
  expect(git(dir, ['status', '--porcelain', '--', 'packages/warehouse'])).toBe('')
})

test("`zbc update` says nothing about a warehouse package of the project's own", () => {
  const dir = project({ 'packages/warehouse/package.json': '{"name":"@p/warehouse"}\n' })
  const res = zbc(dir, ['update'])
  expect(res.status).toBe(0)
  expect(res.out).not.toContain(LINE)
})
