import { afterEach, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli, type CliResult } from './fixtures'

/**
 * `zbc deploy` as a command: what it refuses before anything is built, and that
 * the last line on stdout is what came of it.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')
const CLOUDFLARE = path.join(import.meta.dir, '../../templates/infra/modules/cloudflare')

const web = (config: Record<string, unknown> = {}) => `
  import { cloudflareModule } from ${JSON.stringify(CLOUDFLARE)}
  export default cloudflareModule.instance({
    name: 'web', config: ${JSON.stringify({ workdir: '.', accountId: 'acct-1', ...config })},
  })
`

afterEach(() => {
  cleanupProjects()
})

/** A committed project with a `web` Worker, and a build that leaves a trace. */
function project(config: Record<string, unknown> = {}, wrangler: object = {}): string {
  const root = makeProject({
    instances: {
      'web.ts': web({ build: { command: 'touch built' }, ...config }),
      'db.ts': `
        import { fakeModule } from '${FIXTURES}'
        export default fakeModule('turso', {}).instance({ name: 'db', config: {} })
      `,
    },
  })
  fs.writeFileSync(
    path.join(root, 'wrangler.jsonc'),
    JSON.stringify({ name: 'my-worker', ...wrangler }),
  )
  const git = 'git -c user.name=t -c user.email=t@example.com'
  execSync(`git init -q && git add -A && ${git} commit -qm one`, { cwd: root })
  return root
}

const NO_TOKEN = { CLOUDFLARE_API_TOKEN: '' }
const lastLine = (result: CliResult) => result.stdout.trimEnd().split('\n').at(-1)!

async function refused(root: string, argv: string[], env: Record<string, string> = NO_TOKEN) {
  const result = await runCli(root, argv, env)
  expect(result.exitCode).toBe(1)
  expect(fs.existsSync(path.join(root, 'built'))).toBe(false)
  return lastLine(result)
}

describe('zbc deploy refuses', () => {
  const deploy = ['deploy', 'production', 'web']

  test('an instance that is not there, and a module that cannot do this', async () => {
    const root = project()
    expect(await refused(root, ['deploy', 'production', 'nope'])).toContain('"nope" not found')
    expect(await refused(root, ['deploy', 'production', 'db'])).toContain(
      'run `zbc apply production db` instead',
    )
  })

  test('a Worker with containers', async () => {
    const root = project({}, { containers: [{ class_name: 'Box' }] })
    expect(await refused(root, deploy)).toContain('has containers')
  })

  test('uncommitted changes to tracked files', async () => {
    const root = project()
    fs.appendFileSync(path.join(root, 'wrangler.jsonc'), '\n')
    expect(await refused(root, deploy)).toContain('commit or stash them')
  })

  test('no token in the environment', async () => {
    expect(await refused(project(), deploy)).toContain('CLOUDFLARE_API_TOKEN is not in')
  })

  test('a var that comes from secrets.yaml', async () => {
    const root = project({ workerVars: ['SITE'] })
    const said = await refused(root, deploy, { CLOUDFLARE_API_TOKEN: 't' })
    expect(said).toContain('"SITE" comes from secrets.yaml')
    expect(said).toContain('zbc apply production web')
  })

  test.each([
    [['deploy', 'production'], 'Nothing was deployed'],
    [['deploy', 'staging', 'web'], 'Unknown environment'],
    [['deploy', 'production', 'web', 'db'], 'Nothing was deployed'],
    [['deploy', 'production', 'web', '--only', 'db'], 'Nothing was deployed'],
    [['live', 'production', 'web', '--nope'], 'Nothing was read'],
    [['live', 'production', 'web'], 'CLOUDFLARE_API_TOKEN is not in'],
    [['back', 'production'], 'Nothing was switched'],
    [['back', 'production', 'web', '--from', ''], 'Nothing was switched'],
    [['back', 'production', 'web', '--from'], 'Nothing was switched'],
    [['back', 'production', 'web'], 'CLOUDFLARE_API_TOKEN is not in'],
  ])('%p, on a last line of stdout', async (argv, said) => {
    expect(await refused(project(), argv)).toContain(said)
  })
})
