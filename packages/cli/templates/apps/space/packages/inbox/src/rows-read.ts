import type { InboxSql, SqlCursor } from './store/schema'

/**
 * How many rows the inbox's object reads, call by call, so that what is expensive is named and not guessed.
 *
 * Cloudflare bills a Durable Object's SQLite by the rows its statements read, and a cursor says how many it has read (`rowsRead`) once it has been read through. `meteredSql` hands the store its SQL with each
 * cursor watched, and keeps one running total; a call or an alarm notes the total before and after (`RowsRead.mark` and `since`), and `logIfHeavy` writes one line for a run that read more than
 * `HEAVY_ROWS`: its name and the count, never an argument, a statement or a row.
 *
 * The total is the object's, not a call's: calls that overlap (one waiting on the network while another runs) each see the rows the other read in between, so a line can name a cheap call that ran beside an
 * expensive one. The store answers one thing at a time, and the long waits are the Gmail and mail-server calls, so a line for a store call that is alone is exact.
 */

/** A call or an alarm that reads more rows than this is named in the logs. */
export const HEAVY_ROWS = 5_000

export class RowsRead {
  private total = 0

  /** Where the total stands now. */
  mark(): number {
    return this.total
  }

  /** The rows read since `mark`. */
  since(mark: number): number {
    return this.total - mark
  }

  add(rows: number): void {
    this.total += rows
  }
}

/** The SQL as it is, with every cursor's rows read added to `rows` as they are read. */
export function meteredSql(sql: InboxSql, rows: RowsRead): InboxSql {
  return {
    exec(query: string, ...bindings: unknown[]): SqlCursor {
      return watched(sql.exec(query, ...bindings), rows)
    },
  }
}

function watched(cursor: SqlCursor, rows: RowsRead): SqlCursor {
  // What this cursor has added so far: its count only grows, and it is read after the statement ran (a write has read what it will), after `toArray` and after `one` (a read is read through).
  let counted = 0
  const settle = (): void => {
    const read = Number(cursor.rowsRead ?? 0)
    if (Number.isFinite(read) && read > counted) {
      rows.add(read - counted)
      counted = read
    }
  }
  settle()
  return {
    toArray: () => {
      try {
        return cursor.toArray()
      } finally {
        settle()
      }
    },
    one: () => {
      try {
        return cursor.one()
      } finally {
        settle()
      }
    },
    get rowsWritten() {
      return cursor.rowsWritten
    },
    get rowsRead() {
      return cursor.rowsRead
    },
  }
}

/** One line for a run that read more than `HEAVY_ROWS`: `inbox: <what> read <n> rows`. `what` is the name of a call or an alarm, and nothing a caller sent. */
export function logIfHeavy(what: string, read: number, log: (line: string) => void = console.log): void {
  if (read > HEAVY_ROWS) log(`inbox: ${what} read ${read} rows`)
}
