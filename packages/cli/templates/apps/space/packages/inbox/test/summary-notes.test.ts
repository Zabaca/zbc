import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { asker, harness, madeAgain, OWNER } from '../test-support/harness'
import { aMinuteLater, objectOver, telegramAsk, world } from '../test-support/quiet-world'
import { estimating } from '../test-support/rows-estimate'
import { sqlOver } from '../test-support/sql-over-sqlite'

/**
 * THE SUMMARY'S NOTES (`summary_meta`: the rules, the team, the addresses inside, whether a build is under way) ARE READ ONCE, NOT FOR EVERY SETTLE. A menu read on a real install ran 40 of these reads and a people read 17, because every
 * settle asks for four and a page's read settles a dozen times. They are kept while nothing has written the table, and read again after anything that has, however it was written and even by a transaction that was undone.
 */

const NOTE_READ = /^SELECT value FROM summary_meta WHERE key = \?1$/

describe('a request reads the summary’s notes few times, not once for every settle', () => {
  test('the menu, the people and the bridges’ asks, on the real object, each ask for any one note once at most', async () => {
    const w = await world(1)
    const db = w.h.db as unknown as Database
    const first = await objectOver(sqlOver(db), db)
    await first.call('telegramWork', [telegramAsk])
    aMinuteLater(db)
    const meter = estimating(db, sqlOver(db))
    const object = await objectOver(meter.sql, db)
    const reads = () => meter.take().filter((s) => NOTE_READ.test(s.query)).length
    reads()
    await object.call('readNavigation', [asker(OWNER)])
    // Four notes a settle ask for (and the team's, set by the menu itself): once each, however often a request settles.
    expect(reads()).toBeLessThanOrEqual(8)
    await object.call('readPeople', [asker(OWNER)])
    expect(reads()).toBeLessThanOrEqual(4)
    await object.call('readNavigation', [asker(OWNER)])
    expect(reads()).toBeLessThanOrEqual(2)
    await object.call('telegramWork', [telegramAsk])
    expect(reads()).toBeLessThanOrEqual(1)
  }, 120_000)
})

describe('a note is never answered from before a write', () => {
  /** The team sets the menu last kept: a note nothing but the menu writes, so a read of it settles nothing. */
  const sets = (h: ReturnType<typeof harness>) =>
    (h.inbox as unknown as { keeperOf: () => { teamSets: () => string[][] } }).keeperOf().teamSets()
  const sql = (h: ReturnType<typeof harness>) =>
    (h.inbox as unknown as { sql: { exec: (q: string, ...b: unknown[]) => unknown } }).sql
  const put = (h: ReturnType<typeof harness>, v: string) =>
    sql(h).exec(`INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('team_sets', ?1)`, v)

  test('one written by a statement of the store is read as it was written', () => {
    const h = harness()
    put(h, '[["a"]]')
    expect(sets(h)).toEqual([['a']])
    put(h, '[["b"]]')
    expect(sets(h)).toEqual([['b']])
    sql(h).exec(`UPDATE summary_meta SET value = '[["c"]]' WHERE key = 'team_sets'`)
    expect(sets(h)).toEqual([['c']])
    sql(h).exec(`/* a comment */ UPDATE summary_meta SET value = '[["d"]]' WHERE key = 'team_sets'`)
    expect(sets(h)).toEqual([['d']])
    sql(h).exec(
      `WITH x AS (SELECT '[["e"]]' AS v) UPDATE summary_meta SET value = (SELECT v FROM x) WHERE key = 'team_sets'`,
    )
    expect(sets(h)).toEqual([['e']])
    sql(h).exec(`DELETE FROM summary_meta WHERE key = 'team_sets'`)
    expect(sets(h)).toEqual([])
  })

  test('one written in a transaction that was undone is read as the database has it', () => {
    const h = harness()
    put(h, '[["kept"]]')
    expect(sets(h)).toEqual([['kept']])
    const inbox = h.inbox as unknown as { kept: <T>(fn: () => T) => T }
    expect(() =>
      inbox.kept(() => {
        put(h, '[["undone"]]')
        // Read inside the transaction, as a settle does: the note is now 'undone', and kept so.
        expect(sets(h)).toEqual([['undone']])
        throw new Error('the transaction ends in an error')
      }),
    ).toThrow('ends in an error')
    expect(h.db.query(`SELECT value FROM summary_meta WHERE key = 'team_sets'`).get()).toEqual({ value: '[["kept"]]' })
    expect(sets(h)).toEqual([['kept']])
  })

  test('one the store did not write itself (a migration, a restore) is read after the object is made again, not before', () => {
    const h = harness()
    put(h, '[["a"]]')
    expect(sets(h)).toEqual([['a']])
    h.db.run(`UPDATE summary_meta SET value = '[["behind"]]' WHERE key = 'team_sets'`)
    // Nothing of the store's own wrote it, so it is not known: that is what the runtime's new object is for.
    expect(sets(h)).toEqual([['a']])
    madeAgain(h)
    expect(sets(h)).toEqual([['behind']])
  })
})
