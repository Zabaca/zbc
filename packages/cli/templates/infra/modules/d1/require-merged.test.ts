import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createTestContext } from '../../src/testing'
import { d1Module } from './index'

/**
 * `requireMerged`, against real git repositories in temporary folders: a bare
 * remote, and checkouts of it as a laptop and as CI hold one. The Cloudflare
 * API is a stubbed `fetch` and wrangler a script that records what it was
 * handed to run.
 */

/** Records each `.sql` file it is handed as applied, the way the ledger would. */
const WRANGLER = `#!/bin/sh
prev=""
for arg in "$@"; do
  if [ "$prev" = "--config" ]; then
    dir=$(sed -n 's/.*"migrations_dir":"\\([^"]*\\)".*/\\1/p' "$arg")
  fi
  prev="$arg"
done
for file in "$dir"/*.sql; do
  name=$(basename "$file")
  grep -qx "$name" "$STUB_LEDGER" 2>/dev/null || echo "$name" >> "$STUB_LEDGER"
done
echo "done"
`

const realFetch = globalThis.fetch
const outside = { ...process.env }
let base: string
let calls: string[]

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'd1-merged-')))
  // Neither this machine's git settings nor an identity it may not have.
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    STUB_LEDGER: join(base, 'ledger'),
  })
  calls = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const names = fs.existsSync(process.env.STUB_LEDGER!)
      ? fs.readFileSync(process.env.STUB_LEDGER!, 'utf8').split('\n').filter(Boolean)
      : []
    const result = url.pathname.endsWith('/query')
      ? [{ success: true, results: names.map((name) => ({ name })) }]
      : [{ name: 'app-prod', uuid: 'uuid-1' }]
    return new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) if (!(key in outside)) delete process.env[key]
  Object.assign(process.env, outside)
  fs.rmSync(base, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, env: process.env })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

function write(root: string, file: string, text: string): void {
  fs.mkdirSync(join(root, file, '..'), { recursive: true })
  fs.writeFileSync(join(root, file), text)
}

function commit(root: string, file: string, text: string): void {
  write(root, file, text)
  git(root, 'add', '--', file)
  git(root, 'commit', '-qm', file)
}

/** The stub is not part of the compared folder, so each checkout gets its own, untracked. */
function install(root: string): string {
  fs.mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  fs.writeFileSync(join(root, 'node_modules', '.bin', 'wrangler'), WRANGLER, { mode: 0o755 })
  return root
}

const INIT = 'db/migrations/0001_init.sql'
const NEXT = 'db/migrations/0002_next.sql'

/** A remote whose main holds one migration, and a laptop's clone of it. */
function project(): { remote: string; laptop: string } {
  const remote = join(base, 'remote.git')
  git(base, 'init', '-q', '--bare', '-b', 'main', remote)
  const laptop = join(base, 'laptop')
  git(base, 'clone', '-q', remote, laptop)
  git(laptop, 'checkout', '-q', '-b', 'main')
  commit(laptop, INIT, 'CREATE TABLE a (id TEXT);\n')
  git(laptop, 'push', '-q', 'origin', 'main')
  return { remote, laptop: install(laptop) }
}

/** What CI's checkout step does: one commit deep, detached, no `origin/main`. */
function ciCheckout(remote: string, ref: string): string {
  const root = join(base, `ci-${fs.readdirSync(base).length}`)
  fs.mkdirSync(root)
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', `file://${remote}`)
  git(root, 'fetch', '-q', '--depth=1', 'origin', ref)
  git(root, 'checkout', '-q', '--detach', 'FETCH_HEAD')
  // git records what it fetched as `origin/<branch>`; CI's checkout of a pull request has no such ref.
  for (const tracked of git(root, 'for-each-ref', '--format=%(refname)', 'refs/remotes').split(
    '\n',
  )) {
    if (tracked) git(root, 'update-ref', '-d', tracked)
  }
  return install(root)
}

/** Apply `db/migrations` from `root`: the error, or undefined. */
async function apply(
  root: string,
  over: Record<string, unknown> = { requireMerged: true },
): Promise<Error | undefined> {
  const config = d1Module.configSchema.parse({
    accountId: 'acct-1',
    databaseName: 'app-prod',
    migrationsDir: 'db/migrations',
    ...over,
  })
  return d1Module
    .apply(config, createTestContext({ secrets: { CLOUDFLARE_API_TOKEN: 't' }, projectRoot: root }))
    .then(
      () => undefined,
      (e: Error) => e,
    )
}

const ran = () => fs.existsSync(process.env.STUB_LEDGER!)

/** Refused, naming `file`, with the database neither looked up nor migrated. */
function expectRefused(error: Error | undefined, file: string): void {
  expect(error?.message).toContain('not migrating, and nothing was touched')
  expect(error?.message).toContain(file)
  expect(calls).toEqual([])
  expect(ran()).toBe(false)
}

describe('requireMerged on a laptop', () => {
  test('files that are on main run', async () => {
    const { laptop } = project()
    expect(await apply(laptop)).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('a migration committed and not pushed is refused, by name, with what to do', async () => {
    const { laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    const error = await apply(laptop)
    expectRefused(error, '0002_next.sql (not on that branch)')
    expect(error?.message).not.toContain('0001_init.sql (')
    expect(error?.message).toContain('are not what origin/main (')
    expect(error?.message).toContain('merge them into the main branch and push')
    expect(error?.message).toMatch(/ZBC_ALLOW_UNMERGED='app-prod:0002_next\.sql@[0-9a-f]{12}'/)
  })

  test('a file git ignores is not merged either', async () => {
    const { laptop } = project()
    write(laptop, '.gitignore', 'db/migrations/0002_*\n')
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    expectRefused(await apply(laptop), '0002_next.sql (not on that branch)')
  })

  test('a merged migration edited here is refused', async () => {
    const { laptop } = project()
    write(laptop, INIT, 'CREATE TABLE a (id TEXT, more TEXT);\n')
    expectRefused(await apply(laptop), "0001_init.sql (differs from that branch's)")
  })

  test('a checkout that is behind main runs what it has', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(other, 'push', '-q', 'origin', 'main')
    expect(await apply(laptop)).toBeUndefined()
    expect(ran()).toBe(true)
    // Asking did not make a full clone shallow.
    expect(git(laptop, 'rev-parse', '--is-shallow-repository')).toBe('false')
  })

  test('the remote is asked, not the checkout’s stale origin/main', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    git(other, 'rm', '-q', INIT)
    git(other, 'commit', '-qm', 'withdrawn')
    git(other, 'push', '-q', 'origin', 'main')
    expectRefused(await apply(laptop), '0001_init.sql (not on that branch)')
  })

  test('a row the ledger has and this older checkout does not is said to be on main', async () => {
    const { remote, laptop } = project()
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    commit(other, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(other, 'push', '-q', 'origin', 'main')
    fs.writeFileSync(process.env.STUB_LEDGER!, '0001_init.sql\n0002_next.sql\n')
    const said: string[] = []
    const { warn } = console
    console.warn = (line: string) => void said.push(line)
    try {
      expect(await apply(laptop)).toBeUndefined()
    } finally {
      console.warn = warn
    }
    expect(said.join('\n')).toMatch(/0002_next\.sql \(on origin\/main \([0-9a-f]{7}\)\)/)
  })

  test('a project in a folder of its repository is compared at that folder', async () => {
    const { laptop } = project()
    commit(laptop, 'apps/shop/db/migrations/0001_shop.sql', 'CREATE TABLE s (id);\n')
    git(laptop, 'push', '-q', 'origin', 'main')
    const shop = install(join(laptop, 'apps', 'shop'))
    expect(await apply(shop)).toBeUndefined()
    write(shop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    calls = []
    fs.rmSync(process.env.STUB_LEDGER!)
    expectRefused(await apply(shop), '0002_next.sql (not on that branch)')
  })

  test('{ branch } names the main branch', async () => {
    const { laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main:release')
    expectRefused(await apply(laptop), '0002_next.sql')
    expect(await apply(laptop, { requireMerged: { branch: 'release' } })).toBeUndefined()
  })

  test('a repository with no remote, or a folder that is no repository, is refused', async () => {
    const lone = install(join(base, 'lone'))
    git(base, 'init', '-q', '-b', 'main', lone)
    commit(lone, INIT, 'CREATE TABLE a (id);\n')
    expectRefused(await apply(lone), 'this repository has no remote')
    fs.rmSync(join(lone, '.git'), { recursive: true })
    expectRefused(await apply(lone), 'the main branch could not be read')
  })

  test('unset, unmerged migrations run: a preview is for exactly those', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    expect(await apply(laptop, {})).toBeUndefined()
    expect(fs.readFileSync(process.env.STUB_LEDGER!, 'utf8')).toContain('0002_next.sql')
  })
})

describe('requireMerged in a CI checkout', () => {
  test('main’s own commit runs, one commit deep and detached', async () => {
    const { remote } = project()
    const ci = ciCheckout(remote, 'main')
    expect(git(ci, 'for-each-ref', 'refs/remotes')).toBe('')
    expect(await apply(ci)).toBeUndefined()
    expect(ran()).toBe(true)
  })

  test('a pull request’s checkout with a new migration is refused', async () => {
    const { remote, laptop } = project()
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main:feature')
    expectRefused(await apply(ciCheckout(remote, 'feature')), '0002_next.sql (not on that branch)')
  })

  test('main having moved on is fetched, and the checkout stays shallow', async () => {
    const { remote, laptop } = project()
    const ci = ciCheckout(remote, 'main')
    commit(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    git(laptop, 'push', '-q', 'origin', 'main')
    expect(await apply(ci)).toBeUndefined()
    expect(git(ci, 'rev-parse', '--is-shallow-repository')).toBe('true')
    expect(git(ci, 'rev-list', '--count', 'FETCH_HEAD')).toBe('1')
  })
})

/** The value a refusal says to set. */
const token = (error: Error | undefined) => /ZBC_ALLOW_UNMERGED='([^']+)'/.exec(error!.message)![1]!

describe('ZBC_ALLOW_UNMERGED', () => {
  test('the value the refusal prints lets exactly those files through', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    process.env.ZBC_ALLOW_UNMERGED = token(await apply(laptop))
    expect(await apply(laptop)).toBeUndefined()
    expect(fs.readFileSync(process.env.STUB_LEDGER!, 'utf8')).toContain('0002_next.sql')
  })

  test('left set, it allows no other file, no other content and no other database', async () => {
    const { laptop } = project()
    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    process.env.ZBC_ALLOW_UNMERGED = token(await apply(laptop))

    write(laptop, 'db/migrations/0003_other.sql', 'DROP TABLE a;\n')
    const error = await apply(laptop)
    expectRefused(error, '0003_other.sql')
    expect(error?.message).not.toContain('0002_next.sql (')
    fs.rmSync(join(laptop, 'db/migrations/0003_other.sql'))

    write(laptop, NEXT, 'DROP TABLE a;\n')
    expectRefused(await apply(laptop), '0002_next.sql')

    write(laptop, NEXT, 'CREATE TABLE b (id TEXT);\n')
    expectRefused(await apply(laptop, { requireMerged: true, databaseName: 'other' }), 'next.sql')
  })
})
