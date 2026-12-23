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
    expect(head).toBe('Plan for production: what an apply would do now. Nothing was applied.')
    expect(blocks.shift()).toBe("Would change (1): a-module:a\nCan't tell (1): b-module:b")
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
      summary: {
        change: ['a-module:a'],
        everyApply: [],
        unknown: [],
        unknownThatChange: [],
        none: [],
        applyWouldFail: [],
      },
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

  test('what an instance file cannot do as it loads is held against the whole plan', async () => {
    const root = makeProject({
      instances: {
        // The name an apply would use comes from a command; the plan runs none.
        'a.ts': `
          import { execSync } from 'node:child_process'
          import { fakeModule } from '${FIXTURES}'
          let suffix = 'dev'
          try { suffix = execSync('echo real').toString().trim() } catch {}
          export default fakeModule('a-module', {
            apply: async () => {},
            plan: async () => ({ steps: [{ action: 'keep', what: 'thing' }] }),
          }).instance({ name: 'app-' + suffix, config: {} })
        `,
      },
    })

    const result = await runCli(root, ['plan', 'production', '--json'])

    expect(result.exitCode).toBe(3)
    const plan = JSON.parse(result.stdout)
    expect(plan.result).toBe('unknown')
    expect(plan.reason).toContain('child_process.execSync')
    expect(plan.instances.map((each: { status: string }) => each.status)).toEqual(['unknown'])
  })

  test('a load that fails on a refused write is "could not tell"', async () => {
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

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('writing a file (fs.writeFileSync)')
    expect(snapshot(root)).toEqual(before)
  })

  test('zbc.config.ts is held as it loads too', async () => {
    const root = makeProject({ instances: { 'a.ts': instance('a', KEEPS) } })
    fs.writeFileSync(
      path.join(root, 'zbc.config.ts'),
      `import { writeFileSync } from 'node:fs'
       try { writeFileSync(import.meta.dir + '/loaded', 'x') } catch {}
       export default { project: 'testproj', environments: ['production'] }`,
    )

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(fs.existsSync(path.join(root, 'loaded'))).toBe(false)
  })

  test('what is printed as files load is redacted and off stdout', async () => {
    const root = makeProject({
      secrets: 'API_KEY: plain-secret-value-1\n',
      instances: {
        'a.ts': instance('a', KEEPS, `console.log('loading with', process.env.SOME_API_TOKEN)`),
      },
    })

    const result = await runCli(root, ['plan', 'production', '--json'], {
      SOME_API_TOKEN: 'token-value-from-the-env',
    })

    expect(JSON.parse(result.stdout).result).toBe('none')
    expect(result.stdout + result.stderr).not.toContain('token-value-from-the-env')
    expect(result.stderr).toContain('loading with [redacted]')
  })

  test('a plan that never answers is not "nothing would change"', async () => {
    const root = makeProject({
      instances: { 'a.ts': instance('a', 'await new Promise(() => {})') },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('stopped before the plan was made')
  })

  test('a module cannot end the run', async () => {
    const root = makeProject({
      instances: { 'a.ts': instance('a', `process.exit(0)`), 'b.ts': instance('b', KEEPS) },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('ending the run (process.exit)')
    expect(result.stdout).toContain('b-module:b')
  })

  test('the other ways out are held for named imports too', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          `
          const url = 'http://127.0.0.1:9/'
          const attempts = [
            () => undiciFetch(url, { method: 'DELETE' }),
            () => get(url, { method: 'POST' }),
            () => new ClientRequest({ host: '127.0.0.1', port: 9, method: 'POST' }),
            () => new Socket().connect(9, '127.0.0.1'),
            () => new WriteStream(ctx.projectRoot + '/streamed'),
            () => build({ entrypoints: [ctx.projectRoot + '/package.json'], outdir: ctx.projectRoot + '/out' }),
            () => nodeFetch(url, { method: 'POST' }),
            () => isoFetch(url, { method: 'POST' }),
            () => new WebSocket('ws://127.0.0.1:9/'),
          ]
          for (const attempt of attempts) {
            try { await attempt() } catch {}
          }
          return { steps: [] }
          `,
          `import { build } from 'bun'
           import { WriteStream } from 'node:fs'
           import { ClientRequest, get } from 'node:http'
           import { Socket } from 'node:net'
           import { fetch as undiciFetch } from 'undici'
           import nodeFetch from 'node-fetch'
           import isoFetch from 'isomorphic-fetch'
           import WebSocket from 'ws'`,
        ),
      },
    })
    const before = snapshot(root)

    const result = await runCli(root, ['plan', 'production'])

    expect(snapshot(root)).toEqual(before)
    expect(result.exitCode).toBe(3)
    for (const what of [
      'undici.fetch',
      'sending a request that writes',
      'Socket.connect',
      'fs.WriteStream',
      'Bun.build',
      '(node-fetch)',
      '(isomorphic-fetch)',
      '(ws)',
    ]) {
      expect(result.stdout).toContain(what)
    }
  })

  test('the plan reaches a file stdout is redirected to', async () => {
    const root = makeProject({ instances: { 'a.ts': instance('a', KEEPS) } })
    const out = path.join(root, 'plan.json')

    const proc = Bun.spawn(
      ['bun', path.join(import.meta.dir, '../index.ts'), 'plan', 'production', '--json'],
      { cwd: root, stdout: Bun.file(out), stderr: 'ignore' },
    )

    expect(await proc.exited).toBe(0)
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).result).toBe('none')
  })

  test('a secret is in neither stream', async () => {
    const root = makeProject({
      secrets: 'API_KEY: plain-secret-value-1\n',
      instances: {
        'a.ts': instance(
          'a',
          `console.error(ctx.secret('API_KEY'))
           process.stdout._write(ctx.secret('API_KEY'), 'utf8', () => {})
           process.stdout.end(ctx.secret('API_KEY'))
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

  test('what every apply does is told apart from a difference', async () => {
    const every = `return { steps: [{ action: 'redeploy', what: 'Worker w', every: true }] }`
    const root = makeProject({
      instances: { 'a.ts': instance('a', every), 'b.ts': instance('b', KEEPS) },
    })

    const result = await runCli(root, ['plan', 'production'])
    expect(result.exitCode).toBe(2)
    expect(result.stdout).toContain('Only what every apply does (1): a-module:a')
    expect(result.stdout).not.toContain('Would change')
    expect(result.stdout).toContain('> redeploy  Worker w [every apply]')

    const json = JSON.parse((await runCli(root, ['plan', 'production', '--json'])).stdout)
    expect(json.result).toBe('every-apply')
    expect(json.instances.find((each: any) => each.name === 'a').steps[0].every).toBe(true)
  })

  test('a delete made on every apply is not filed under what every apply does', async () => {
    const wipes = `return { steps: [
      { action: 'create', what: 'table t', every: true },
      { action: 'delete', what: 'database d', every: true },
    ] }`
    const root = makeProject({ instances: { 'a.ts': instance('a', wipes) } })

    const result = await runCli(root, ['plan', 'production'])
    expect(result.stdout).toContain('Would change (1): a-module:a')
    expect(result.stdout).not.toContain('Only what every apply does')
    expect(result.stdout.indexOf('database d')).toBeLessThan(result.stdout.indexOf('table t'))
  })

  test('what would make an apply fail is a field, not only words', async () => {
    const fails = `return { steps: [{ action: 'unknown', what: 'w', why: 'y', applyFails: true }] }`
    const root = makeProject({
      instances: { 'a.ts': instance('a', fails), 'b.ts': instance('b', KEEPS) },
    })

    const result = await runCli(root, ['plan', 'production'])
    expect(result.stdout).toContain('An apply would fail (1): a-module:a')

    const json = JSON.parse((await runCli(root, ['plan', 'production', '--json'])).stdout)
    expect(json.summary.applyWouldFail).toEqual(['a-module:a'])
    expect(json.instances.find((each: any) => each.name === 'a').applyFails).toBe(true)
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
