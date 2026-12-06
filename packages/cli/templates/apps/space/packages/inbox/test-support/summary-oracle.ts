import { afterEach } from 'bun:test'
import { SummaryKeeper } from '../src/store/summary'
import { sqlOver, takeOpened } from './sql-over-sqlite'

/**
 * THE KEPT SUMMARY NEVER DRIFTS, held over every test of the suite (a preload: bunfig.toml). After each test, every store it opened is compared with itself: each conversation that is not marked changed has the
 * summary and the parties its messages say (`SummaryKeeper.check`, which rebuilds them from the messages and compares). A write path the triggers of migration 24 miss, now or added later, fails the test that
 * made it, by name, whatever that test was about. A store that has no summary yet (a migration test stopped before it) is left alone.
 */
afterEach(() => {
  const failures: string[] = []
  for (const db of takeOpened()) {
    const kept = db.query(`SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summary'`).get()
    if (kept === null) continue
    const found = new SummaryKeeper(sqlOver(db)).check(false)
    if (found.missing + found.stale + found.extra > 0) failures.push(JSON.stringify(found))
  }
  if (failures.length > 0) throw new Error(`the kept summary differs from the messages after this test: ${failures.join(' ')}`)
})
