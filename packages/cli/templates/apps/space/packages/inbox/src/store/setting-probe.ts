import { prefixRange } from './prefix-range'
import { jsonArray, text } from './rows'
import type { InboxSql } from './schema'

/**
 * WHAT A BRIDGE'S WORK REQUEST HAS TO LOOK AT, SAID BY ONE STATEMENT.
 *
 * A work request is asked once a minute by each bridge, night and day, and almost always finds nothing owed: no send, no read mark, no file, no fill. It used to find that out one family of `setting` rows at a time (a
 * range read for each: the Telegram sends twice, the files twice, the read marks, and the texts side's own), which on a quiet minute was seven or eight statements to learn "nothing". This asks every family in one
 * statement, each a column of the same SELECT over a range of the key's own index (and no compound: Cloudflare's SQLite allows only five terms of one), and answers from what came back:
 *
 *   - `any`: whether a prefix holds a row at all (one row read at most, and the row is not returned). A family that holds none is not read again by the request: a read of an empty range is `[]`, and an expiry of nothing is nothing.
 *   - `rows`: every row of a prefix, key and value, in the order `ORDER BY updated_at, key` gives. For a list the answer itself is made of (the chats left out).
 *   - `value`: the value of one exact key, or null.
 *   - `newest-conversation`: the rowid of the newest conversation (0 for none), which with a kept `bridge-files-none:` row says whether any chat is new since the last empty answer.
 *
 * What it does NOT do is remember anything: it is one read, taken at the start of a request, and the request that took it is one transaction in one turn of the object, so what it says is true until the request itself
 * writes. A request that writes a row into a family it has found empty must say so (`SettingProbe.noteHolds`), and one that does not know is to read the family as it always did. Nothing is kept in the object between
 * requests: the runtime evicts it between the bridges' asks, so a memory in it would be empty at every ask, and nothing written by another writer (a page, Claude's door, an alarm, the other bridge) can be missed by it.
 */
export type SettingLook =
  | { name: string; look: 'any'; prefix: string }
  | { name: string; look: 'rows'; prefix: string }
  | { name: string; look: 'value'; key: string }
  | { name: string; look: 'newest-conversation' }

export class SettingProbe {
  private readonly held = new Map<string, { key: string; value: string }[]>()
  /** Families a later step of the request wrote into, which the first read cannot know of. */
  private readonly written = new Set<string>()

  constructor(rows: { n: string; k: string | null; v: string | null }[], names: readonly string[]) {
    for (const name of names) this.held.set(name, [])
    for (const r of rows) this.held.get(r.n)?.push({ key: r.k ?? '', value: r.v ?? '' })
  }

  private of(name: string): { key: string; value: string }[] {
    const found = this.held.get(name)
    if (found === undefined) throw new Error(`The probe was not asked about "${name}".`)
    return found
  }

  /** Whether a family holds a row now, as far as this request knows: what the first read found, or what a step of the request has since said it wrote. */
  holds(name: string): boolean {
    return this.written.has(name) || this.of(name).length > 0
  }

  /** A step of the request wrote a row into this family: it is no longer known to be empty. */
  noteHolds(name: string): void {
    this.of(name)
    this.written.add(name)
  }

  /** The rows of a `rows` look, the oldest update first. */
  rows(name: string): readonly { key: string; value: string }[] {
    return this.of(name)
  }

  /** The value of a `value` look, or null when the key holds none. */
  value(name: string): string | null {
    const found = this.of(name)[0]
    return found === undefined ? null : found.value
  }

  /** The newest conversation's rowid, from a `newest-conversation` look. */
  newest(name: string): number {
    return Number(this.value(name) ?? 0)
  }
}

/** One look as a column of the one SELECT, its values bound by `bind` (which answers the placeholder). */
function columnOf(look: SettingLook, at: number, bind: (value: unknown) => string): string {
  const as = `c${at}`
  if (look.look === 'any') {
    const [from, to] = prefixRange(look.prefix)
    return `EXISTS (SELECT 1 FROM setting WHERE key >= ${bind(from)} AND key < ${bind(to)}) AS ${as}`
  }
  if (look.look === 'rows') {
    const [from, to] = prefixRange(look.prefix)
    // The rows come back as one JSON text: a column holds one value, and a second SELECT joined on would be a compound statement, which Cloudflare's SQLite allows only a few terms of. The order is said inside the aggregate (`ORDER BY` in
    // the call, which bun's SQLite and Cloudflare's both run: checked on workerd, and the order held on bun by test/setting-probe.test.ts), so it is the statement's own `updated_at, key` and does not rest on how a subquery is read.
    return `(SELECT json_group_array(json_array(key, value) ORDER BY updated_at, key) FROM setting WHERE key >= ${bind(from)} AND key < ${bind(to)}) AS ${as}`
  }
  if (look.look === 'value') return `(SELECT value FROM setting WHERE key = ${bind(look.key)}) AS ${as}`
  return `(SELECT CAST(coalesce(max(rowid), 0) AS TEXT) FROM conversation) AS ${as}`
}

/**
 * Ask the looks in ONE statement: one SELECT of one row, a column for each look, with no compound (UNION) in it, because Cloudflare's SQLite allows a compound statement only a handful of terms (test/cloudflare-limits.test.ts) and a
 * statement of more than that fails there while the SQLite the tests run over takes hundreds. Each column is the same range (`prefixRange`, as every lookup by a prefix is) or exact key a statement of its own would have been, so what is
 * read is no more than before, and a `rows` look keeps the order a statement of its own sorted by (`updated_at, key`).
 */
export function probeSettings(sql: InboxSql, looks: readonly SettingLook[]): SettingProbe {
  if (looks.length === 0) return new SettingProbe([], [])
  const bindings: unknown[] = []
  const bind = (value: unknown): string => {
    bindings.push(value)
    return `?${bindings.length}`
  }
  const columns = looks.map((look, at) => columnOf(look, at, bind))
  const got = sql.exec(`SELECT ${columns.join(', ')}`, ...bindings).one()
  const rows: { n: string; k: string | null; v: string | null }[] = []
  looks.forEach((look, at) => {
    const found = got[`c${at}`]
    if (look.look === 'any') {
      if (Number(found) === 1) rows.push({ n: look.name, k: null, v: null })
    } else if (look.look === 'rows') {
      for (const [key, value] of jsonArray<[string, string | null]>(found))
        rows.push({ n: look.name, k: key, v: value })
    } else if (look.look === 'value') {
      if (found !== null && found !== undefined) rows.push({ n: look.name, k: look.key, v: text(found) })
    } else rows.push({ n: look.name, k: null, v: text(found) })
  })
  return new SettingProbe(
    rows,
    looks.map((l) => l.name),
  )
}
