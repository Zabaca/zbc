import { afterEach, describe, expect, test } from 'bun:test'
import * as path from 'node:path'
import { cleanupProjects, makeProject } from '../commands/fixtures'
import { oldBunWarning } from './bun-version'

/** The one line said where a command may hang on the Bun it runs on. */

afterEach(cleanupProjects)

/** The CLI's two streams as they come. */
async function streams(cwd: string, ...args: string[]) {
  const cli = path.join(import.meta.dir, '../index.ts')
  const proc = Bun.spawn(['bun', cli, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr }
}

describe('an old Bun', () => {
  test('is said by the commands that start other programs', () => {
    for (const args of [
      ['apply', 'production'],
      ['destroy', 'production'],
      ['plan', 'production'],
      ['secret', 'set'],
    ]) {
      expect(oldBunWarning(args, '1.3.14')).toContain('1.4.3 or later')
    }
  })

  test('is not said by the others, nor beside --json', () => {
    for (const args of [
      ['plan', 'production', '--json'],
      ['list', 'production'],
      ['apply', 'production', '--json', 'out.json'],
      ['apply', 'production', '--json=out.json'],
      [],
    ]) {
      expect(oldBunWarning(args, '1.3.14')).toBeUndefined()
    }
  })

  test('is nothing from 1.4.3 on', () => {
    expect(oldBunWarning(['apply', 'production'], '1.4.3')).toBeUndefined()
    expect(oldBunWarning(['apply', 'production'], '1.5.0')).toBeUndefined()
    expect(oldBunWarning(['apply', 'production'], '1.4.2')).toBeDefined()
  })

  test('the CLI says it on stderr, and runs', async () => {
    const root = makeProject({})
    const old = Bun.semver.order(Bun.version, '1.4.3') < 0

    const applied = await streams(root, 'apply', 'production')
    expect(applied.stderr.includes('can hang on this version')).toBe(old)
    expect(applied.stdout).not.toContain('can hang on this version')

    const planned = await streams(root, 'plan', 'production')
    expect(planned.stderr.includes('can hang on this version')).toBe(old)
    expect(planned.stdout).not.toContain('can hang on this version')

    const piped = await streams(root, 'plan', 'production', '--json')
    expect(piped.stderr).not.toContain('can hang on this version')

    const listed = await streams(root, 'list', 'production')
    expect(listed.stderr).not.toContain('can hang on this version')
  }, 20_000)
})
