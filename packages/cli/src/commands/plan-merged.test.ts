import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * `zbc plan` of a `d1` instance with `requireMerged`, against real git
 * repositories: the process asks git what an apply would ask, and writes
 * nothing into the checkout. Cloudflare is a `fetch` the instance file stubs.
 */

// Each test runs git and the CLI several times: seconds on a loaded machine.
setDefaultTimeout(30_000)

const D1 = path.join(import.meta.dir, '../../templates/infra/modules/d1')

const INSTANCE = `
  import { d1Module } from '${D1}'
  const stub = async (input) => {
    const query = new URL(String(input)).pathname.endsWith('/query')
    const result = query
      ? [{ success: true, results: [{ name: '0001_init.sql' }] }]
      : [{ name: 'app', uuid: 'db-1' }]
    return Response.json({ success: true, errors: [], result })
  }
  // Kept in place over the hold, which would put the real one behind the guard.
  Object.defineProperty(globalThis, 'fetch', { get: () => stub, set: () => {} })
  export default d1Module.instance({
    name: 'db',
    config: { accountId: 'acc', databaseName: 'app', migrationsDir: 'db/migrations', requireMerged: true },
  })
`

/** Neither this machine's git settings nor an identity it may not have. */
const GIT = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

let base: string

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-plan-merged-')))
})

afterEach(() => {
  cleanupProjects()
  fs.rmSync(base, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, env: { ...process.env, ...GIT } })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

function commit(root: string, file: string, text: string): void {
  fs.mkdirSync(path.join(root, file, '..'), { recursive: true })
  fs.writeFileSync(path.join(root, file), text)
  git(root, 'add', '--', file)
  git(root, 'commit', '-qm', file)
}

/** A project whose main, on a bare remote, holds one migration. */
function project(): { remote: string; root: string } {
  const root = makeProject({
    secrets: 'CLOUDFLARE_API_TOKEN: deploy-token-value\n',
    instances: { 'db.ts': INSTANCE },
  })
  const remote = path.join(base, 'remote.git')
  git(base, 'init', '-q', '--bare', '-b', 'main', remote)
  git(remote, 'config', 'uploadpack.allowFilter', 'true')
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'remote', 'add', 'origin', `file://${remote}`)
  git(root, 'add', '-A')
  commit(root, 'db/migrations/0001_init.sql', 'CREATE TABLE a (id TEXT);\n')
  git(root, 'push', '-q', 'origin', 'main')
  return { remote, root }
}

/** Every file under `.git`, by its content. */
function gitFolder(root: string): string[] {
  const dir = path.join(root, '.git')
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((file) => fs.statSync(path.join(dir, file)).isFile())
    .map((file) => {
      const digest = createHash('sha1').update(fs.readFileSync(path.join(dir, file)))
      return `${file} ${digest.digest('hex')}`
    })
    .toSorted()
}

async function plan(root: string, env: Record<string, string> = {}) {
  const before = gitFolder(root)
  const result = await runCli(root, ['plan', 'production', '--json'], { ...GIT, ...env })
  expect(gitFolder(root)).toEqual(before)
  const [db] = JSON.parse(result.stdout).instances
  return { exitCode: result.exitCode, db }
}

describe('a plan with requireMerged', () => {
  test('files that read as main holds them make a full plan', async () => {
    const { root } = project()

    const { exitCode, db } = await plan(root)

    expect(db.status).toBe('none')
    expect(exitCode).toBe(0)
    expect(db.steps.map((step: any) => `${step.action} ${step.what}`)).toEqual([
      'keep database app',
      'keep merged check',
      'keep 1 migration(s)',
    ])
    expect(db.steps[1].why).toContain('passes against origin/main')
  })

  test('one that is not on main is what an apply refuses, by name', async () => {
    const { root } = project()
    commit(root, 'db/migrations/0002_next.sql', 'CREATE TABLE b (id TEXT);\n')

    const { exitCode, db } = await plan(root)

    expect(exitCode).toBe(3)
    expect(db.applyFails).toBe(true)
    const refusal = db.steps.find((step: any) => step.applyFails)
    expect(refusal.what).toBe('an apply would fail')
    expect(refusal.why).toContain('0002_next.sql (not on that branch)')
  })

  test('one let through by ZBC_ALLOW_UNMERGED is named, with the override, in the step', async () => {
    const { root } = project()
    commit(root, 'db/migrations/0002_next.sql', 'CREATE TABLE b (id TEXT);\n')
    const refused = await plan(root)
    const token = /app:0002_next\.sql@[0-9a-f]{12}/.exec(JSON.stringify(refused.db))![0]

    const { db } = await plan(root, { ZBC_ALLOW_UNMERGED: token })

    expect(db.applyFails).toBeUndefined()
    const check = db.steps.find((step: any) => step.what === 'merged check')
    expect(check.why).toContain('0002_next.sql: not as origin/main')
    expect(check.why).toContain('let through by ZBC_ALLOW_UNMERGED')
    expect(check.why).not.toContain('passes')
  })

  /** Another checkout's commit on main, which `root` has never fetched. */
  function moveMain(remote: string): void {
    const other = path.join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, 'README.md', 'moved\n')
    git(other, 'push', '-q', 'origin', 'main')
  }

  test('a main this checkout does not hold is "run git fetch", and nothing is fetched', async () => {
    const { remote, root } = project()
    moveMain(remote)

    const { exitCode, db } = await plan(root)

    expect(exitCode).toBe(3)
    expect(db.applyFails).toBeUndefined()
    const asked = db.steps.find((step: any) => step.action === 'unknown')
    expect(asked.what).toBe('whether they are merged')
    expect(asked.why).toContain('run git fetch')
  })

  test('a partial clone is not left to fetch what it lacks on its own', async () => {
    const { remote } = project()
    const partial = path.join(base, 'partial')
    git(base, 'clone', '-q', '--filter=blob:none', `file://${remote}`, partial)
    moveMain(remote)

    const { db } = await plan(partial)

    expect(db.steps.find((step: any) => step.action === 'unknown').why).toContain('run git fetch')
  })
})
