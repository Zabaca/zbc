import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * `zbc list` — what an environment declares, as data.
 *
 * The engine has always known the answer (it discovers and topologically sorts
 * the instances on every apply) and has never had a way to say it. One consumer's
 * orphan reconciler needs exactly this set to compare live provider state
 * against, and had to enumerate providers to guess it.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** An environment whose `web` imports `main-db`, written in dependency-reverse file order. */
function twoInstances(): Record<string, string> {
  return {
    'web.ts': `
      import { fakeModule } from '${FIXTURES}'
      import mainDb from './main-db'
      export default fakeModule('cloudflare', {
        apply: async () => ({ deployUrl: 'https://web.workers.dev' }),
      }).instance({ name: 'web', config: {}, imports: [mainDb] })
    `,
    'main-db.ts': `
      import { fakeModule } from '${FIXTURES}'
      export default fakeModule('turso', {
        withDestroy: true,
        apply: async () => ({ databaseUrl: 'libsql://db' }),
      }).instance({ name: 'main-db', config: {}, ephemeral: true })
    `,
  }
}

afterEach(() => {
  cleanupProjects()
})

describe('zbc list', () => {
  test('emits every instance in dependency order, with what the engine knows about it', async () => {
    const root = makeProject({ env: 'preview', instances: twoInstances() })

    const result = await runCli(root, ['list', 'preview', '--json'])

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      env: 'preview',
      instances: [
        {
          name: 'main-db',
          module: 'turso',
          ephemeral: true,
          retain: false,
          destroyable: true,
          imports: [],
          actions: [],
        },
        {
          name: 'web',
          module: 'cloudflare',
          ephemeral: false,
          retain: false,
          destroyable: false,
          imports: ['main-db'],
          actions: [],
        },
      ],
    })
  })

  test('the human form names the same instances and their modules', async () => {
    const root = makeProject({ env: 'preview', instances: twoInstances() })

    const result = await runCli(root, ['list', 'preview'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('main-db')
    expect(result.stdout).toContain('turso')
    expect(result.stdout).toContain('web')
    expect(result.stdout).toContain('cloudflare')
    expect(result.stdout).toContain('ephemeral')
  })

  test('a retained instance says so, and is not destroyable though its module is', async () => {
    const root = makeProject({
      env: 'production',
      instances: {
        'records.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('d1', { withDestroy: true }).instance({
            name: 'records',
            config: {},
            retain: true,
          })
        `,
      },
    })

    const json = await runCli(root, ['list', 'production', '--json'])
    expect(JSON.parse(json.stdout).instances[0]).toMatchObject({
      name: 'records',
      retain: true,
      destroyable: false,
    })
    const human = await runCli(root, ['list', 'production'])
    expect(human.stdout).toContain('retain')
  })

  test('an instance whose module declares actions reports them, and never runs one', async () => {
    const root = makeProject({
      env: 'preview',
      instances: {
        'domain.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('client-domain', {
            actions: {
              purchase: {
                description: 'Buy the domain',
                irreversible: true,
                run: async () => { throw new Error('action ran') },
              },
            },
          }).instance({ name: 'domain', config: {} })
        `,
      },
    })

    const result = await runCli(root, ['list', 'preview', '--json'])

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).instances[0].actions).toEqual([
      { name: 'purchase', description: 'Buy the domain', irreversible: true },
    ])
    expect(result.stderr).not.toContain('action ran')
  })

  test('listing runs nothing — a module whose apply would throw still lists', async () => {
    const root = makeProject({
      env: 'preview',
      instances: {
        'boom.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('explodes', {
            apply: async () => { throw new Error('provider called') },
          }).instance({ name: 'boom', config: {} })
        `,
      },
    })

    const result = await runCli(root, ['list', 'preview', '--json'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).not.toContain('provider called')
    expect(JSON.parse(result.stdout).instances).toHaveLength(1)
  })

  test('an environment directory that does not exist says so, rather than raising ENOENT', async () => {
    const root = makeProject({ env: 'preview' })
    fs.rmSync(path.join(root, 'packages/infra/environments/preview'), { recursive: true })

    const result = await runCli(root, ['list', 'preview'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('packages/infra/environments/preview')
    expect(result.stderr).not.toContain('ENOENT')
  })

  test('an environment the project does not declare is refused by name', async () => {
    const root = makeProject({ env: 'preview' })

    const result = await runCli(root, ['list', 'staging'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('staging')
  })

  test('--check reads every config with its schema, names each refusal, and exits non-zero', async () => {
    const DEFINE = path.join(import.meta.dir, '../../templates/infra/src/define-module.ts')
    const strict = (name: string, config: string): string => `
      import { z } from 'zod'
      import { defineModule } from '${DEFINE}'
      export default defineModule({
        name: 'strict',
        configSchema: z.object({ dbName: z.string(), size: z.number().optional() }),
        outputs: z.object({}),
        apply: async () => ({}),
      }).instance({ name: '${name}', config: ${config} as never })
    `
    const root = makeProject({
      env: 'preview',
      instances: {
        'good.ts': strict('good', `{ dbName: 'a' }`),
        'bad.ts': strict('bad', `{ size: 'large' }`),
        'worse.ts': strict('worse', `{}`),
      },
    })

    const plain = await runCli(root, ['list', 'preview', '--json'])
    expect(plain.exitCode).toBe(0)

    const checked = await runCli(root, ['list', 'preview', '--json', '--check'])
    expect(checked.exitCode).toBe(1)
    // stdout is still the document, whole.
    expect(JSON.parse(checked.stdout).instances).toHaveLength(3)
    expect(checked.stderr).toContain('✗ bad (strict)')
    expect(checked.stderr).toContain('dbName: ')
    expect(checked.stderr).toContain('size: ')
    expect(checked.stderr).toContain('✗ worse (strict)')
    expect(checked.stderr).not.toContain('✗ good')
    expect(checked.stderr).toContain('2 of 3 instance(s)')
  })

  test('--check names a setting the schema would drop, as the apply refuses it', async () => {
    const DEFINE = path.join(import.meta.dir, '../../templates/infra/src/define-module.ts')
    const root = makeProject({
      env: 'preview',
      instances: {
        'typo.ts': `
          import { z } from 'zod'
          import { defineModule } from '${DEFINE}'
          export default defineModule({
            name: 'strip',
            configSchema: z.object({ dbName: z.string(), build: z.object({ command: z.string() }) }),
            outputs: z.object({}),
            apply: async () => ({}),
          }).instance({ name: 'typo', config: { dbName: 'a', dbNmae: 'b', build: { command: 'x', cwd: '.' } } as never })
        `,
      },
    })
    const checked = await runCli(root, ['list', 'preview', '--check'])
    expect(checked.exitCode).toBe(1)
    expect(checked.stderr).toContain('✗ typo (strip)')
    expect(checked.stderr).toContain('dbNmae: not a setting of this module')
    expect(checked.stderr).toContain('build.cwd: not a setting of this module')
  })

  test('--check on an environment whose configs all parse says so and exits zero', async () => {
    const root = makeProject({ env: 'preview', instances: twoInstances() })
    const checked = await runCli(root, ['list', 'preview', '--check'])
    expect(checked.exitCode).toBe(0)
    expect(checked.stderr).toContain('every config in preview')
  })

  test('--check warns of `ephemeral` written inside config, which a typecheck refuses', async () => {
    const root = makeProject({
      env: 'preview',
      instances: {
        'main-db.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('turso', {
            withDestroy: true,
            apply: async () => ({ databaseUrl: 'libsql://db' }),
          }).instance({ name: 'main-db', config: { ephemeral: true } })
        `,
      },
    })
    const checked = await runCli(root, ['list', 'preview', '--check'])
    expect(checked.stderr).toContain('⚠ main-db: `ephemeral: true` inside config')
  })
})
