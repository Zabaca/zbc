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
        notLoaded: [],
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

  const STARTS_A_PROCESS = `import { execSync } from 'node:child_process'
    execSync('make version')`

  test('a file that cannot be loaded is named with why, and the others are planned', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance('a', KEEPS),
        'web.ts': instance('web', KEEPS, STARTS_A_PROCESS),
      },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('Could not load, so did not plan (1):')
    expect(result.stdout).toMatch(
      /web\.ts: .*child_process\.execSync.* An apply would not refuse it\./,
    )
    expect(result.stdout).toContain('a-module:a: nothing would change')
    expect(result.stdout).not.toContain('web-module:web')
    expect(result.stdout).not.toContain('Nothing was planned')
  })

  test('when no file can be loaded, it says nothing was planned', async () => {
    const root = makeProject({
      instances: { 'web.ts': instance('web', KEEPS, STARTS_A_PROCESS) },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('web.ts: ')
    expect(result.stdout).toContain('Nothing was planned for this environment.')
    expect(result.stdout).not.toContain('Nothing would change')
  })

  test('a file that throws of its own is one an apply would stop at, and so is its importer', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance('a', KEEPS),
        'broken.ts': instance('broken', KEEPS, `throw new Error('no such setting')`),
        'uses.ts': instance('uses', KEEPS, `import broken from './broken'; console.log(broken)`),
      },
    })

    const result = await runCli(root, ['plan', 'production', '--json'])

    expect(result.exitCode).toBe(3)
    const plan = JSON.parse(result.stdout)
    expect(plan.result).toBe('unknown')
    const stops = 'no such setting. An apply loads every file first, so it would stop here.'
    // Both failed at the line that threw, in the one that was imported.
    const at = expect.stringMatching(/production\/broken\.ts:\d+$/)
    expect(plan.notLoaded).toEqual([
      { file: 'broken.ts', at, reason: stops },
      { file: 'uses.ts', at, reason: stops },
    ])
    expect(plan.instances.map((each: { name: string }) => each.name)).toEqual(['a'])
    expect(plan.instances[0].status).toBe('none')
  })

  test('a refusal a file swallowed still counts against the whole plan beside one not loaded', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          KEEPS,
          `import { execSync } from 'node:child_process'
           try { execSync('echo real') } catch {}`,
        ),
        'web.ts': instance(
          'web',
          KEEPS,
          `import { spawnSync } from 'node:child_process'
           spawnSync('echo', ['x'])`,
        ),
      },
    })

    const result = await runCli(root, ['plan', 'production', '--json'])

    const plan = JSON.parse(result.stdout)
    expect(plan.reason).toContain('child_process.execSync')
    expect(plan.notLoaded.map((each: { file: string }) => each.file)).toEqual(['web.ts'])
    expect(plan.instances.map((each: { status: string }) => each.status)).toEqual(['unknown'])
  })

  test.each([
    ['one that did not load is', 'web', []],
    ['one that did load is', 'a', ['a']],
  ])('a plan of one instance when %s asked for', async (_name, target, planned) => {
    const root = makeProject({
      instances: {
        'a.ts': instance('a', KEEPS),
        'web.ts': instance('web', KEEPS, STARTS_A_PROCESS),
      },
    })

    const result = await runCli(root, ['plan', 'production', target, '--json'])

    expect(result.exitCode).toBe(3)
    const plan = JSON.parse(result.stdout)
    expect(plan.notLoaded.map((each: { file: string }) => each.file)).toEqual(['web.ts'])
    expect(plan.instances.map((each: { name: string }) => each.name)).toEqual(planned)
    expect(result.stderr).not.toContain('not found')
  })

  test('why a file could not be loaded shows no secret', async () => {
    const root = makeProject({
      secrets: 'API_KEY: plain-secret-value-1\n',
      instances: {
        'a.ts': instance('a', KEEPS, `throw new Error('refused ' + process.env.SOME_API_TOKEN)`),
      },
    })

    const result = await runCli(root, ['plan', 'production'], {
      SOME_API_TOKEN: 'token-value-from-the-env',
    })

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('a.ts: refused [redacted]')
    expect(result.stdout + result.stderr).not.toContain('token-value-from-the-env')
  })

  const OTHERS =
    'The others are planned as they loaded, and may differ where they share code with a file above.'
  const NOT_ALL = 'This is not the whole environment: 1 file could not be loaded.'

  test('a file that loaded may have read a failed one, so no line reads as an all-clear', async () => {
    // `b` catches the failure of what it shares with `a`, and falls back. One
    // refusal, one file stopped by it: nothing tells it from an honest load.
    const root = makeProject({
      instances: {
        'a.ts': instance('a', KEEPS, STARTS_A_PROCESS),
        'b.ts': instance('b', KEEPS, `await import('./a').catch(() => {})`),
      },
    })

    const read = await runCli(root, ['plan', 'production', 'b'])
    const json = JSON.parse((await runCli(root, ['plan', 'production', '--json'])).stdout)

    expect(read.exitCode).toBe(3)
    expect(read.stdout).toContain(OTHERS)
    expect(read.stdout.trimEnd().split('\n').at(-1)).toBe(NOT_ALL)
    expect(json.notLoadedMeans).toBe(OTHERS)
    expect(json.summary.notLoaded).toEqual(['a.ts'])
  })

  test('files are named though what did load cannot be put in order', async () => {
    const root = makeProject({
      instances: {
        'a.ts': instance('same', KEEPS),
        'b.ts': instance('same', KEEPS),
        'web.ts': instance('web', KEEPS, STARTS_A_PROCESS),
      },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('web.ts: ')
    expect(result.stdout).toContain('what did load could not be put in order')
    expect(result.stdout.indexOf('web.ts: ')).toBeLessThan(result.stdout.indexOf('put in order'))
    expect(result.stdout).toContain('Nothing was planned for this environment.')
  })

  test.each([
    ['a list of nothings', 'await Promise.any([Promise.reject(undefined)])'],
    ['nothing at all', 'throw undefined'],
    ['null', 'throw null'],
  ])('a file that fails with %s is still named', async (_name, head) => {
    const root = makeProject({ instances: { 'a.ts': instance('a', KEEPS, head) } })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('a.ts: ')
  })

  test('every error of a file that does not parse is printed with its line', async () => {
    const root = makeProject({
      instances: { 'a.ts': 'const a = 1 2\nconst b = = 3\nexport default {}\n' },
    })

    const result = await runCli(root, ['plan', 'production'])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('Expected ";" but found "2" (line 1)')
    expect(result.stdout).toContain('Unexpected = (line 2)')
    expect(result.stdout).toContain('at packages/infra/environments/production/a.ts:1')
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

  /**
   * Bun answers these names itself, over an installed package too, so a library
   * that imports one reaches the network round `fetch` and `http`.
   */
  test('a library in node_modules sends nothing but reads', async () => {
    const reached: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request, serving) {
        reached.push(`${request.method} ${new URL(request.url).pathname}`)
        if (serving.upgrade(request)) return
        return new Response('the body', { status: 201, headers: { 'x-read': 'yes' } })
      },
      // Closed at once: an open one would keep a run that got through alive.
      websocket: { open: (socket) => socket.close(), message() {} },
    })
    const root = makeProject({
      instances: {
        'a.ts': instance(
          'a',
          `
          const base = '${`http://127.0.0.1:`}${server.port}'
          for (const post of [...esm.posts, ...cjs.posts]) {
            try { await post(base) } catch {}
          }
          const reads = []
          for (const read of [...esm.reads, ...cjs.reads]) {
            const res = await read(base)
            reads.push([res.status, res.headers.get('x-read'), await res.text()].join(' '))
          }
          const failed = await esm.reads[0]('http://127.0.0.1:1').catch((error) => error.message)
          return { steps: [{ action: 'keep', what: reads.join(', '), why: failed }] }
          `,
          `import * as esm from 'esm-lib'
           const cjs = require('cjs-lib')`,
        ),
      },
    })
    const library = (name: string, files: Record<string, string>) => {
      const dir = path.join(root, 'node_modules', name)
      fs.mkdirSync(dir, { recursive: true })
      for (const [file, source] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, file), source)
      }
    }
    // Installed, and not what Bun answers with.
    library('node-fetch', { 'index.js': `module.exports = () => { throw Error('installed') }` })
    library('esm-lib', {
      'package.json': '{"name":"esm-lib","type":"module","main":"index.js"}',
      'index.js': `
        import nodeFetch, { fetch as named } from 'node-fetch'
        import * as space from 'node-fetch'
        import isoFetch from 'isomorphic-fetch'
        import next from 'next/dist/compiled/node-fetch'
        import { fetch as undici } from 'undici'
        import WebSocket from 'ws'
        import Lib from 'ws/lib/websocket'
        import { ClientRequest } from 'node:_http_client'
        const all = [nodeFetch, named, space.default, isoFetch, next, undici]
        const sent = (make) => new Promise((done, failed) => {
          const request = make()
          request.on('error', failed)
          request.on('response', done)
          request.on('open', done)
          request.end?.()
        })
        export const reads = all.map((send) => (base) => send(base + '/read'))
        export const posts = [
          ...all.map((send) => (base) => send(base + '/esm', { method: 'POST' })),
          (base) => sent(() => new WebSocket(base.replace('http', 'ws') + '/esm-ws')),
          (base) => sent(() => new Lib(base.replace('http', 'ws') + '/esm-ws-lib')),
          (base) => sent(() => new ClientRequest(base + '/esm-client', { method: 'POST' })),
        ]
      `,
    })
    library('cjs-lib', {
      'index.js': `
        const names = ['node-fetch', 'isomorphic-fetch', 'next/dist/compiled/node-fetch']
        const all = [
          ...names.map((name) => (...args) => require(name)(...args)),
          (...args) => require('node-fetch').default(...args),
          (...args) => require('undici').fetch(...args),
        ]
        exports.reads = all.map((send) => (base) => send(base + '/read'))
        exports.posts = [
          ...all.map((send) => (base) => send(base + '/cjs', { method: 'POST' })),
          async (base) => new (require('ws'))(base.replace('http', 'ws') + '/cjs-ws'),
          async (base) => new (require('_http_client').ClientRequest)(base, { method: 'POST' }).end(),
        ]
      `,
    })

    const result = await runCli(root, ['plan', 'production', '--json'])
    await Bun.sleep(200)
    server.stop(true)

    expect(reached).toEqual(Array(11).fill('GET /read'))
    expect(result.exitCode).toBe(3)
    const [only] = JSON.parse(result.stdout).instances
    expect(only.reason).toContain('which was refused')
    expect(only.steps[0].what).toBe(Array(11).fill('201 yes the body').join(', '))
    expect(only.steps[0].why).toContain('Unable to connect')
  }, 30_000)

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
