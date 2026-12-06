// What the object reads, named: the rows each call and alarm read are summed from the cursors, a run over HEAVY_ROWS is one log line (its name and the count), and the daily pass logs the tables' counts.
import { Database } from 'bun:sqlite'
import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { HEAVY_ROWS, logIfHeavy, logStepIfHeavy, logTotalIfHeavy, meteredSql, RowsRead } from '../src/rows-read'
import type { InboxSql, SqlCursor } from '../src/store/schema'
import { deferredStart } from '../test-support/deferred-start'
import { asker, OWNER } from '../test-support/harness'
import { sqlOver } from '../test-support/sql-over-sqlite'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

/** SQL whose cursors count as Cloudflare's do: what a write read is known at once, what a select read only once it is read through. */
function counting(perSelect: number, perWrite = 0): InboxSql {
  return {
    exec(query: string): SqlCursor {
      const select = /^\s*select\b/i.test(query)
      let read = select ? 0 : perWrite
      const through = () => {
        read = select ? perSelect : perWrite
      }
      return {
        toArray: () => {
          through()
          return []
        },
        one: () => {
          through()
          return { n: 0 }
        },
        rowsWritten: 0,
        get rowsRead() {
          return read
        },
      }
    },
  }
}

describe('the rows read are summed from the cursors', () => {
  test('a select counts once it is read through, a write at once, and a cursor read twice counts once', () => {
    const rows = new RowsRead()
    const sql = meteredSql(counting(40, 7), rows)
    const mark = rows.mark()
    const cursor = sql.exec('SELECT 1')
    expect(rows.since(mark)).toBe(0)
    cursor.toArray()
    cursor.toArray()
    expect(rows.since(mark)).toBe(40)
    sql.exec('UPDATE t SET x = 1')
    expect(rows.since(mark)).toBe(47)
    sql.exec('SELECT 2').one()
    expect(rows.since(mark)).toBe(87)
  })

  test('a cursor with no count (the test SQL) adds nothing, and what the cursor answers is untouched', () => {
    const rows = new RowsRead()
    const metered = meteredSql(sqlOver(new Database(':memory:')), rows)
    metered.exec('CREATE TABLE t (n INTEGER)')
    const wrote = metered.exec('INSERT INTO t VALUES (1), (2)')
    expect(wrote.rowsWritten).toBe(2)
    expect(metered.exec('SELECT n FROM t ORDER BY n').toArray()).toEqual([{ n: 1 }, { n: 2 }])
    expect(metered.exec('SELECT count(*) AS n FROM t').one()).toEqual({ n: 2 })
    expect(rows.since(0)).toBe(0)
  })
})

describe('the rows written are summed from the cursors too, for the call that tells the pages only when it stored something', () => {
  test('a write counts at once, a write that changed nothing counts nothing, a select counts nothing, and a returning write counts as it is read', () => {
    const rows = new RowsRead()
    const metered = meteredSql(sqlOver(new Database(':memory:')), rows)
    metered.exec('CREATE TABLE t (n INTEGER PRIMARY KEY, v TEXT)')
    const mark = rows.markWritten()
    metered.exec('SELECT n FROM t').toArray()
    expect(rows.writtenSince(mark)).toBe(0)
    metered.exec(`INSERT INTO t (n, v) VALUES (1, 'a'), (2, 'b')`)
    expect(rows.writtenSince(mark)).toBe(2)
    metered.exec(`UPDATE t SET v = 'z' WHERE n = 99`)
    metered.exec(`INSERT OR IGNORE INTO t (n, v) VALUES (1, 'again')`)
    expect(rows.writtenSince(mark)).toBe(2)
    metered.exec(`UPDATE t SET v = 'y' WHERE n = 1`).toArray()
    expect(rows.writtenSince(mark)).toBe(3)
  })

  test('a cursor whose count grows as it is read (a returning write) is counted once for each row, and a cursor read twice counts once', () => {
    const rows = new RowsRead()
    let written = 0
    const sql: InboxSql = {
      exec: () => ({
        toArray: () => {
          written = 4
          return []
        },
        one: () => ({}),
        get rowsWritten() {
          return written
        },
      }),
    }
    const metered = meteredSql(sql, rows)
    const mark = rows.markWritten()
    const cursor = metered.exec('UPDATE t SET x = 1 RETURNING x')
    expect(rows.writtenSince(mark)).toBe(0)
    cursor.toArray()
    cursor.toArray()
    expect(rows.writtenSince(mark)).toBe(4)
  })

  test('a call sees only what was written since its own mark', () => {
    const rows = new RowsRead()
    const metered = meteredSql(sqlOver(new Database(':memory:')), rows)
    metered.exec('CREATE TABLE t (n INTEGER)')
    metered.exec('INSERT INTO t VALUES (1)')
    const mark = rows.markWritten()
    expect(rows.writtenSince(mark)).toBe(0)
    metered.exec('INSERT INTO t VALUES (2)')
    expect(rows.writtenSince(mark)).toBe(1)
  })
})

describe('a run over the threshold is one line, with a name and a count', () => {
  test('at the threshold nothing is said; over it, one line says which and how many, and nothing else', () => {
    const said: string[] = []
    logIfHeavy('call listQueueFacts', HEAVY_ROWS, (l) => said.push(l))
    expect(said).toEqual([])
    logIfHeavy('call listQueueFacts', HEAVY_ROWS + 1, (l) => said.push(l))
    expect(said).toEqual(['inbox: call listQueueFacts read 5001 rows'])
  })

  test('the threshold is 5,000 rows', () => {
    expect(HEAVY_ROWS).toBe(5_000)
  })

  test('a step and a whole read are worded so that they are not added: the step says it is a step of its read, the whole says it holds its steps', () => {
    const said: string[] = []
    logStepIfHeavy('call spaceRowCounts', 'readNavigation', HEAVY_ROWS, (l) => said.push(l))
    logTotalIfHeavy('call readNavigation', HEAVY_ROWS, (l) => said.push(l))
    expect(said).toEqual([])
    logStepIfHeavy('call spaceRowCounts', 'readNavigation', 11_200, (l) => said.push(l))
    logTotalIfHeavy('call readNavigation', 28_800, (l) => said.push(l))
    expect(said).toEqual([
      'inbox: call spaceRowCounts read 11200 rows, a step of readNavigation',
      'inbox: call readNavigation read 28800 rows in all, its steps included (logged apart too, not on top of this)',
    ])
  })
})

interface Called {
  alarm(): Promise<void>
  call(method: string, args: unknown[]): Promise<unknown>
}
let InboxDO: new (ctx: unknown, env: unknown) => Called

beforeAll(async () => {
  InboxDO = ((await import('../src/durable')) as unknown as { InboxDO: typeof InboxDO }).InboxDO
})

/** The real object over a real SQLite, whose cursors report `perSelect` rows read for each select. */
async function made(perSelect: number) {
  const start = deferredStart()
  const db = new Database(':memory:')
  db.run('PRAGMA foreign_keys = ON')
  const base = sqlOver(db)
  const sql: InboxSql = {
    exec(query: string, ...bindings: unknown[]): SqlCursor {
      const cursor = base.exec(query, ...bindings)
      return {
        toArray: () => cursor.toArray(),
        one: () => cursor.one(),
        rowsWritten: cursor.rowsWritten,
        rowsRead: /^\s*select\b/i.test(query) ? perSelect : 0,
      }
    },
  }
  const ctx = {
    storage: {
      sql,
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
    waitUntil: () => {},
  }
  const live = { idFromName: (n: string) => n, get: () => ({ tell: () => {}, openPeople: () => [] }) }
  const object = new InboxDO(ctx, { LIVE: live })
  await start.started()
  return object
}

describe('the object names what is heavy', () => {
  let spy: { mockRestore: () => void } | null = null
  const logged = () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    spy = log
    return log
  }
  afterEach(() => spy?.mockRestore())

  test('a call that reads over the threshold is named, with its method and the rows, and nothing it was given', async () => {
    const object = await made(3_000)
    const log = logged()
    // Several selects, 3,000 rows each as reported.
    await object.call('telegramMailboxes', [])
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('read'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^inbox: call telegramMailboxes read \d+ rows$/)
    expect(Number(/read (\d+) rows/.exec(lines[0] as string)?.[1])).toBeGreaterThan(5_000)
  })

  test('calls started together are each named for their own rows: the same lines as when they run one after another', async () => {
    const names = ['listDrafts', 'textsMailboxes', 'jmapMailboxes', 'cloudflareMailboxes', 'telegramMailboxes'] as const
    const lines = async (together: boolean) => {
      const object = await made(3_000)
      const log = logged()
      if (together) await Promise.all(names.map((n) => object.call(n, [])))
      else for (const n of names) await object.call(n, [])
      const said = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: call '))
      log.mockRestore()
      return said.sort()
    }
    const alone = await lines(false)
    expect(alone.length).toBeGreaterThan(0)
    expect(await lines(true)).toEqual(alone)
  })

  test('a space read that runs in the object is named for all its steps, and each step for its own: a read of steps that are each under the threshold is still one line', async () => {
    // 200 rows a select: every step is under 5,000, and the page read made of them is over it.
    const object = await made(200)
    const log = logged()
    const answer = await object.call('readNavigation', [asker(OWNER)])
    expect(answer).toMatchObject({ ok: true })
    const said = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: call '))
    const whole = said.filter((l) => l.includes(' in all, '))
    expect(whole).toHaveLength(1)
    expect(whole[0]).toMatch(/^inbox: call readNavigation read \d+ rows in all, its steps included/)
    expect(Number(/read (\d+) rows/.exec(whole[0] as string)?.[1])).toBeGreaterThan(HEAVY_ROWS)
    // No step was over the threshold: the whole is in a line that no step is.
    expect(said.filter((l) => l.includes('a step of'))).toEqual([])
  })

  test('the steps over the threshold are named too, as steps of their read, and a step is never the read: the total holds them, once', async () => {
    const object = await made(3_000)
    const log = logged()
    await object.call('readNavigation', [asker(OWNER)])
    const said = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: call '))
    const steps = said.filter((l) => l.includes(', a step of readNavigation'))
    const whole = said.filter((l) => l.includes(' in all, '))
    expect(whole).toHaveLength(1)
    expect(steps.length).toBeGreaterThan(0)
    // Every line is either a step (a step of its read) or the whole (in all), never a bare line a reader could take for a call of the Worker's.
    expect(said).toHaveLength(steps.length + whole.length)
    const rowsOf = (l: string) => Number(/ read (\d+) rows/.exec(l)?.[1])
    const stepRows = steps.reduce((n, l) => n + rowsOf(l), 0)
    // The whole holds every step that was named and the ones under the threshold, and each row once.
    expect(rowsOf(whole[0] as string)).toBeGreaterThanOrEqual(stepRows)
  })

  test('a call of the Worker that is not a space read has no steps and is named as it was', async () => {
    const object = await made(3_000)
    const log = logged()
    await object.call('telegramMailboxes', [])
    const said = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: call '))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/^inbox: call telegramMailboxes read \d+ rows$/)
  })

  test('a call that reads little is not named', async () => {
    const object = await made(1)
    const log = logged()
    await object.call('telegramMailboxes', [])
    expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('read'))).toEqual([])
  })

  test('an alarm that reads over the threshold is named', async () => {
    const object = await made(3_000)
    const log = logged()
    await object.alarm()
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: alarm read'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^inbox: alarm read \d+ rows$/)
  })

  test('the daily pass logs how many rows each table holds: numbers under names', async () => {
    const object = await made(1)
    const log = logged()
    await object.call('runDaily', [])
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: table counts '))
    expect(lines).toHaveLength(1)
    const counts = JSON.parse((lines[0] as string).slice('inbox: table counts '.length)) as Record<string, unknown>
    for (const table of ['setting', 'message', 'conversation', 'participant', 'identity'])
      expect(typeof counts[table]).toBe('number')
    expect(Object.values(counts).every((n) => typeof n === 'number')).toBe(true)
  })

  test('only the daily pass logs them', async () => {
    const object = await made(1)
    const log = logged()
    await object.call('telegramMailboxes', [])
    await object.alarm()
    expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('inbox: table counts'))).toEqual([])
  })
})

describe('a call or an alarm that waits is named for its own rows, not for the calls that ran in its wait', () => {
  test('the rows claimed by calls that returned at once are taken out of what a waiting alarm read', () => {
    const rows = new RowsRead()
    const alarm = rows.markOwn()
    rows.add(285) // the alarm's own reads, before it waits
    // While it waits on the network two reads run, each taken the moment its method returns and claimed.
    for (const read of [17_484, 8_141]) {
      const call = rows.markOwn()
      rows.add(read)
      rows.claim(rows.ownSince(call))
    }
    rows.add(10) // and its own again after the wait
    expect(rows.since(0)).toBe(285 + 17_484 + 8_141 + 10)
    expect(rows.ownSince(alarm)).toBe(295)
  })

  test('a call that returned at once is named for exactly its own rows, and claims them once', () => {
    const rows = new RowsRead()
    rows.add(1_000)
    const call = rows.markOwn()
    rows.add(40)
    const own = rows.ownSince(call)
    rows.claim(own)
    expect(own).toBe(40)
    // A later reading of the same window finds them claimed.
    expect(rows.ownSince(call)).toBe(0)
  })
})

describe('the rows written that a page shows are the rows written less the stamps', () => {
  test('a stamp is written and not shown, and a call that wrote only stamps shows nothing', () => {
    const rows = new RowsRead()
    const mark = rows.markShown()
    rows.addWritten(2)
    rows.addStamped(2)
    expect(rows.shownSince(mark)).toBe(0)
    rows.addWritten(3)
    expect(rows.shownSince(mark)).toBe(3)
    expect(rows.writtenSince(0)).toBe(5)
  })
})
