import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createTestContext } from '../../src/testing'
import { tursoModule } from './index'

/**
 * `migrationsDir`: the ledger read back, and `requireMerged`. The Turso API is
 * a stubbed `fetch`; the libsql client and drizzle's migrator are stand-ins
 * (both optional dependencies) that keep the ledger in memory and, as drizzle
 * does, run only entries dated later than the last one recorded.
 */

/** `__drizzle_migrations`' `created_at` values. */
let ledger: number[]
let migrated: number

mock.module('@libsql/client', () => ({
  createClient: () => ({
    execute: async (sql: string) => ({
      rows: sql.includes('__drizzle_migrations') ? ledger.map((at) => ({ created_at: at })) : [],
    }),
    close: () => {},
  }),
}))
mock.module('drizzle-orm/libsql', () => ({ drizzle: (client: unknown) => client }))
mock.module('drizzle-orm/libsql/migrator', () => ({
  migrate: async (_db: unknown, opts: { migrationsFolder: string }) => {
    migrated++
    const journal = JSON.parse(
      fs.readFileSync(join(opts.migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ when: number }> }
    const last = ledger.length > 0 ? Math.max(...ledger) : -1
    for (const { when } of journal.entries) if (when > last) ledger.push(when)
  },
}))
afterAll(() => mock.restore())

const realFetch = globalThis.fetch
const outside = { ...process.env }
let root: string
let calls: string[]

beforeEach(() => {
  ledger = []
  migrated = 0
  calls = []
  root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'turso-mig-')))
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  })
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    calls.push(url.pathname)
    const body = url.pathname.endsWith('/auth/tokens')
      ? { jwt: 'jwt' }
      : { databases: [{ Name: 'proj-prod', Hostname: 'proj-prod.example' }] }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) if (!(key in outside)) delete process.env[key]
  Object.assign(process.env, outside)
  fs.rmSync(root, { recursive: true, force: true })
})

function git(...args: string[]): void {
  const res = spawnSync('git', args, { cwd: root, env: process.env })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
}

/** Write the folder: one `.sql` file per tag, and the journal dating each. */
function folder(entries: Array<[tag: string, when: number]>): void {
  fs.mkdirSync(join(root, 'drizzle', 'meta'), { recursive: true })
  for (const [tag] of entries) {
    fs.writeFileSync(join(root, 'drizzle', `${tag}.sql`), `CREATE TABLE t_${tag} (id);\n`)
  }
  fs.writeFileSync(
    join(root, 'drizzle', 'meta', '_journal.json'),
    JSON.stringify({
      entries: entries.map(([tag, when], idx) => ({ idx, tag, when, breakpoints: true })),
    }),
  )
}

/** Commit everything and push it to the main branch of a bare remote beside the checkout. */
function merge(): void {
  if (!fs.existsSync(join(root, '.git'))) {
    git('init', '-q', '-b', 'main')
    git('init', '-q', '--bare', '-b', 'main', '.remote.git')
    fs.writeFileSync(join(root, '.gitignore'), '.remote.git\n')
    git('remote', 'add', 'origin', join(root, '.remote.git'))
  }
  git('add', '-A')
  git('commit', '-qm', 'merge')
  git('push', '-q', 'origin', 'main')
}

async function apply(over: Record<string, unknown> = {}): Promise<Error | undefined> {
  const config = tursoModule.configSchema.parse({
    orgName: 'acme',
    dbName: 'proj-prod',
    migrationsDir: 'drizzle',
    ...over,
  })
  return tursoModule
    .apply(config, createTestContext({ secrets: { TURSO_API_TOKEN: 't' }, projectRoot: root }))
    .then(
      () => undefined,
      (e: Error) => e,
    )
}

// The client is an optional dependency of a vendored copy.
const installed = await import('@tursodatabase/api').then(
  () => true,
  () => false,
)

describe.skipIf(!installed)('the ledger read back', () => {
  test('every entry with a row passes', async () => {
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    expect(await apply()).toBeUndefined()
    expect(ledger).toEqual([100, 200])
  })

  test('an entry drizzle skipped for its date fails the apply, with the way through', async () => {
    folder([
      ['0000_a', 100],
      ['0001_future', 900],
      ['0002_b', 300],
    ])
    ledger = [100, 900]
    const error = await apply()
    expect(error?.message).toContain('1 migration(s) in drizzle did not run: 0002_b (when 300)')
    expect(error?.message).toContain('the last one it recorded (900)')
    expect(error?.message).toMatch(
      /INSERT INTO __drizzle_migrations \(hash, created_at\) VALUES \('[0-9a-f]{64}', 300\);/,
    )
  })

  test('a row with no journal entry is said, and does not fail the apply', async () => {
    folder([['0000_a', 100]])
    ledger = [100, 555]
    const said: string[] = []
    const { warn } = console
    console.warn = (line: string) => void said.push(line)
    try {
      expect(await apply()).toBeUndefined()
    } finally {
      console.warn = warn
    }
    expect(said.join('\n')).toContain(
      'the ledger lists 1 migration(s) with no entry in drizzle/meta/_journal.json (created_at 555)',
    )
  })
})

describe.skipIf(!installed)('requireMerged', () => {
  test('a merged folder runs', async () => {
    folder([['0000_a', 100]])
    merge()
    expect(await apply({ requireMerged: true })).toBeUndefined()
    expect(migrated).toBe(1)
  })

  test('an unmerged migration is refused before anything is called', async () => {
    folder([['0000_a', 100]])
    merge()
    folder([
      ['0000_a', 100],
      ['0001_b', 200],
    ])
    const error = await apply({ requireMerged: true })
    expect(error?.message).toContain('0001_b.sql (not on that branch)')
    expect(error?.message).not.toContain('0000_a.sql (')
    expect(calls).toEqual([])
    expect(migrated).toBe(0)
  })

  test('a merged file re-dated in the journal here is refused', async () => {
    folder([['0000_a', 100]])
    merge()
    folder([['0000_a', 101]])
    const error = await apply({ requireMerged: true })
    expect(error?.message).toContain(
      '0000_a.sql (its entry in meta/_journal.json is not on that branch)',
    )
    expect(migrated).toBe(0)
  })

  test('without migrationsDir it is refused', async () => {
    const error = await apply({ requireMerged: true, migrationsDir: undefined })
    expect(error?.message).toContain('declares no migrationsDir')
  })
})
