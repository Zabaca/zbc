import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * `zbc run` — the third verb.
 *
 * varnick's `client-domain` can detect a domain registration and structurally
 * cannot perform one: the purchase lives in a `purchase.ts` that `index.ts`
 * imports from nowhere, behind a closure test asserting the import does not
 * exist, reachable only as an npm script. There was no verb for it — `apply` is
 * the wrong home for a one-shot irreversible act, and the alternative was to
 * put it outside zbc entirely, where the graph, the secrets and the imports are
 * not.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** An instance whose module has a `purchase` action that leaves a trace on disk. */
function domainInstance(extra = ''): string {
  return `
    import { fakeModule } from '${FIXTURES}'
    import * as fs from 'node:fs'
    export default fakeModule('client-domain', {
      apply: async (_c, ctx) => {
        fs.writeFileSync(ctx.projectRoot + '/applied.txt', 'apply ran')
        return { domain: 'example.com' }
      },
      actions: {
        purchase: {
          description: 'Buy the domain, once, with an ephemeral registrar token',
          irreversible: true,
          run: async (_c, ctx) => {
            fs.writeFileSync(ctx.projectRoot + '/purchased.txt', 'purchase ran')
          },
        },
        report: {
          description: 'Print what the registrar thinks it holds',
          run: async (_c, ctx) => {
            fs.writeFileSync(ctx.projectRoot + '/reported.txt', 'report ran')
          },
        },
      },
    }).instance({ name: 'domain', config: {}${extra} })
  `
}

afterEach(() => {
  cleanupProjects()
})

const wrote = (root: string, file: string) => fs.existsSync(path.join(root, file))

describe('zbc run', () => {
  test('runs the named action and nothing else', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain', 'report'])

    expect(result.exitCode).toBe(0)
    expect(wrote(root, 'reported.txt')).toBe(true)
    // The instance's own apply is not part of running an action.
    expect(wrote(root, 'applied.txt')).toBe(false)
    expect(wrote(root, 'purchased.txt')).toBe(false)
  })

  test('an irreversible action refuses without --yes, and runs nothing', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain', 'purchase'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('purchase')
    expect(result.stderr).toContain('--yes')
    expect(wrote(root, 'purchased.txt')).toBe(false)
  })

  test('--yes runs it', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain', 'purchase', '--yes'])

    expect(result.exitCode).toBe(0)
    expect(wrote(root, 'purchased.txt')).toBe(true)
  })

  test('no action names lists what the instance declares, with its descriptions', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('purchase')
    expect(result.stdout).toContain('Buy the domain, once, with an ephemeral registrar token')
    expect(result.stdout).toContain('irreversible')
    expect(result.stdout).toContain('report')
  })

  test('an unknown action fails, listing the ones that exist', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain', 'purcahse'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('purcahse')
    expect(result.stderr).toMatch(/purchase, report/)
  })

  test('an instance whose module declares no actions says so', async () => {
    const root = makeProject({
      instances: {
        'db.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('turso', {}).instance({ name: 'db', config: {} })
        `,
      },
    })

    const result = await runCli(root, ['run', 'production', 'db', 'anything'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('turso')
    expect(result.stderr).toContain('no actions')
  })

  test('an inherited Object property is not an action', async () => {
    const root = makeProject({ instances: { 'domain.ts': domainInstance() } })

    const result = await runCli(root, ['run', 'production', 'domain', 'constructor'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('has no action "constructor"')
  })

  test('an irreversible action resolves its imports before it starts, and runs once', async () => {
    // The lazy path re-runs the body once per import it discovers. For a
    // purchase, being re-entered means buying the domain twice.
    const root = makeProject({
      instances: {
        'acct.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('client-account', {
            apply: async () => ({ zoneId: 'zone-1' }),
          }).instance({ name: 'acct', config: {} })
        `,
        'domain.ts': `
          import { fakeModule } from '${FIXTURES}'
          import * as fs from 'node:fs'
          import acct from './acct'
          export default fakeModule('client-domain', {
            actions: {
              purchase: {
                description: 'Buy the domain',
                irreversible: true,
                run: async (_c, ctx) => {
                  // A body that spends money BEFORE it reads an import — the
                  // ordering the lazy retry cannot survive.
                  fs.appendFileSync(ctx.projectRoot + '/charges.txt', 'charged\\n')
                  const zone = ctx.output({ from: 'acct', output: 'zoneId' }, 'purchase')
                  fs.writeFileSync(ctx.projectRoot + '/zone.txt', zone)
                },
              },
            },
          }).instance({ name: 'domain', config: {}, imports: [acct] })
        `,
      },
    })

    const result = await runCli(root, ['run', 'production', 'domain', 'purchase', '--yes'])

    expect(result.exitCode).toBe(0)
    expect(fs.readFileSync(path.join(root, 'charges.txt'), 'utf8')).toBe('charged\n')
    expect(fs.readFileSync(path.join(root, 'zone.txt'), 'utf8')).toBe('zone-1')
  })

  test("an action reads an import's output, applying it on demand", async () => {
    const root = makeProject({
      instances: {
        'acct.ts': `
          import { fakeModule } from '${FIXTURES}'
          export default fakeModule('client-account', {
            anyOutputs: true,
            apply: async () => ({ nameServers: ['ada.ns.example', 'bob.ns.example'] }),
          }).instance({ name: 'acct', config: {} })
        `,
        'domain.ts': `
          import { fakeModule } from '${FIXTURES}'
          import * as fs from 'node:fs'
          import acct from './acct'
          export default fakeModule('client-domain', {
            actions: {
              delegate: {
                description: 'Point the registrar at the account nameservers',
                run: async (_c, ctx) => {
                  const ns = ctx.outputValue({ from: 'acct', output: 'nameServers' }, 'delegate')
                  fs.writeFileSync(ctx.projectRoot + '/delegated.txt', JSON.stringify(ns))
                },
              },
            },
          }).instance({ name: 'domain', config: {}, imports: [acct] })
        `,
      },
    })

    const result = await runCli(root, ['run', 'production', 'domain', 'delegate'])

    expect(result.exitCode).toBe(0)
    expect(fs.readFileSync(path.join(root, 'delegated.txt'), 'utf8')).toBe(
      '["ada.ns.example","bob.ns.example"]',
    )
  })
})

/**
 * ADR-0023, through the real command: an action stores a credential the
 * provider showed once, and an apply that tries the same is refused.
 */
describe('zbc run — an action stores a secret', () => {
  const door = `
    import { fakeModule } from '${FIXTURES}'
    export default fakeModule('door', {
      apply: async (_c, ctx) => {
        if (process.env.APPLY_STORES) await ctx.storeSecret('SNEAKED', 'from-an-apply')
        return { held: ctx.secret('DOOR_CLIENT_SECRET') === 'shown-once-value' ? 'yes' : 'no' }
      },
      actions: {
        'mint-for-host': {
          description: 'Store the secret in another environment',
          run: async (_c, ctx) => {
            await ctx.storeSecret('BRIDGE_SECRET', 'shown-once-value', { environment: process.env.TARGET_ENV ?? 'host' })
          },
        },
        mint: {
          description: 'Create the service token and store its secret',
          run: async (_c, ctx) => {
            await ctx.storeSecret('DOOR_CLIENT_SECRET', 'shown-once-value')
            throw_if_asked(ctx.secret('DOOR_CLIENT_SECRET'))
          },
        },
      },
    }).instance({ name: 'door', config: {} })
    function throw_if_asked(value) {
      if (process.env.MINT_FAILS) throw new Error('provider echoed ' + value)
    }
  `

  /** A project whose production secrets.yaml is sops-encrypted to a fresh key. */
  async function encryptedProject(): Promise<{
    root: string
    env: Record<string, string>
    file: string
  }> {
    const { execSync } = await import('node:child_process')
    const root = makeProject({ instances: { 'door.ts': door } })
    const key = execSync('age-keygen 2>/dev/null').toString()
    const env = { SOPS_AGE_KEY: key.match(/AGE-SECRET-KEY-\S+/)![0] }
    fs.writeFileSync(
      path.join(root, '.sops.yaml'),
      `creation_rules:\n  - age: ${key.match(/public key: (\S+)/)![1]}\n`,
    )
    const file = path.join(root, 'packages/infra/environments/production/secrets.yaml')
    execSync(
      `sops --config ${root}/.sops.yaml --filename-override ${file} -e --input-type yaml --output-type yaml /dev/stdin > ${file}`,
      { input: 'OTHER: kept\n' },
    )
    return { root, env, file }
  }

  test('the secret lands encrypted beside the others, and the next apply reads it', async () => {
    const { root, env, file } = await encryptedProject()

    const minted = await runCli(root, ['run', 'production', 'door', 'mint'], env)
    expect(minted.exitCode).toBe(0)
    expect(minted.stdout).toContain('Stored DOOR_CLIENT_SECRET')
    expect(minted.stdout).toContain('packages/infra/environments/production/secrets.yaml')
    expect(minted.stdout + minted.stderr).not.toContain('shown-once-value')

    const onDisk = fs.readFileSync(file, 'utf8')
    expect(onDisk).toContain('ENC[')
    expect(onDisk).not.toContain('shown-once-value')

    const out = path.join(root, 'out.json')
    const applied = await runCli(root, ['apply', 'production', '--json', out], env)
    expect(applied.exitCode).toBe(0)
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).instances[0].outputs).toEqual({ held: 'yes' })
  })

  test("a secret for another environment lands in that environment's file, and only an existing one", async () => {
    const { root, env, file } = await encryptedProject()
    const { execSync } = await import('node:child_process')
    const hostDir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(hostDir, { recursive: true })
    const hostFile = path.join(hostDir, 'secrets.yaml')
    execSync(
      `sops --config ${root}/.sops.yaml --filename-override ${hostFile} -e --input-type yaml --output-type yaml /dev/stdin > ${hostFile}`,
      { input: 'HOST_OTHER: kept\n', env: { ...process.env, ...env } },
    )
    const before = fs.readFileSync(file, 'utf8')

    const minted = await runCli(root, ['run', 'production', 'door', 'mint-for-host'], env)
    expect(minted.exitCode).toBe(0)
    expect(minted.stdout).toContain(
      'Stored BRIDGE_SECRET in packages/infra/environments/host/secrets.yaml',
    )
    expect(minted.stdout + minted.stderr).not.toContain('shown-once-value')
    expect(fs.readFileSync(hostFile, 'utf8')).toContain('BRIDGE_SECRET: ENC[')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)

    const typo = await runCli(root, ['run', 'production', 'door', 'mint-for-host'], {
      ...env,
      TARGET_ENV: 'hots',
    })
    expect(typo.exitCode).not.toBe(0)
    expect(typo.stderr).toContain('no environment "hots"')
    expect(fs.existsSync(path.join(root, 'packages/infra/environments/hots'))).toBe(false)

    const escape = await runCli(root, ['run', 'production', 'door', 'mint-for-host'], {
      ...env,
      TARGET_ENV: '../x',
    })
    expect(escape.exitCode).not.toBe(0)
    expect(escape.stderr).toContain('is not an environment name')
  })

  test('a failure after storing does not print what was stored', async () => {
    const { root, env } = await encryptedProject()
    const minted = await runCli(root, ['run', 'production', 'door', 'mint'], {
      ...env,
      MINT_FAILS: '1',
    })
    expect(minted.exitCode).not.toBe(0)
    expect(minted.stderr).toContain('provider echoed')
    expect(minted.stdout + minted.stderr).not.toContain('shown-once-value')
  })

  test('an apply that tries to store is refused and nothing is written', async () => {
    const { root, env, file } = await encryptedProject()
    await runCli(root, ['run', 'production', 'door', 'mint'], env)
    const before = fs.readFileSync(file, 'utf8')

    const applied = await runCli(root, ['apply', 'production'], { ...env, APPLY_STORES: '1' })
    expect(applied.exitCode).not.toBe(0)
    expect(applied.stderr).toContain('outside an action')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })
})
