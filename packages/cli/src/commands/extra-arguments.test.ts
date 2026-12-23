import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * A positional argument a command has no place for.
 *
 * `zbc apply production a b` applied `a`, dropped `b` without a word and exited
 * 0. The parser fills the declared positionals and ignores the rest, so every
 * command that takes them has to refuse the rest itself.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** An instance that leaves a file behind for whatever verb reached it. */
function traced(name: string): string {
  return `
    import { fakeModule } from '${FIXTURES}'
    import * as fs from 'node:fs'
    const mark = (ctx, verb) => fs.writeFileSync(ctx.projectRoot + '/' + verb + '-${name}', '')
    export default fakeModule('${name}-module', {
      apply: async (_c, ctx) => { mark(ctx, 'applied'); return {} },
      destroy: async (_c, ctx) => mark(ctx, 'destroyed'),
      actions: { poke: { description: 'poke it', run: async (_c, ctx) => mark(ctx, 'ran') } },
    }).instance({ name: '${name}', config: {} })
  `
}

const project = () => makeProject({ instances: { 'a.ts': traced('a'), 'b.ts': traced('b') } })

const traces = (root: string) =>
  fs
    .readdirSync(root)
    .filter((file) => /^(applied|destroyed|ran)-/.test(file))
    .sort()

afterEach(() => {
  cleanupProjects()
})

describe('an extra argument is refused before anything runs', () => {
  test('apply names it and gives --only', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', 'a', 'b'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('"b" would be ignored')
    expect(result.stderr).toContain('zbc apply production --only a,b')
    expect(result.stdout).toBe('')
    expect(traces(root)).toEqual([])
  })

  test('apply counts the names given to --only in the form it suggests', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', '--only', 'a', 'b', 'c'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--only a,b,c')
    expect(traces(root)).toEqual([])
  })

  test('words after -- are arguments too', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', 'a', '--', 'b'])

    expect(result.exitCode).toBe(1)
    expect(traces(root)).toEqual([])
  })

  test('destroy names it and gives one command per instance', async () => {
    const root = project()
    const result = await runCli(root, ['destroy', 'production', 'a', 'b'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('"b" would be ignored')
    expect(result.stderr).toContain('zbc destroy production a')
    expect(result.stderr).toContain('zbc destroy production b')
    expect(traces(root)).toEqual([])
  })

  test('run names it, and an irreversible-looking --yes does not let it through', async () => {
    const root = project()
    const result = await runCli(root, ['run', 'production', 'a', 'poke', 'b', '--yes'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('"b" would be ignored')
    expect(traces(root)).toEqual([])
  })

  test.each([
    [['list', 'production', 'a'], '"a" would be ignored'],
    [['add', 'r2', 'd1'], '"d1" would be ignored'],
    [['init', 'one', 'two'], '"two" would be ignored'],
    [['update', 'space', 'more'], '"more" would be ignored'],
    [['secret', 'get', 'production', 'A', 'B'], '"B" would be ignored'],
    [['secret', 'open', 'a.yaml', 'b.yaml'], '"b.yaml" would be ignored'],
    [['secret', 'list', 'preview'], 'zbc secret list --env preview'],
    [['secret', 'edit', 'production', 'preview'], '"preview" would be ignored'],
    [['secret', 'broker', 'keys', 'extra'], '"extra" would be ignored'],
    [['secret', 'broker', 'create-key', 'one', 'two'], '"two" would be ignored'],
  ])('%p', async (argv, said) => {
    const root = project()
    const result = await runCli(root, argv)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(said)
    expect(result.stdout).toBe('')
  })
})

describe('what was legitimate still is', () => {
  test('a flag value before the positionals is not an argument', async () => {
    const root = project()
    const result = await runCli(root, ['apply', '--json', 'out.json', 'production', 'a'])

    expect(result.exitCode).toBe(0)
    expect(traces(root)).toEqual(['applied-a'])
  })

  test('one name after -- still applies', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', '--', 'a'])

    expect(result.exitCode).toBe(0)
    expect(traces(root)).toEqual(['applied-a'])
  })

  test('--only with a list', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', '--only', 'a,b'])

    expect(result.exitCode).toBe(0)
    expect(traces(root)).toEqual(['applied-a', 'applied-b'])
  })

  test('run with --yes between its arguments', async () => {
    const root = project()
    const result = await runCli(root, ['run', 'production', 'a', '--yes', 'poke'])

    expect(result.exitCode).toBe(0)
    expect(traces(root)).toEqual(['ran-a'])
  })

  test('secret request takes several keys', async () => {
    const root = makeProject({ secrets: 'A: one\nB: two\n' })
    const result = await runCli(root, ['secret', 'request', 'A', 'B'])

    expect(result.stderr).not.toContain('would be ignored')
    expect(result.stdout).toContain('B already set')
  })
})

/** The command's half of a destroy that failed: the engine's is in `engine/destroy.test.ts`. */
describe('zbc destroy with a delete that fails', () => {
  test('exits non-zero, names what stands, and never says Done', async () => {
    const root = makeProject({
      instances: {
        'a.ts': traced('a'),
        'files.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('r2', {
            destroy: async () => { throw new Error('the bucket is not empty') },
          }).instance({ name: 'files', config: {} })
        `,
      },
    })

    const result = await runCli(root, ['destroy', 'production'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('r2:files: the bucket is not empty')
    expect(result.stdout).not.toContain('files destroyed')
    expect(result.stdout).not.toContain('Done.')
    expect(traces(root)).toEqual(['destroyed-a'])
  })
})
