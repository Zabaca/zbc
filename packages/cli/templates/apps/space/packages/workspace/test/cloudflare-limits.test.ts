import { describe, expect, test } from 'bun:test'
import { assertWithinCloudflare, compoundTerms } from '../test-support/cloudflare-limits'

/**
 * WHAT THE GUARD COUNTS (test-support/cloudflare-limits.ts), which every package's SQLite stand-in runs a statement past: the terms of a compound, the bound parameters, the length, and the bytes of a LIKE pattern. The limits are
 * Cloudflare's SQLite's (measured on workerd, in the file's own words); bun's allows far more, so a statement over one passed every test and failed on Cloudflare.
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


describe('what the guard refuses', () => {
  test('six compound terms fail and five pass, of any operator', () => {
    expect(() => assertWithinCloudflare(chain(5), [])).not.toThrow()
    expect(() => assertWithinCloudflare(chain(6), [])).toThrow(/6 compound terms/)
    expect(() => assertWithinCloudflare(chain(6, 'INTERSECT'), [])).toThrow(/6 compound terms/)
  })

  test('more than a hundred bound parameters fail, and a statement past a hundred kilobytes', () => {
    expect(() => assertWithinCloudflare('SELECT 1', Array(101).fill(1))).toThrow(/101 bound parameters/)
    expect(() => assertWithinCloudflare('SELECT 1', Array(100).fill(1))).not.toThrow()
    expect(() => assertWithinCloudflare(`SELECT '${'x'.repeat(100_001)}'`, [])).toThrow(/characters/)
  })

  test('a LIKE pattern counts in bytes, the percent signs and the escapes with it: 50 runs, 51 fails, 17 CJK characters fail', () => {
    const like = (n: number) => `%${'a'.repeat(n - 2)}%`
    expect(() => assertWithinCloudflare(`SELECT 1 WHERE x LIKE ?1 ESCAPE '\\'`, [like(50)])).not.toThrow()
    expect(() => assertWithinCloudflare(`SELECT 1 WHERE x LIKE ?1 ESCAPE '\\'`, [like(51)])).toThrow(/pattern of 51 bytes/)
    expect(() => assertWithinCloudflare('SELECT 1 WHERE x LIKE ?1', [`%${'日'.repeat(16)}%`])).not.toThrow()
    expect(() => assertWithinCloudflare('SELECT 1 WHERE x LIKE ?1', [`%${'日'.repeat(17)}%`])).toThrow(/pattern of 53 bytes/)
  })

  test('the pattern is found by its placeholder: a plain ? by its place, ?N by its number, NOT LIKE and GLOB too, and a bound value that is not a pattern is not counted', () => {
    const long = `%${'a'.repeat(60)}%`
    // The pattern is the second placeholder; the first is a long value that is not one.
    expect(() => assertWithinCloudflare('SELECT 1 WHERE y = ? AND x LIKE ?', [long, '%a%'])).not.toThrow()
    expect(() => assertWithinCloudflare('SELECT 1 WHERE y = ? AND x LIKE ?', ['a', long])).toThrow(/pattern of 62 bytes/)
    expect(() => assertWithinCloudflare('SELECT 1 WHERE y = ?2 AND x NOT LIKE ?1', [long, 'a'])).toThrow(/pattern of 62 bytes/)
    expect(() => assertWithinCloudflare('SELECT 1 WHERE x GLOB ?1', [long])).toThrow(/pattern of 62 bytes/)
    expect(() => assertWithinCloudflare('SELECT 1 WHERE x = ?1', [long])).not.toThrow()
  })

  test('a literal pattern counts too, and a word that is only in a string or a comment is not a LIKE', () => {
    expect(() => assertWithinCloudflare(`SELECT 1 WHERE x LIKE '${'a'.repeat(51)}'`, [])).toThrow(/pattern of 51 bytes/)
    expect(() => assertWithinCloudflare(`SELECT 1 WHERE x LIKE 'tg/%'`, [])).not.toThrow()
    expect(() => assertWithinCloudflare(`SELECT 'x LIKE ?1' -- LIKE ?1`, [long()])).not.toThrow()
  })
})

function long(): string {
  return 'a'.repeat(80)
}
