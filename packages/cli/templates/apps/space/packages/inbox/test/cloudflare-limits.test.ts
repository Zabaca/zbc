import { describe, expect, test } from 'bun:test'
import { migrate } from '../src/store/schema'
import { probeSettings, type SettingLook } from '../src/store/setting-probe'
import { assertWithinCloudflare, compoundTerms } from '../test-support/cloudflare-limits'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * THE TEST SQL REFUSES WHAT CLOUDFLARE'S SQLITE REFUSES (test-support/cloudflare-limits.ts).
 *
 * Bun's SQLite takes a compound statement of 500 terms and a Durable Object's takes 5, so a statement built from a list (0.4.19's look at the settings, a search of six words) passed every test and failed on Cloudflare. Every
 * statement of the store goes through `sqlOver`, which counts first; this holds the count, and that the statements known to grow with their input stay inside it.
 */

const chain = (n: number, op = 'UNION ALL'): string =>
  Array.from({ length: n }, (_, i) => `SELECT ${i} AS x`).join(` ${op} `)

describe('the terms of a compound statement', () => {
  test('a plain statement is one term, a chain is its length', () => {
    expect(compoundTerms('SELECT 1')).toBe(1)
    expect(compoundTerms(chain(2))).toBe(2)
    expect(compoundTerms(chain(5, 'UNION'))).toBe(5)
    expect(compoundTerms(chain(6, 'INTERSECT'))).toBe(6)
    expect(compoundTerms(chain(7, 'EXCEPT'))).toBe(7)
    expect(compoundTerms(`${chain(3)} union all select 9 intersect select 10`)).toBe(5)
  })

  test('a subquery is a chain of its own, as SQLite counts it, and the longest in the statement is the answer', () => {
    expect(compoundTerms(`SELECT * FROM (${chain(4)}) UNION ALL SELECT 1`)).toBe(4)
    expect(compoundTerms(`SELECT x FROM (${chain(3)}) a, (${chain(6)}) b`)).toBe(6)
    expect(compoundTerms(`SELECT 1 WHERE x IN (SELECT 1 UNION SELECT 2) AND y IN (SELECT 1)`)).toBe(2)
  })

  test('the words in a string, a quoted name or a comment are not operators, and a semicolon starts another statement', () => {
    expect(compoundTerms(`SELECT 'a UNION b UNION c UNION d UNION e UNION f UNION g'`)).toBe(1)
    expect(compoundTerms(`SELECT "union" FROM t -- UNION UNION UNION UNION UNION UNION\n`)).toBe(1)
    expect(compoundTerms(`/* UNION UNION UNION UNION UNION UNION */ SELECT 1`)).toBe(1)
    expect(compoundTerms(`SELECT 1 UNION SELECT 2; SELECT 1 UNION SELECT 2 UNION SELECT 3`)).toBe(3)
  })
})

describe('what the harness refuses', () => {
  test('six terms fail and five run, whatever the SQLite under the test allows', () => {
    const { sql } = memoryDatabase()
    expect(sql.exec(chain(5)).toArray()).toHaveLength(5)
    expect(() => sql.exec(chain(6))).toThrow(/too many terms in compound SELECT/)
    expect(() => assertWithinCloudflare(chain(6, 'INTERSECT'), [])).toThrow(/6 compound terms/)
  })

  test('more than a hundred bound parameters fail, and a statement past a hundred kilobytes', () => {
    expect(() => assertWithinCloudflare('SELECT 1', Array(101).fill(1))).toThrow(/101 bound parameters/)
    expect(() => assertWithinCloudflare('SELECT 1', Array(100).fill(1))).not.toThrow()
    expect(() => assertWithinCloudflare(`SELECT '${'x'.repeat(100_001)}'`, [])).toThrow(/characters/)
  })

  test("every statement of the schema is inside the limit: the triggers' own chains, which a migration makes", () => {
    const { sql } = memoryDatabase()
    expect(() => migrate(sql)).not.toThrow()
  })
})

describe('the look at the settings does not grow into a compound', () => {
  test('forty looks of every kind are still one statement of one term, with a bound value for each range', () => {
    const { sql } = memoryDatabase()
    migrate(sql)
    const looks: SettingLook[] = Array.from({ length: 40 }, (_, i): SettingLook => {
      const kind = i % 4
      if (kind === 0) return { name: `any${i}`, look: 'any', prefix: `any-${i}:` }
      if (kind === 1) return { name: `rows${i}`, look: 'rows', prefix: `rows-${i}:` }
      if (kind === 2) return { name: `value${i}`, look: 'value', key: `value-${i}` }
      return { name: `newest${i}`, look: 'newest-conversation' }
    })
    const ran: string[] = []
    const probe = probeSettings(
      {
        exec: (q, ...b) => {
          ran.push(q)
          return sql.exec(q, ...b)
        },
      },
      looks,
    )
    expect(ran).toHaveLength(1)
    expect(compoundTerms(ran[0] as string)).toBe(1)
    expect(probe.holds('any0')).toBe(false)
    expect(probe.rows('rows1')).toEqual([])
    expect(probe.newest('newest3')).toBe(0)
  })
})
