import type { InboxSql, SqlCursor } from './store/schema'

/**
 * How many rows the inbox's object reads and writes, call by call: what is expensive is named and not guessed, and a call that stored nothing tells nobody.
 *
 * Cloudflare bills a Durable Object's SQLite by the rows its statements read, and a cursor says how many it has read (`rowsRead`) once it has been read through. `meteredSql` hands the store its SQL with each
 * cursor watched, and keeps one running total; a call or an alarm notes the total before and after (`RowsRead.mark` and `since`), and `logIfHeavy` writes one line for a run that read more than
 * `HEAVY_ROWS`: its name and the count, never an argument, a statement or a row.
 *
 * The rows WRITTEN are summed the same way (`markWritten` and `writtenSince`): the object tells the open pages that mail moved only after a call or an alarm that wrote a row (durable.ts), and a refusal, an empty push
 * or a status that did not change writes none. A statement that changed nothing (an UPDATE whose WHERE found nothing, an INSERT that was ignored) says so in its own count, so it is not a write.
 *
 * The total is the object's, not a call's. A call whose method returns at once (every store read) is counted for its own rows, taken the moment the method returns, so calls started together (the menu's nine in one
 * `Promise.all`) are each named for what they read, and CLAIMS them (`claim`). A call whose method returns a promise, and an alarm, are counted to their end less the rows claimed in between (`ownSince`): what
 * they read, and not what the calls that ran beside them while they waited on the network read. (Before, an alarm that read 285 rows was named for 25,910, the two reads that ran in its wait.) What an async call's
 * own awaits let another ASYNC call read in between is still counted to both.
 *
 * A space read that runs in the object (src/space-reads.ts) is made of such calls, its steps. Each step is named for its own rows, as above, and the read is named once more for all of them: its own rows (what its
 * steps did not claim) and the steps' that returned at once, summed under the read's frame (durable.ts `StepFrame`). A step is told apart from a call of the Worker's by its line ("a step of ..."), and the read's line
 * says "in all": the two are the same rows counted at two levels, and a reader does not add them.
 */

/** A call or an alarm that reads more rows than this is named in the logs. */
export const HEAVY_ROWS = 5_000

export class RowsRead {
  private total = 0
  private wrote = 0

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

  private claimed = 0

  /**
   * Where the total and the rows already claimed stand now: what `ownSince` takes the rows of a call that waits (an alarm, a call whose method awaits) from. The total is the object's; a call or an alarm that
   * waits on the network has other calls run in between, and their rows would be counted as its own (an alarm that read 285 rows was logged as reading 25,910, the two reads that ran beside it).
   */
  markOwn(): { read: number; claimed: number } {
    return { read: this.total, claimed: this.claimed }
  }

  /** A call whose method returned at once names the rows it read as its own, in the same turn it read them: nothing else runs between, so they are exactly its. */
  claim(rows: number): void {
    this.claimed += rows
  }

  /** The rows read since `markOwn`, less those that calls which returned at once claimed in between: what this call or alarm read, and not what ran beside it while it waited. */
  ownSince(mark: { read: number; claimed: number }): number {
    return this.total - mark.read - (this.claimed - mark.claimed)
  }

  /** Where the total of rows written stands now. */
  markWritten(): number {
    return this.wrote
  }

  /** The rows written since `markWritten`. Calls that overlap each see the other's writes, so this can say yes for a call that wrote nothing; it never says no for one that wrote. */
  writtenSince(mark: number): number {
    return this.wrote - mark
  }

  addWritten(rows: number): void {
    this.wrote += rows
  }

  private stamped = 0

  /** Where the rows written, and those of them that no page shows, stand now. */
  markShown(): { written: number; stamped: number } {
    return { written: this.wrote, stamped: this.stamped }
  }

  /** Rows a write stored that no page shows (a stamp of when a push came, a sync's place: `Inbox.stamp`). They are written rows still, and are left out of what `shownSince` says. */
  addStamped(rows: number): void {
    this.stamped += rows
  }

  /** The rows written since `markShown` that a page shows: those written less the stamps. Calls that overlap see each other's, as `writtenSince` does, so it can say yes for a call that stored nothing and never no for one that did. */
  shownSince(mark: { written: number; stamped: number }): number {
    return this.wrote - mark.written - (this.stamped - mark.stamped)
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
  let countedWritten = 0
  const settle = (): void => {
    const read = Number(cursor.rowsRead ?? 0)
    if (Number.isFinite(read) && read > counted) {
      rows.add(read - counted)
      counted = read
    }
    const wrote = Number(cursor.rowsWritten ?? 0)
    if (Number.isFinite(wrote) && wrote > countedWritten) {
      rows.addWritten(wrote - countedWritten)
      countedWritten = wrote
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

/**
 * A step of a space read that runs in the object (`readNavigation` and the four others, src/space-reads.ts): named for its own rows like any call, and said to be a step, so a reader does not take it for a call from the Worker
 * or add it to its read's line. The same rows are in that line.
 */
export function logStepIfHeavy(
  what: string,
  read: string,
  rows: number,
  log: (line: string) => void = console.log,
): void {
  if (rows > HEAVY_ROWS) log(`inbox: ${what} read ${rows} rows, a step of ${read}`)
}

/**
 * A space read that runs in the object, named for all it read: its own rows and its steps'. The steps over the threshold are logged apart as well (`logStepIfHeavy`), so this line is the whole and they are
 * parts of it: never to be added together.
 */
export function logTotalIfHeavy(what: string, rows: number, log: (line: string) => void = console.log): void {
  if (rows > HEAVY_ROWS)
    log(`inbox: ${what} read ${rows} rows in all, its steps included (logged apart too, not on top of this)`)
}
