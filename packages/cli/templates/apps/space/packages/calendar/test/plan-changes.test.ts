import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { BLOCKS_RECHECK_MS, CalendarBlocks } from '../src/blocks'
import { createRunWriter } from '../src/google'
import type { CalendarSql } from '../src/schema'
import { changesThePlan, PLAN_NEVER_READS, PLAN_NEVER_READS_STATEMENT } from '../src/plan-changes'
import { type Harness, harness, HOUR, NORTHFIELD, T0, ZONE } from '../test-support/harness'

/**
 * A run of the busy blocks' plan is skipped when nothing it reads has changed (src/plan-changes.ts, `CalendarBlocks.run`). A skip that was not owed leaves a block unmade or unremoved until the hour is up, so this file proves the three things the skip stands on:
 * the list of statements let by is short and exactly what the code writes; the plan never reads what that list lets by; and, through every kind of change the engine makes, a run that was skipped would have done nothing.
 */

const Z = 'tessa@northfield.example'
const F = 'tessa@ashgrove.example'
const iso = (ms: number) => new Date(ms).toISOString()
const at = (n: number) => T0 + n * HOUR

async function world(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  for (const a of [Z, F]) {
    h.connect(a)
    h.google.addCalendar(a, { id: a, summary: a, primary: true })
  }
  await h.work()
  return h
}

const sync = async (h: Harness) => {
  h.store.askAll()
  await h.work()
}

const meet = (h: Harness, account: string, id: string, from: number, to: number) =>
  h.google.setEvent(account, account, { id, summary: `Plan ${id}`, iCalUID: `${id}@meet.test`, start: iso(from), end: iso(to) })

/** A SQL port that tells `tap` the text of every statement before it runs. */
const tapping = (tap: (query: string) => void) => (sql: CalendarSql): CalendarSql => ({ exec: (query, ...bindings) => (tap(query), sql.exec(query, ...bindings)) })

const blocksOf = (h: Harness) => (h.engine as unknown as { blocks: CalendarBlocks }).blocks

/** What the plan says is owed right now, found by a new object with no memory of any earlier run: the Google writes it makes (none, when nothing is owed). */
async function owedNow(h: Harness): Promise<number> {
  const before = h.google.writes.length
  const fresh = new CalendarBlocks({
    store: h.store,
    runWriter: createRunWriter({ fetch: h.google.fetch, access: (address, f) => h.google.access(address, f, 'events') }),
    now: () => h.clock.t,
    zone: ZONE,
    installId: NORTHFIELD.company.id,
    tell: () => {},
  })
  await fresh.run()
  return h.google.writes.length - before
}

describe('which statements change the plan', () => {
  const counts: [string, string][] = [
    ['an update of an event', `UPDATE event SET title = ?3 WHERE calendar_id = ?1 AND id = ?2`],
    ['an insert into a calendar', `INSERT INTO calendar (id, account) VALUES (?1, ?2)`],
    ['a replace into events', `REPLACE INTO event (calendar_id, id) VALUES (?1, ?2)`],
    ['an insert or replace', `INSERT OR REPLACE INTO event (calendar_id, id) VALUES (?1, ?2)`],
    ['a delete', `DELETE FROM event WHERE calendar_id = ?1`],
    ['the switch', `UPDATE blocking SET enabled = ?1 WHERE id = 'blocking'`],
    ['an account row, whatever column', `UPDATE account SET blocks = ?2 WHERE address = ?1`],
    ['the look at who is connected, with another column beside it', `UPDATE account SET checked_at = ?2, state = ?3 WHERE address = ?1`],
    ['the look at who is connected, for any row', `UPDATE account SET checked_at = ?2`],
    ['a statement led by a comment', `/* kept */ UPDATE event SET title = ?3 WHERE id = ?2`],
    ['a statement led by a comment line', `-- kept\nUPDATE event SET title = ?3 WHERE id = ?2`],
    ['a WITH statement that writes', `WITH x AS (SELECT 1) INSERT INTO event (calendar_id, id) SELECT 'a', 'b' FROM x`],
    ['a table named in the main schema', `INSERT INTO main.event (calendar_id, id) VALUES (?1, ?2)`],
    ['a quoted table name', `UPDATE "event" SET title = ?1`],
    ['a table that does not exist yet', `INSERT INTO something_new (a) VALUES (?1)`],
    ['a table whose name only starts like an ignored one', `UPDATE channels_seen SET n = 1`],
    ['a table whose name only starts like the booking one', `UPDATE booking_extra SET n = 1`],
    ['anything that is not a statement it knows', `PRAGMA user_version = 3`],
    ['a drop', `DROP TABLE event`],
  ]
  test.each(counts)('counts %s', (_name, query) => {
    expect(changesThePlan(query)).toBe(true)
  })

  const lets: [string, string][] = [
    ['a select', `SELECT * FROM event WHERE id = ?1`],
    ['a select on several lines', `\n  SELECT e.id\n  FROM event e\n`],
    ['a write to a push channel', `UPDATE channel SET push_at = ?2 WHERE id = ?1`],
    ['a channel made', `INSERT INTO channel (id) VALUES (?1)`],
    ['a channel removed', `DELETE FROM channel WHERE id = ?1`],
    ['a booking link', `UPDATE booking_link SET name = ?2 WHERE id = ?1`],
    ['a booking', `INSERT OR REPLACE INTO booking (id) VALUES (?1)`],
    ['the booking settings', `INSERT OR IGNORE INTO booking_meta (k) VALUES (?1)`],
    ['the look at who is connected, as the store writes it', `UPDATE account SET checked_at = ?2 WHERE address = ?1`],
    ['the same on several lines', `UPDATE account\n   SET checked_at = ?2\n WHERE address = ?1`],
  ]
  test.each(lets)('lets by %s', (_name, query) => {
    expect(changesThePlan(query)).toBe(false)
  })

  test('what the code writes is exactly: every write counted, but the channels, the bookings and the one look at who is connected', () => {
    const statements: { file: string; text: string }[] = []
    for (const file of ['store.ts', 'booking-store.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      for (const m of source.matchAll(/`\s*((?:INSERT|REPLACE|UPDATE|DELETE)\b[^`]*)`/g)) statements.push({ file, text: (m[1] as string).replace(/\s+/g, ' ').trim() })
    }
    expect(statements.length).toBeGreaterThan(50)
    const letBy = statements.filter((s) => !changesThePlan(s.text))
    const tables = new Set(letBy.map((s) => /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM) +(\w+)/.exec(s.text)?.[1]))
    // The look at who is connected is in the code word for word, or the list that lets it by matches nothing and every alarm is a change.
    expect(letBy.some((s) => (PLAN_NEVER_READS_STATEMENT as readonly string[]).includes(s.text))).toBe(true)
    expect([...tables].sort()).toEqual(['account', 'booking', 'booking_link', 'booking_meta', 'channel'])
    // Everything else the code writes to is counted, so each table the plan reads is covered.
    const counted = new Set(statements.filter((s) => changesThePlan(s.text)).map((s) => /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM) +(\w+)/.exec(s.text)?.[1]))
    for (const table of ['account', 'calendar', 'event', 'blocking']) expect(counted.has(table)).toBe(true)
    // Only the one statement on `account` is let by.
    expect(letBy.filter((s) => s.text.includes('UPDATE account')).map((s) => s.text)).toEqual([...PLAN_NEVER_READS_STATEMENT])
    expect(PLAN_NEVER_READS).toContain('calendar_meta')
  })
})

describe('what the plan reads', () => {
  test('is none of the tables a write is let by for: in a run that makes, moves and removes blocks, and in the screen that shows them', async () => {
    const reads: string[] = []
    let inside = false
    const h = await world({ wrap: tapping((q) => inside && reads.push(q)) })
    const blocks = blocksOf(h)
    const run = blocks.run.bind(blocks)
    const view = blocks.view.bind(blocks)
    blocks.run = async () => {
      inside = true
      try {
        return await run()
      } finally {
        inside = false
      }
    }
    blocks.view = async () => {
      inside = true
      try {
        return await view()
      } finally {
        inside = false
      }
    }
    await h.engine.setBlocking(true)
    meet(h, Z, 'm1', at(24), at(25))
    await sync(h)
    meet(h, Z, 'm1', at(48), at(49))
    await sync(h)
    h.google.cancelEvent(Z, Z, 'm1')
    await sync(h)
    await h.engine.setBlockingAccount(F, false)
    await h.engine.blocking()
    expect(reads.length).toBeGreaterThan(20)
    const ignored = new RegExp(`\\b(${PLAN_NEVER_READS.join('|')})\\b`, 'i')
    expect(reads.filter((q) => ignored.test(q))).toEqual([])
  })
})

describe('the run is skipped when nothing it reads has changed', () => {
  test('an alarm on a settled install writes nothing that counts, reads no event, and the run is skipped; a change is worked at the next alarm; an hour on it is worked out again', async () => {
    const reads: string[] = []
    const h = await world({ wrap: tapping((q) => reads.push(q)) })
    await h.engine.setBlocking(true)
    meet(h, Z, 'm1', at(24), at(25))
    await sync(h)
    // Settle: a run that wrote leaves the version behind, and the next one finds nothing.
    await h.work()
    await h.work()
    const settled = h.store.planVersion
    const skipped = () => h.logs.filter((l) => l.includes('were not worked out again')).length

    reads.length = 0
    const before = skipped()
    h.advance(5 * 60_000)
    await h.work()
    expect(skipped()).toBe(before + 1)
    expect(h.store.planVersion).toBe(settled)
    expect(reads.filter((q) => /\bevent\b/i.test(q))).toEqual([])

    // A change the engine makes is seen by the next run, however it was made.
    await h.engine.setBlockingAccount(F, false)
    reads.length = 0
    h.advance(5 * 60_000)
    await h.work()
    expect(skipped()).toBe(before + 1)
    expect(reads.some((q) => /\bevent\b/i.test(q))).toBe(true)

    // That run took the block down, which is a write: the one after it settles, and the ones after that are skipped.
    await h.work()
    expect(skipped()).toBe(before + 1)
    await h.work()
    expect(skipped()).toBe(before + 2)
    // And with nothing changed an hour later it is worked out again, because the plan also moves with the clock.
    reads.length = 0
    h.advance(BLOCKS_RECHECK_MS)
    await h.work()
    expect(skipped()).toBe(before + 2)
    expect(reads.some((q) => /\bevent\b/i.test(q))).toBe(true)
  })

  test('a run that left work for its pace, or is in a backoff, or a new object, is never skipped', async () => {
    const h = await world()
    await h.engine.setBlocking(true)
    meet(h, Z, 'm1', at(24), at(25))
    await sync(h)
    await h.work()
    expect(blocksOf(h).run).toBeDefined()
    const skipped = () => h.logs.filter((l) => l.includes('were not worked out again')).length
    const before = skipped()
    await blocksOf(h).run()
    expect(skipped()).toBe(before + 1)
    // A new object has no memory of a clean run.
    const again = new CalendarBlocks({ store: h.store, now: () => h.clock.t, zone: ZONE, installId: NORTHFIELD.company.id, tell: () => {}, log: (l) => h.logs.push(l) })
    await again.run()
    expect(skipped()).toBe(before + 1)
  })

  test('through every kind of change the engine makes, a run that is skipped would have done nothing', async () => {
    const h = await world()
    const calendarOf = (account: string) => (h.store.calendars(account)[0] as { id: string }).id
    const grantOf = (account: string) => h.grants.find((g) => g.address === account) as { lapsed: boolean; connected: boolean }
    const steps: [string, () => Promise<unknown>][] = [
      ['a meeting arrives', async () => (meet(h, Z, 'm1', at(24), at(25)), sync(h))],
      ['the switch goes on', () => h.engine.setBlocking(true)],
      ['the meeting moves', async () => (meet(h, Z, 'm1', at(48), at(49)), sync(h))],
      ['a meeting arrives on the other account', async () => (meet(h, F, 'm2', at(30), at(31)), sync(h))],
      ['the meeting gets longer', async () => (meet(h, Z, 'm1', at(48), at(50)), sync(h))],
      ['a calendar is hidden', () => h.engine.setShown(calendarOf(Z), false)],
      ['and shown again', () => h.engine.setShown(calendarOf(Z), true)],
      ['an account takes no part', () => h.engine.setBlockingAccount(F, false)],
      ['and takes part again', () => h.engine.setBlockingAccount(F, true)],
      ['a sign-in ends', async () => void (grantOf(F).lapsed = true)],
      ['and is made again', async () => void (grantOf(F).lapsed = false)],
      ['an account is disconnected', async () => void (grantOf(F).connected = false)],
      ['and connected again', async () => void (grantOf(F).connected = true)],
      ['a meeting is cancelled', async () => (h.google.cancelEvent(Z, Z, 'm1'), sync(h))],
      ['the switch goes off', () => h.engine.setBlocking(false)],
    ]
    const skipped = () => h.logs.filter((l) => l.includes('were not worked out again')).length
    let skips = 0
    for (const [name, change] of steps) {
      await change()
      // The alarm the change owes, then the ones after it with nothing to do: the first does the work, the rest are skipped, and none leaves anything owed.
      await h.work()
      expect(await owedNow(h), `${name}: owed after the alarm`).toBe(0)
      h.advance(60_000)
      const before = skipped()
      await h.work()
      await h.work()
      skips += skipped() - before
      expect(await owedNow(h), `${name}: owed after the idle alarms`).toBe(0)
    }
    expect(skips).toBeGreaterThan(steps.length)
  })
})
