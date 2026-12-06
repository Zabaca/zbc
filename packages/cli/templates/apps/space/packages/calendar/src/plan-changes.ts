/**
 * Which statements can change what the busy blocks' plan would be (src/blocks.ts), so that a run of the plan can be skipped when none has been made since the last one.
 *
 * ── FAIL-SAFE BY CONSTRUCTION ────────────────────────────────────────────────────────────────────────────────────────────
 * The plan is a function of the store (and the clock). Every statement is counted as a change UNLESS it is one of two kinds that provably cannot move the plan, named here in full:
 *   - a statement that begins with SELECT (it cannot write), and
 *   - a write to a table the plan never reads (`PLAN_NEVER_READS`), or one exact statement that runs on every idle alarm and writes only a column the plan never reads (`PLAN_NEVER_READS_STATEMENT`).
 * Anything else, including a statement this cannot parse (a leading comment, `WITH ... INSERT`, a table added tomorrow), counts. A mistake in this file can therefore only cost a run of the plan that was not needed; a plan run skipped
 * when it was owed needs a table or statement listed below that the plan does read, and `test/plan-changes.test.ts` fails when the plan's own reads touch one.
 */

/** Tables the plan (`CalendarBlocks.run`, `view`) never reads: the push channels, and the booking links and bookings with their own settings. */
export const PLAN_NEVER_READS = ['channel', 'booking_link', 'booking', 'booking_meta', 'calendar_meta'] as const

/**
 * The one write that every look at who is connected makes (the time it was asked), spelled exactly as the store writes it. The plan reads no `checked_at`; and, being on every alarm, counting it would make every alarm a change.
 * Matched after whitespace is squeezed to single spaces, so only this statement is let by, never one that sets more.
 */
export const PLAN_NEVER_READS_STATEMENT = ['UPDATE account SET checked_at = ?2 WHERE address = ?1'] as const

const WRITES = /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE(?: OR \w+)?|DELETE FROM) +(?:main\.)?["`[]?(\w+)["`\]]?/i

/** Whether a statement may have changed what the plan would be. True for anything not shown to be harmless. */
export function changesThePlan(query: string): boolean {
  const text = query.replace(/\s+/g, ' ').trim()
  if (/^SELECT\b/i.test(text)) return false
  if ((PLAN_NEVER_READS_STATEMENT as readonly string[]).includes(text)) return false
  const table = WRITES.exec(text)?.[1]?.toLowerCase()
  return !(table !== undefined && (PLAN_NEVER_READS as readonly string[]).includes(table))
}
