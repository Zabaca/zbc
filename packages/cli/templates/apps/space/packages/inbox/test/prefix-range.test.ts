import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { prefixRange } from '../src/store/prefix-range'
import { SCHEDULE_PREFIX, SEND_NOTE_PREFIX, SEND_WATCH_PREFIX } from '../src/store/schedule'
import { migrate } from '../src/store/schema'
import { COMPOSE_PREFIX } from '../src/store/space'
import {
  BACK_READ_PREFIX,
  MEDIA_READ_PREFIX,
  OPEN_CHAT_PREFIX,
  READ_AGAIN_NONE_PREFIX,
  READ_OWED_PREFIX,
  SEND_OWED_PREFIX,
  VIDEO_LIMIT_PASS_PREFIX,
} from '../src/store/telegram'
import {
  FILL_PREFIX,
  LEFT_OUT_PREFIX,
  TEXTS_MEDIA_OWED_PREFIX,
  TEXTS_MEDIA_READ_PREFIX,
  TEXTS_READ_OWED_PREFIX,
  TEXTS_SEND_OWED_PREFIX,
} from '../src/store/texts'
import { MEDIA_DROP_PREFIX, MEDIA_OWED_PREFIX } from '../src/telegram/media'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * Every lookup of `setting` by a key prefix is a key range (src/store/prefix-range.ts), which SQLite answers from the key's index, where `key LIKE 'prefix%'` read every row of the table. These tests hold the two
 * things that make the change safe: the range finds exactly what LIKE found, for every prefix the code uses, and no lookup of the table by a prefix is left to LIKE (or to a scan).
 */

/** Every prefix a statement of the store looks `setting` up by, under the name the code gives it: a new use of `prefixRange` with a name that is not here fails the last tests of this file until it is added. */
const USED = {
  COMPOSE_PREFIX,
  LEFT_OUT_PREFIX,
  FILL_PREFIX,
  TEXTS_SEND_OWED_PREFIX,
  TEXTS_MEDIA_OWED_PREFIX,
  TEXTS_READ_OWED_PREFIX,
  BACK_READ_PREFIX,
  SEND_OWED_PREFIX,
  READ_OWED_PREFIX,
  OPEN_CHAT_PREFIX,
  READ_AGAIN_NONE_PREFIX,
  MEDIA_OWED_PREFIX,
  MEDIA_DROP_PREFIX,
  SCHEDULE_PREFIX,
  SEND_WATCH_PREFIX,
}

/** The other families of keys the table holds, which share their first letters with those above (and a prefix that is another's beginning). */
const OTHERS = [
  SEND_NOTE_PREFIX,
  MEDIA_READ_PREFIX,
  TEXTS_MEDIA_READ_PREFIX,
  VIDEO_LIMIT_PASS_PREFIX,
  'draft-cc:',
  'jmap-push:',
  'jmap-refused:',
  'telegram-send',
  'telegram-',
  'texts-',
  'send-',
  'send-at',
  'compose',
]

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : []
  })
const SRC = join(import.meta.dir, '..', 'src')
const sources = sourceFiles(SRC).map((path) => ({ path, text: readFileSync(path, 'utf8') }))

describe('the range finds what LIKE found', () => {
  /** Keys around a prefix: what is under it, what is just below and just above it, what shares a longer or a shorter beginning, and what holds the characters LIKE would treat as its own. */
  const keysAround = (prefix: string): string[] => {
    const last = prefix.charCodeAt(prefix.length - 1)
    const below = `${prefix.slice(0, -1)}${String.fromCharCode(last - 1)}`
    const above = `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`
    return [
      prefix,
      `${prefix}x`,
      `${prefix}2001`,
      `${prefix}c-2001`,
      `${prefix}a:b:c`,
      `${prefix}%`,
      `${prefix}_`,
      `${prefix}Z`,
      `${prefix}é`,
      `${prefix}\\`,
      `${prefix}~`,
      `${prefix}${prefix}`,
      prefix.slice(0, -1),
      `${prefix.slice(0, -1)}x`,
      below,
      `${below}x`,
      above,
      `${above}x`,
      `${prefix.slice(0, -1)}%`,
      `${prefix.slice(0, -1)}_`,
    ]
  }

  const table = () => {
    const { db, sql } = memoryDatabase()
    migrate(sql)
    const keys = new Set<string>()
    for (const prefix of [...Object.values(USED), ...OTHERS]) for (const key of keysAround(prefix)) keys.add(key)
    for (const key of keys)
      db.run(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, 'v', '2026-12-01T00:00:00.000Z', 't')`,
        [key],
      )
    return { db, keys: keys.size }
  }

  for (const [name, prefix] of Object.entries(USED))
    test(`${name} (${prefix}): the same keys as LIKE, with the keys that share a longer or a shorter beginning`, () => {
      const { db, keys } = table()
      expect(keys).toBeGreaterThan(200)
      const like = (
        db.query(`SELECT key FROM setting WHERE key LIKE ?1 ORDER BY key`).all(`${prefix}%`) as { key: string }[]
      ).map((r) => r.key)
      const range = (
        db.query(`SELECT key FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY key`).all(...prefixRange(prefix)) as {
          key: string
        }[]
      ).map((r) => r.key)
      expect(range).toEqual(like)
      // Not a table where both find nothing.
      expect(range).toContain(prefix)
      expect(range).toContain(`${prefix}${prefix}`)
      expect(range.length).toBeGreaterThanOrEqual(10)
    })

  test('a delete by the range removes what a delete by LIKE removed', () => {
    for (const prefix of Object.values(USED)) {
      const a = table().db
      const b = table().db
      a.run(`DELETE FROM setting WHERE key LIKE ?1 AND updated_at < ?2`, [`${prefix}%`, '2027-01-01'])
      b.run(`DELETE FROM setting WHERE key >= ?1 AND key < ?2 AND updated_at < ?3`, [
        ...prefixRange(prefix),
        '2027-01-01',
      ])
      expect(b.query(`SELECT key FROM setting ORDER BY key`).all()).toEqual(
        a.query(`SELECT key FROM setting ORDER BY key`).all(),
      )
    }
  })

  test('every prefix in use is lower-case printable ASCII with nothing LIKE reads as its own, and is not another family’s beginning', () => {
    const all = Object.values(USED)
    for (const prefix of all) {
      expect(prefix).toMatch(/^[\x20-\x7e]+$/)
      expect(prefix).not.toMatch(/[%_]/)
      expect(prefix).toBe(prefix.toLowerCase())
      expect(prefix.at(-1)).toBe(':')
      expect(prefixRange(prefix)).toEqual([prefix, `${prefix.slice(0, -1)};`])
    }
    expect(new Set(all).size).toBe(all.length)
  })

  test('a prefix whose range would not be what LIKE finds is refused, not given a range', () => {
    expect(() => prefixRange('')).toThrow()
    expect(() => prefixRange('texts_fill:')).toThrow()
    expect(() => prefixRange('texts%')).toThrow()
    expect(() => prefixRange('Texts-fill:')).toThrow()
    expect(() => prefixRange('texts-é:')).toThrow()
    expect(() => prefixRange('texts-fill~')).toThrow()
    expect(prefixRange('a:')).toEqual(['a:', 'a;'])
    expect(prefixRange('compose')).toEqual(['compose', 'composf'])
  })
})

describe('no lookup of the table by a prefix is left to LIKE', () => {
  test('no statement in the package says `key LIKE` or `key GLOB` (the message table’s `raw_key` is another column)', () => {
    const left = sources.flatMap(({ path, text }) =>
      text
        .split('\n')
        .map((line, n) => ({ at: `${path}:${n + 1}`, line }))
        .filter(({ line }) => !/^\s*(\*|\/\*|\/\/)/.test(line) && /(?<![\w"])key\s+(NOT\s+)?(LIKE|GLOB)\b/i.test(line)),
    )
    expect(left.map((l) => l.at)).toEqual([])
  })

  const uses = sources
    .filter(({ path }) => !path.endsWith('prefix-range.ts'))
    .flatMap(({ path, text }) =>
      [...text.matchAll(/prefixRange\(([A-Za-z_]+)\)/g)].map((m) => ({ path, name: String(m[1]) })),
    )

  test('every use of the helper names a prefix this file has proved against LIKE', () => {
    expect(uses.length).toBeGreaterThanOrEqual(26)
    const unknown = uses.filter(({ name }) => !(name in USED))
    expect(unknown).toEqual([])
    // And each prefix this file proves is one the code uses.
    expect([...new Set(uses.map((u) => u.name))].sort()).toEqual(Object.keys(USED).sort())
  })

  test('every statement that looks the table up by a range is answered from the key’s index', () => {
    const real = memoryDatabase()
    migrate(real.sql)
    // Every template literal of the store that holds the range, as written: no interpolation in any of them.
    const statements = sources.flatMap(({ path, text }) =>
      path.endsWith('prefix-range.ts')
        ? []
        : [...text.matchAll(/`([^`]*key >= \?1 AND key < \?2[^`]*)`/g)].map((m) => m[1] as string),
    )
    const calls = sources.reduce(
      (n, { path, text }) =>
        n + (path.endsWith('prefix-range.ts') ? 0 : (text.match(/\.\.\.prefixRange\(/g) ?? []).length),
      0,
    )
    expect(statements.length).toBe(calls)
    for (const statement of statements) {
      const params = Math.max(...[...statement.matchAll(/\?(\d)/g)].map((m) => Number(m[1])))
      const plan = (
        real.db
          .query(`EXPLAIN QUERY PLAN ${statement}`)
          .all(...Array.from({ length: params }, (_, i) => (i < 2 ? 'texts-fill:' : 1))) as { detail: string }[]
      ).map((r) => r.detail)
      expect(plan.join(' | '), statement).toMatch(
        /SEARCH setting USING (COVERING )?INDEX sqlite_autoindex_setting_1 \(key>\? AND key<\?\)/,
      )
      expect(plan.join(' | '), statement).not.toMatch(/SCAN setting/)
    }
  })
})
