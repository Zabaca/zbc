import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { d1Module } from '../../templates/infra/modules/d1'
import { planInstances } from './plan'

/** A plan of a D1 database: whether it is there, and what its ledger lacks. */

interface D1 {
  databases: Array<{ uuid: string; name: string }>
  /** The names in `d1_migrations`, or undefined while the table is not there. */
  ledger?: string[]
  denied?: boolean
  /** A statement that fails inside an envelope that says it succeeded. */
  broken?: string
  sent: string[]
}

let d1: D1
let projectRoot: string
const realFetch = globalThis.fetch

beforeEach(() => {
  d1 = { databases: [{ uuid: 'db-1', name: 'app' }], ledger: ['0001_a.sql'], sent: [] }
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input))
    const at = url.pathname.replace('/client/v4', '')
    d1.sent.push(`${init?.method ?? 'GET'} ${at} ${init?.body ?? ''}`.trim())
    if (at === '/accounts/acc/d1/database') {
      return Response.json({ success: true, result: d1.databases })
    }
    if (d1.denied) {
      return Response.json(
        { success: false, errors: [{ code: 7403, message: 'not authorized' }] },
        { status: 403 },
      )
    }
    if (d1.broken) {
      return Response.json({ success: true, result: [{ success: false, error: d1.broken }] })
    }
    if (!d1.ledger) {
      const message = 'no such table: d1_migrations: SQLITE_ERROR'
      return Response.json({ success: false, errors: [{ code: 7500, message }] }, { status: 400 })
    }
    const results = d1.ledger.map((name) => ({ name }))
    return Response.json({ success: true, result: [{ success: true, results }] })
  }) as typeof fetch
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-plan-d1-'))
  fs.mkdirSync(path.join(projectRoot, 'migrations'))
  for (const file of ['0001_a.sql', '0002_b.sql']) {
    fs.writeFileSync(path.join(projectRoot, 'migrations', file), 'SELECT 1')
  }
})

afterEach(() => {
  globalThis.fetch = realFetch
  fs.rmSync(projectRoot, { recursive: true, force: true })
})

async function planDatabase(config: Record<string, unknown> = {}) {
  const instance = d1Module.instance({
    name: 'db',
    config: { accountId: 'acc', databaseName: 'app', migrationsDir: 'migrations', ...config },
  })
  const result = await planInstances([instance], {
    secrets: { CLOUDFLARE_API_TOKEN: 'deploy-token-value' },
    projectRoot,
  })
  return result.instances[0]!
}

const lines = (plan: Awaited<ReturnType<typeof planDatabase>>) =>
  plan.steps.map((step) => `${step.action} ${step.what}`)

const writes = () =>
  d1.sent.filter(
    (request) => !request.startsWith('GET ') && !request.includes('SELECT name FROM d1_migrations'),
  )

describe('a d1 plan', () => {
  test('lists the migrations the ledger lacks, and applies none', async () => {
    const plan = await planDatabase()

    expect(plan.reason).toBeUndefined()
    expect(plan.status).toBe('change')
    expect(lines(plan)).toEqual([
      'keep database app',
      'create migration 0002_b.sql',
      'keep 1 migration(s)',
    ])
    expect(d1.sent).toContain(
      'POST /accounts/acc/d1/database/db-1/query {"sql":"SELECT name FROM d1_migrations ORDER BY id"}',
    )
    expect(writes()).toEqual([])
  })

  test('nothing pending and no statements is nothing to change', async () => {
    d1.ledger = ['0001_a.sql', '0002_b.sql']

    expect((await planDatabase()).status).toBe('none')
  })

  test('a database with no ledger yet lacks every migration', async () => {
    d1.ledger = undefined

    expect(lines(await planDatabase())).toEqual([
      'keep database app',
      'create migration 0001_a.sql',
      'create migration 0002_b.sql',
    ])
  })

  test('a database that is not there is created, and no ledger is asked for', async () => {
    d1.databases = []

    const plan = await planDatabase({ statements: ['CREATE TABLE IF NOT EXISTS t (id TEXT)'] })

    expect(lines(plan)).toEqual([
      'create database app',
      'create migration 0001_a.sql',
      'create migration 0002_b.sql',
      'create 1 statement(s)',
    ])
    expect(d1.sent).toHaveLength(1)
  })

  test('a ledger that could not be read is not no change', async () => {
    d1.denied = true

    const plan = await planDatabase()

    expect(plan.status).toBe('unknown')
    expect(lines(plan)).toEqual(['keep database app', 'unknown migrations'])
  })

  test('a statement that failed inside a successful answer is not an empty ledger', async () => {
    d1.broken = 'D1 is overloaded'

    const plan = await planDatabase()

    expect(plan.status).toBe('unknown')
    expect(lines(plan)).toEqual(['keep database app', 'unknown migrations'])
  })

  test('a wrangler named and not installed is refused, as apply refuses it', async () => {
    d1.ledger = ['0001_a.sql', '0002_b.sql']

    const plan = await planDatabase({ wranglerWorkdir: 'packages/api' })

    expect(plan.status).toBe('unknown')
    expect(plan.reason).toContain('has no wrangler installed')
  })

  test('requireMerged without a folder is refused, as apply refuses it', async () => {
    const plan = await planDatabase({ migrationsDir: undefined, requireMerged: true })

    expect(plan.status).toBe('unknown')
    expect(plan.reason).toContain('requireMerged guards the files of migrationsDir')
  })

  test('with requireMerged, whether what is pending is merged is not told', async () => {
    const plan = await planDatabase({ requireMerged: true })

    expect(plan.status).toBe('unknown')
    expect(lines(plan)).toEqual([
      'keep database app',
      'create migration 0002_b.sql',
      'unknown whether they are merged',
      'keep 1 migration(s)',
    ])
  })

  test('with requireMerged and nothing pending, an apply still asks git', async () => {
    d1.ledger = ['0001_a.sql', '0002_b.sql']

    const plan = await planDatabase({ requireMerged: true })

    expect(plan.status).toBe('unknown')
    expect(lines(plan)).toEqual([
      'keep database app',
      'unknown whether they are merged',
      'keep 2 migration(s)',
    ])
  })

  test('statements replayed on a database that is there are not compared', async () => {
    const plan = await planDatabase({
      migrationsDir: undefined,
      statements: ['CREATE TABLE IF NOT EXISTS t (id TEXT)'],
      additiveColumns: [{ table: 't', column: 'c', definition: 'TEXT' }],
    })

    expect(lines(plan)).toEqual([
      'keep database app',
      'unknown 1 statement(s)',
      'unknown column t.c',
    ])
    expect(writes()).toEqual([])
  })
})
