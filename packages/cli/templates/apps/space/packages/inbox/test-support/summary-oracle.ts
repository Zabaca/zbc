import type { Database } from 'bun:sqlite'
import { afterEach } from 'bun:test'
import { LeadStore } from '../src/store/leads'
import { bundledContent } from '../src/workspace'
import { NORTHFIELD_OWNER } from './owner'
import { setAfterWrite, sqlOver, takeOpened } from './sql-over-sqlite'

/**
 * THE KEPT SUMMARY NEVER DRIFTS, held over every test of the suite (a preload: bunfig.toml).
 *
 * After every outermost write a store makes through `memoryDatabase` the kept summary is settled, as `InboxDO.call` settles after a call that wrote, so each write is made against a settled store: a trigger of migration 24
 * that misses a write cannot hide behind a mark an earlier write left, wherever in a test the write is. After each test, every store it opened is compared with the messages and the people, every conversation (none is left
 * out for being marked: it is settled first): the summary, the parties, the parts, the references and the totals, the counts of what each mailbox holds, the lists' facts against the fold of every message, and the
 * menu against the old way's counts (window by window in the check, and the whole menu as the owner reads it). A miss fails the test that made it, by name, whatever that test was about. A store that has no summary yet (a migration test stopped before it) is left alone.
 */
const shadows = new WeakMap<Database, LeadStore>()

/** A store over the database that only settles and checks: the owner the suites use, the one address the placement reads of an owner. */
function shadow(db: Database): LeadStore | null {
  const kept = db
    .query(
      `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('menu_total', 'summary_meta', 'conversation_summary')`,
    )
    .get() as { n: number }
  if (kept.n !== 3) return null
  let store = shadows.get(db)
  if (store === undefined) {
    store = new LeadStore({
      sql: sqlOver(db),
      transaction: (fn) => db.transaction(fn)(),
      now: () => new Date(),
      newId: () => crypto.randomUUID(),
      owner: NORTHFIELD_OWNER,
      content: bundledContent,
    })
    shadows.set(db, store)
  }
  return store
}

setAfterWrite((db) => {
  const store = shadow(db)
  if (store !== null) store.settleSummary()
})

afterEach(() => {
  const failures: string[] = []
  for (const db of takeOpened()) {
    const store = shadow(db)
    if (store === null) continue
    store.settleSummary()
    const found = store.checkSummary({ repair: false })
    const wrong = Object.values(found).reduce((n, v) => n + v, 0) - found.checked
    // The menu as the owner reads it (the kept totals with the team joined), over the whole store, against the old way's.
    const menu = store.menuDifferences()
    if (wrong > 0 || menu > 0) failures.push(JSON.stringify({ ...found, wholeMenu: menu }))
  }
  if (failures.length > 0)
    throw new Error(`the kept summary differs from the messages after this test: ${failures.join(' ')}`)
})
