import type { Database } from 'bun:sqlite'
import type { InboxSql, SqlCursor } from '../src/store/schema'

/**
 * WHAT A STATEMENT WOULD COST on Cloudflare's meter, estimated over a real SQLite, which does not say how many rows a statement read (the test SQL has no `rowsRead`, test-support/sql-over-sqlite.ts).
 *
 * A statement is planned (`EXPLAIN QUERY PLAN`) and each step of its plan is given the most rows it can read, from the store it runs over:
 *   - a SCAN reads every row of its table (a statement with a LIMIT whose plan needs no sort stops at its limit instead);
 *   - a SEARCH by a unique key (a primary key, a unique index fully matched) reads one row;
 *   - a SEARCH by an index that is not unique reads the largest group of rows there is under the columns it matches (an index with a WHERE counts only the rows it holds), whichever value is asked for, so a lookup
 *     of a mailbox's conversations costs the biggest mailbox's, and the estimate does not change with which one the call happens to name; a column the statement gives in the text itself (`m.status IN ('draft', 'sending')`,
 *     `status = 'sent'`) is held to those values, since the statement can read no others;
 *   - a SEARCH by a range of one column (a prefix of `setting`'s key) reads the rows it returned;
 *   - a step that runs once for each row another step read (a join, a subquery per row) costs that many times.
 *
 * It is an upper bound and not Cloudflare's number. What it is for is telling a lookup that stays the same as the store grows from one that grows with it, and naming the statements that cost the most: the same call over a store ten
 * times as big costs the same only if no statement of it reads a table, or a group, that grew.
 */
export interface Statement {
  query: string
  /** Rows the cursor returned, or the rows a write changed. */
  returned: number
  /** Each step of the plan that costs more than one row, with what it costs. */
  steps: { step: string; rows: number }[]
  /** The plan, every step of it as SQLite words it. */
  plan: string[]
  /** The estimated rows read. */
  rows: number
}

export interface Estimating {
  sql: InboxSql
  /** Every statement run since the last `take`, in order. */
  take(): Statement[]
}

const collapse = (query: string): string => query.replace(/\s+/g, ' ').trim()

export function estimating(db: Database, base: InboxSql): Estimating {
  let ran: Statement[] = []
  const cache = new Map<string, number>()
  const all = <T>(query: string): T[] => {
    // Prepared and finalized: bun leaves a statement it ran open otherwise, and the transaction it runs in cannot commit.
    const statement = db.prepare(query)
    try {
      return statement.all() as T[]
    } finally {
      statement.finalize()
    }
  }
  const sizeOf = (table: string): number => {
    const key = `size:${table}`
    const known = cache.get(key)
    if (known !== undefined) return known
    const n = all<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`)[0]?.n ?? 0
    cache.set(key, n)
    return n
  }
  const tables = new Set(
    all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r.name),
  )
  const indexes = new Map(
    all<{ name: string; tbl_name: string; sql: string | null }>(
      `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index'`,
    ).map((r) => [r.name, r]),
  )
  /** The most rows any one value of these columns has, over the rows the index holds, among the values the statement names in its text for a column (`held`: `status IN ('draft', 'sending')`). */
  const widest = (table: string, columns: string[], index: string, held: Map<string, string>): number => {
    const only = columns.filter((c) => held.has(c)).map((c) => `"${c}" IN (${held.get(c)})`)
    const key = `group:${table}:${columns.join(',')}:${index}:${only.join(' AND ')}`
    const known = cache.get(key)
    if (known !== undefined) return known
    const where = /\bWHERE\b([\s\S]*)$/i.exec(indexes.get(index)?.sql ?? '')?.[1]
    const list = columns.map((c) => `"${c}"`).join(', ')
    const rows = all<{ n: number | null }>(
      `SELECT max(c) AS n FROM (SELECT count(*) AS c FROM "${table}" WHERE ${[...columns.map((c) => `"${c}" IS NOT NULL`), ...only].join(' AND ')}${where ? ` AND (${where})` : ''} GROUP BY ${list})`,
    )
    const n = Number(rows[0]?.n ?? 0)
    cache.set(key, n)
    return n
  }
  const tableOf = (name: string, query: string): string => {
    if (tables.has(name)) return name
    return new RegExp(`\\b(?:FROM|JOIN)\\s+(\\w+)\\s+(?:AS\\s+)?${name}\\b`, 'i').exec(query)?.[1] ?? name
  }
  const plan = (query: string, bindings: unknown[]): { detail: string }[] => {
    if (!/^\s*(SELECT|WITH|UPDATE|DELETE|INSERT)/i.test(query)) return []
    const statement = db.prepare(`EXPLAIN QUERY PLAN ${query}`)
    try {
      return statement.all(...(bindings as never[])) as { detail: string }[]
    } catch {
      return []
    } finally {
      statement.finalize()
    }
  }
  /** The most rows a SCAN step reads: its whole table, or its limit when the statement stops there. */
  const scanRows = (name: string, query: string, bound: number | undefined): number => {
    const table = tableOf(name, query)
    if (!tables.has(table)) return 0
    return bound === undefined ? sizeOf(table) : Math.min(sizeOf(table), bound)
  }
  /** The most rows a SEARCH step reads: one by a unique key, the widest group by an index that is not, what it returned by a range. */
  /** The literal values a statement gives a column of an alias or table in its own text: `m.status IN ('draft', 'sending')` or `m.status = 'sent'`, as the list SQLite takes. */
  const named = (query: string, name: string, columns: string[]): Map<string, string> => {
    const out = new Map<string, string>()
    for (const c of columns) {
      const found =
        new RegExp(`\\b${name}\\.${c}\\s+IN\\s*\\(((?:\\s*'[^']*'\\s*,?)+)\\)`, 'i').exec(query)?.[1] ??
        new RegExp(`\\b${name}\\.${c}\\s*=\\s*('[^']*')`, 'i').exec(query)?.[1]
      if (found !== undefined) out.set(c, found)
    }
    return out
  }
  const searchRows = (found: RegExpExecArray, query: string, returned: number): number => {
    const table = tableOf(found[1] as string, query)
    const using = found[2] ?? ''
    const equal = (found[3] ?? '')
      .split(' AND ')
      .filter((c) => /=\?$/.test(c))
      .map((c) => c.replace(/=\?$/, ''))
    const index = /INDEX (\w+)/.exec(using)?.[1]
    if (/PRIMARY KEY/.test(using) || /INDEX sqlite_autoindex/.test(using)) return 1
    if (index === undefined || equal.length === 0) return Math.max(1, returned)
    const definition = indexes.get(index)?.sql ?? ''
    const columns = (/\(([^)]*)\)/.exec(definition)?.[1] ?? '').split(',').length
    return /CREATE UNIQUE INDEX/i.test(definition) && equal.length >= columns
      ? 1
      : widest(table, equal, index, named(query, found[1] as string, equal))
  }
  const cost = (query: string, steps: { detail: string }[], returned: number): Statement => {
    const out: Statement['steps'] = []
    const sorted = steps.some((s) => /USE TEMP B-TREE FOR (ORDER BY|GROUP BY|DISTINCT)/.test(s.detail))
    const limit = /\bLIMIT\s+(\d+)\b/i.exec(query)?.[1]
    // A statement with a limit and no sort stops at its limit.
    const bound = limit !== undefined && !sorted ? Number(limit) : undefined
    // How many times the steps after this one run: each row the step before read.
    let loops = 1
    let total = 0
    for (const { detail } of steps) {
      const scan = /^SCAN (?:TABLE )?(\w+)/.exec(detail)
      const search = /^SEARCH (\w+)(?: USING (.*?))?(?: \((.*)\))?$/.exec(detail)
      let per = 0
      if (scan) per = scanRows(scan[1] as string, query, bound)
      else if (search) per = Math.min(searchRows(search, query, returned), bound ?? Number.POSITIVE_INFINITY)
      const rows = per * loops
      if (rows > 1) out.push({ step: detail, rows })
      total += rows
      // The next step runs once for each row this one read, when this one read a group of them.
      if (scan || (search && per > 1)) loops = Math.max(1, per * loops)
    }
    return {
      query: collapse(query),
      returned,
      steps: out,
      plan: steps.map((s) => s.detail),
      rows: Math.max(total, returned),
    }
  }
  return {
    take: () => {
      const out = ran
      ran = []
      return out
    },
    sql: {
      exec(query: string, ...bindings: unknown[]): SqlCursor {
        cache.clear()
        const steps = plan(query, bindings)
        const cursor = base.exec(query, ...bindings)
        let done = false
        const once = (returned: number): void => {
          if (done) return
          done = true
          ran.push(cost(query, steps, returned))
        }
        // A write is known at once; a read is known when it has been read through.
        if (!/^\s*(SELECT|WITH)/i.test(query) && !/\bRETURNING\b/i.test(query)) once(cursor.rowsWritten)
        return {
          toArray: () => {
            const out = cursor.toArray()
            once(out.length)
            return out
          },
          one: () => {
            const out = cursor.one()
            once(1)
            return out
          },
          rowsWritten: cursor.rowsWritten,
        }
      },
    },
  }
}

/** The statements, the most expensive first, the same text run again folded into one line with its count. */
export function byStatement(
  statements: readonly Statement[],
): { query: string; times: number; rows: number; steps: string }[] {
  const folded = new Map<string, { query: string; times: number; rows: number; steps: string }>()
  for (const s of statements) {
    const have = folded.get(s.query)
    if (have) {
      have.times += 1
      have.rows += s.rows
    } else
      folded.set(s.query, {
        query: s.query,
        times: 1,
        rows: s.rows,
        steps: s.steps.map((x) => `${x.rows}: ${x.step}`).join(' | '),
      })
  }
  return [...folded.values()].sort((a, b) => b.rows - a.rows)
}
