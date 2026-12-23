import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/** `zbc plan` as a user runs it: the process, its output and its exit code. */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** An instance whose plan answers `steps`, or has none when `steps` is left out. */
function instance(name: string, plan?: string, head = ''): string {
  return `
    import { fakeModule } from '${FIXTURES}'
    ${head}
    export default fakeModule('${name}-module', {
      apply: async () => { throw new Error('plan ran apply') },
      ${plan ? `plan: async (_config, ctx) => { ${plan} },` : ''}
    }).instance({ name: '${name}', config: {} })
  `
}

const KEEPS = `return { steps: [{ action: 'keep', what: 'thing' }] }`
const CREATES = `return { steps: [{ action: 'create', what: 'thing' }] }`

/** Every file under the project, with its content. */
function snapshot(root: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((file) => fs.statSync(path.join(root, file)).isFile())
    .map((file) => `${file}: ${fs.readFileSync(path.join(root, file), 'utf8')}`)
    .toSorted()
}

afterEach(() => {
  cleanupProjects()
})

describe('zbc plan', () => {
  test.each([
    ['nothing would change', KEEPS, 0],
    ['something would', CREATES, 2],
    ['it could not tell', undefined, 3],
  ])('exits by what it found: %s', async (_name, plan, exitCode) => {
    const root = makeProject({ instances: { 'a.ts': instance('a', plan) } })
    const before = snapshot(root)

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(exitCode)
    expect(snapshot(root)).toEqual(before)
  })

  test('could not tell outranks would change', async () => {
    const root = makeProject({
      instances: { 'a.ts': instance('a', CREATES), 'b.ts': instance('b') },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    // The two import neither the other, so their order is discovery's.
    const [head, ...blocks] = result.stdout.trimEnd().split('\n\n')
    expect(head).toBe('Plan for production: what an apply would do now. Nothing was written.')
    expect(blocks.pop()).toBe("1 would change, 0 would not, 1 can't tell.")
    expect(blocks.toSorted()).toEqual([
      'a-module:a: would change\n  + create    thing',
      "b-module:b: can't tell\n" +
        '  ? unknown   module "b-module" has no plan, so an apply would run it',
    ])
  })

  test('--json prints the plan and nothing else on stdout', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          `console.log('working'); return { steps: [{ action: 'change', what: 'ttl', from: '60', to: '120' }] }`,
        ),
      },
    })

    const result = await runCli(root, ['plan', 'production', '--json'])

    expect(JSON.parse(result.stdout)).toEqual({
      env: 'production',
      result: 'change',
      instances: [
        {
          name: 'a',
          module: 'a-module',
          status: 'change',
          steps: [{ action: 'change', what: 'ttl', from: '60', to: '120' }],
        },
      ],
    })
    expect(result.stderr).toContain('working')
  })

  test('a named import of a builtin is held too', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          `
          const attempts = [
            () => spawnSync('touch', [ctx.projectRoot + '/spawned']),
            () => execSync('touch ' + ctx.projectRoot + '/execed'),
            () => writeFileSync(ctx.projectRoot + '/written', 'x'),
            () => writeFile(ctx.projectRoot + '/written-later', 'x'),
            () => Bun.write(ctx.projectRoot + '/bun-written', 'x'),
          ]
          for (const attempt of attempts) {
            try { await attempt() } catch {}
          }
          return { steps: [] }
          `,
          `import { execSync, spawnSync } from 'node:child_process'
           import { writeFileSync } from 'node:fs'
           import { writeFile } from 'node:fs/promises'`,
        ),
      },
    })
    const before = snapshot(root)

    const result = await runCli(root, ['plan', 'production'])

    expect(snapshot(root)).toEqual(before)
    expect(result.exitCode).toBe(3)
    for (const what of [
      'child_process.spawnSync',
      'child_process.execSync',
      'fs.writeFileSync',
      'fs/promises.writeFile',
      'Bun.write',
    ]) {
      expect(result.stdout).toContain(what)
    }
  })

  test('an instance file that writes as it loads stops the plan', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          KEEPS,
          `import { writeFileSync } from 'node:fs'
           writeFileSync(import.meta.dir + '/../../../../loaded', 'x')`,
        ),
      },
    })
    const before = snapshot(root)

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('zbc plan writes nothing')
    expect(snapshot(root)).toEqual(before)
  })

  test('a secret is in neither stream', async () => {
    const root = makeProject({
      secrets: 'API_KEY: plain-secret-value-1\n',
      instances: {
        'a.ts': instance(
          'a',
          `console.error(ctx.secret('API_KEY'))
           return { steps: [{ action: 'change', what: 'x', to: ctx.secret('API_KEY') }] }`,
        ),
      },
    })

    for (const json of [[], ['--json']]) {
      const result = await runCli(root, ['plan', 'production', ...json])
      expect(result.stdout + result.stderr).not.toContain('plain-secret-value-1')
      expect(result.stdout).toContain('[redacted]')
    }
  })

  test('takes one instance or --only, as apply does', async () => {
    const root = makeProject({
      instances: { 'a.ts': instance('a', KEEPS), 'b.ts': instance('b', CREATES) },
    })

    expect((await runCli(root, ['plan', 'production', 'a'])).exitCode).toBe(0)
    expect((await runCli(root, ['plan', 'production', '--only', 'b'])).exitCode).toBe(2)
    const both = await runCli(root, ['plan', 'production', 'a', 'b'])
    expect(both.exitCode).toBe(1)
    expect(both.stderr).toContain('zbc plan production --only a,b')
  })

  test('a flag it does not have is refused, and so is --dry-run on apply', async () => {
    const root = makeProject({ instances: { 'a.ts': instance('a', KEEPS) } })

    const unknown = await runCli(root, ['plan', 'production', '--jsn'])
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain('Nothing was planned.')

    for (const flag of ['--dry-run', '--plan']) {
      const applied = await runCli(root, ['apply', 'production', flag])
      expect(applied.exitCode).toBe(1)
      expect(applied.stderr).toContain('zbc plan production shows what an apply would do')
    }
  })
})
