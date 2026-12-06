import { describe, expect, test } from 'bun:test'
import { compoundTerms } from '@space/workspace/cloudflare-limits'
import { migrate } from '../src/store/schema'
import { probeSettings, type SettingLook } from '../src/store/setting-probe'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * THE INBOX'S TEST SQL REFUSES WHAT CLOUDFLARE'S SQLITE REFUSES (the workspace package's test-support/cloudflare-limits.ts, counted by its own test/cloudflare-limits.test.ts; this holds that the inbox's harness uses it, and that its schema and the probe are inside it).
 *
 * Bun's SQLite takes a compound statement of 500 terms and a Durable Object's takes 5, so a statement built from a list (0.4.19's look at the settings, a search of six words) passed every test and failed on Cloudflare. Every
 * statement of the store goes through `sqlOver`, which counts first; this holds the count, and that the statements known to grow with their input stay inside it.
 */

const chain = (n: number, op = 'UNION ALL'): string =>
  Array.from({ length: n }, (_, i) => `SELECT ${i} AS x`).join(` ${op} `)

describe('what the harness refuses', () => {
  test('six terms fail and five run, whatever the SQLite under the test allows', () => {
    const { sql } = memoryDatabase()
    expect(sql.exec(chain(5)).toArray()).toHaveLength(5)
    expect(() => sql.exec(chain(6))).toThrow(/too many terms in compound SELECT/)
  })

  test('a LIKE pattern over 50 bytes fails, and one of 50 runs', () => {
    const { sql } = memoryDatabase()
    migrate(sql)
    const like = (bytes: number) => `%${'a'.repeat(bytes - 2)}%`
    expect(() => sql.exec(`SELECT 1 WHERE 'x' LIKE ?1 ESCAPE '\\'`, like(50))).not.toThrow()
    expect(() => sql.exec(`SELECT 1 WHERE 'x' LIKE ?1 ESCAPE '\\'`, like(51))).toThrow(/LIKE pattern of 51 bytes/)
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
