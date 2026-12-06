import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { sqlOver } from '../test-support/sql-over-sqlite'

// The stand-in for Cloudflare's SQLite refuses what Cloudflare's refuses and bun's takes (the workspace package's test-support/cloudflare-limits.ts counts it): six terms of a compound, a LIKE pattern over 50 bytes.
test("this package's test SQL refuses a compound of six terms and a LIKE pattern of 51 bytes, and takes five and 50", () => {
  const sql = sqlOver(new Database(':memory:'))
  const chain = (n: number): string => Array.from({ length: n }, (_, i) => `SELECT ${i} AS x`).join(' UNION ALL ')
  expect(sql.exec(chain(5)).toArray()).toHaveLength(5)
  expect(() => sql.exec(chain(6))).toThrow(/too many terms in compound SELECT/)
  expect(() => sql.exec("SELECT 1 WHERE 'x' LIKE ?1", `%${'a'.repeat(48)}%`)).not.toThrow()
  expect(() => sql.exec("SELECT 1 WHERE 'x' LIKE ?1", `%${'a'.repeat(49)}%`)).toThrow(/LIKE pattern of 51 bytes/)
})
