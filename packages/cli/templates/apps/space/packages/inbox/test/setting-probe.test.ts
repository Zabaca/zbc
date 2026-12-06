import { describe, expect, test } from 'bun:test'
import { prefixRange } from '../src/store/prefix-range'
import { migrate } from '../src/store/schema'
import { probeSettings } from '../src/store/setting-probe'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * THE ONE STATEMENT A WORK REQUEST LOOKS AT THE SETTINGS WITH (src/store/setting-probe.ts). It must say what the statements it stands in for said, whatever else the table holds, and answer from the key's index and never a scan:
 * the same keys as a range of their own, in the order a statement of their own sorted them, and an empty family exactly when a range of its own found nothing.
 */

const store = () => {
  const { db, sql } = memoryDatabase()
  migrate(sql)
  const put = (key: string, value: string, at: string) =>
    db.run(`INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, 't')`, [key, value, at])
  return { db, sql, put }
}

describe('the probe says what a range of its own would have said', () => {
  test('a family holds a row exactly when its range does, and keys that only share its beginning are not in it', () => {
    const { sql, put } = store()
    for (const key of [
      'texts-fill:a',
      'texts-fillx',
      'texts-fill',
      'texts-left-out:a',
      'texts-media-read:a',
      'texts-send:a',
    ])
      put(key, 'v', '2026-12-01T00:00:00.000Z')
    const got = probeSettings(sql, [
      { name: 'fill', look: 'any', prefix: 'texts-fill:' },
      { name: 'left', look: 'any', prefix: 'texts-left-out:' },
      { name: 'files', look: 'any', prefix: 'texts-media-owed:' },
      { name: 'reads', look: 'any', prefix: 'texts-read-owed:' },
      { name: 'sends', look: 'any', prefix: 'texts-send:' },
    ])
    expect(['fill', 'left', 'files', 'reads', 'sends'].map((n) => got.holds(n))).toEqual([
      true,
      true,
      false,
      false,
      true,
    ])
  })

  test('the rows of a family come back oldest update first, then by key, as a statement of their own sorted them', () => {
    const { db, sql, put } = store()
    put('texts-left-out:c', 'v3', '2026-12-01T00:00:03.000Z')
    put('texts-left-out:b', 'v1', '2026-12-01T00:00:01.000Z')
    put('texts-left-out:z', 'v1', '2026-12-01T00:00:01.000Z')
    put('texts-left-out:a', 'v2', '2026-12-01T00:00:02.000Z')
    put('texts-fill:q', 'other', '2026-12-01T00:00:00.000Z')
    const own = db
      .query(`SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`)
      .all(...prefixRange('texts-left-out:')) as { key: string; value: string }[]
    const got = probeSettings(sql, [
      { name: 'fill', look: 'any', prefix: 'texts-fill:' },
      { name: 'left', look: 'rows', prefix: 'texts-left-out:' },
    ])
    expect(got.rows('left')).toEqual(own)
    expect(own.map((r) => r.key)).toEqual([
      'texts-left-out:b',
      'texts-left-out:z',
      'texts-left-out:a',
      'texts-left-out:c',
    ])
    expect(got.holds('left')).toBe(true)
  })

  test('one key is its value, or null; an empty value is a value', () => {
    const { sql, put } = store()
    put('bridge-files-none:texts:m1', '17', '2026-12-01T00:00:00.000Z')
    put('bridge-files-none:texts:m2', '', '2026-12-01T00:00:00.000Z')
    const got = probeSettings(sql, [
      { name: 'one', look: 'value', key: 'bridge-files-none:texts:m1' },
      { name: 'empty', look: 'value', key: 'bridge-files-none:texts:m2' },
      { name: 'none', look: 'value', key: 'bridge-files-none:texts:m3' },
    ])
    expect([got.value('one'), got.value('empty'), got.value('none')]).toEqual(['17', '', null])
  })

  test('the newest conversation is its rowid, and 0 for a store with none', () => {
    const { db, sql } = store()
    const ask = () => probeSettings(sql, [{ name: 'newest', look: 'newest-conversation' }]).newest('newest')
    expect(ask()).toBe(0)
    db.run(`INSERT INTO conversation (id, created_at, last_activity_at) VALUES ('c1', 't', 't')`)
    expect(ask()).toBe(1)
  })

  test('a family a later step wrote into is not the empty one the first read found', () => {
    const { sql } = store()
    const got = probeSettings(sql, [{ name: 'files', look: 'any', prefix: 'texts-media-owed:' }])
    expect(got.holds('files')).toBe(false)
    got.noteHolds('files')
    expect(got.holds('files')).toBe(true)
  })

  test('a name nobody asked about is a mistake, not an empty family', () => {
    const { sql } = store()
    const got = probeSettings(sql, [{ name: 'files', look: 'any', prefix: 'texts-media-owed:' }])
    expect(() => got.holds('sends')).toThrow()
    expect(() => got.noteHolds('sends')).toThrow()
    expect(probeSettings(sql, []).rows).toBeDefined()
  })
})

describe('the probe is answered from the key’s index', () => {
  test('every branch of the statement is a search of the index and none is a scan of the table', () => {
    const { db, sql } = store()
    let statement = ''
    let bound: unknown[] = []
    probeSettings(
      {
        exec: (query: string, ...bindings: unknown[]) => {
          statement = query
          bound = bindings
          return sql.exec(query, ...bindings)
        },
      },
      [
        { name: 'a', look: 'any', prefix: 'telegram-send:' },
        { name: 'b', look: 'rows', prefix: 'texts-left-out:' },
        { name: 'c', look: 'value', key: 'bridge-files-none:telegram:x' },
        { name: 'd', look: 'newest-conversation' },
      ],
    )
    const plan = (db.query(`EXPLAIN QUERY PLAN ${statement}`).all(...(bound as never[])) as { detail: string }[]).map(
      (r) => r.detail,
    )
    // However the SQLite in use words a step (an EXISTS branch is "SEARCH setting EXISTS USING COVERING INDEX ..." in some), each step on the table is a search of the key's own index, and none is a scan.
    const onSetting = plan.filter((p) => /\bsetting\b/.test(p))
    expect(onSetting.length).toBeGreaterThanOrEqual(3)
    for (const step of onSetting) {
      expect(step).toMatch(/^SEARCH setting\b/)
      expect(step).toMatch(/USING (COVERING )?INDEX sqlite_autoindex_setting_1\b/)
    }
    expect(plan.join(' | ')).not.toMatch(/SCAN setting/)
  })
})
