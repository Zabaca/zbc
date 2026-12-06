import { expect, test } from 'bun:test'
import { memSql } from './helpers'

// The stand-in for Cloudflare's SQLite refuses what Cloudflare's refuses and bun's takes (the workspace package's test-support/cloudflare-limits.ts counts it): six terms of a compound, a LIKE pattern over 50 bytes.
test("Meet's test SQL refuses a compound of six terms and a LIKE pattern of 51 bytes, and takes five and 50", () => {
  const sql = memSql()
  const chain = (n: number): string => Array.from({ length: n }, (_, i) => `SELECT ${i} AS x`).join(' UNION ALL ')
  expect(sql.all(chain(5))).toHaveLength(5)
  expect(() => sql.all(chain(6))).toThrow(/6 compound terms/)
  expect(() => sql.all("SELECT 1 WHERE 'x' LIKE ?1", `%${'a'.repeat(48)}%`)).not.toThrow()
  expect(() => sql.all("SELECT 1 WHERE 'x' LIKE ?1", `%${'a'.repeat(49)}%`)).toThrow(/LIKE pattern of 51 bytes/)
})
