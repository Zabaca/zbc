import { describe, expect, test } from 'bun:test'
import type { MailScope } from '../src/queue'
import { INBOX_VERSION, migrate } from '../src/store/schema'
import { harness, madeAgain } from '../test-support/harness'
import { leaveOutOfOracle, sqlOver } from '../test-support/sql-over-sqlite'
import { type H, rows, world } from '../test-support/summary-world'

/** The version a store is at before migration 24, the kept summary: rewound to it, the next `migrate` makes the summary, its totals and what came after again. */
const BEFORE_SUMMARY = 24

/**
 * THE SUMMARY IS BUILT AND CHECKED IN BOUNDED STEPS (ADR 0001 decision 46): a start is as long as a bound and not as long as the store, the reads answer from the messages while the build goes on, and the daily check
 * runs a window of conversations a turn. Tests here use bounds far below the store's size, so "the rest is made later" is exercised, not assumed.
 */
const EVERYONE = { mailboxIds: null, unfiled: true } as MailScope
const TEAM = [['tessa@northfield.example', 'tessa.m@gmail.example']]

const TABLES = [
  'mailbox_state',
  'conversation_summary',
  'conversation_party',
  'menu_part',
  'menu_ref',
  'menu_total',
  'summary_dirty',
  'summary_people_dirty',
  'summary_meta',
  'summary_clock',
]

/** The store put back as it was before migration 24 (and the tables migrations 25, 27 and 28 made) and migrated again: what the first start after the deploy finds. */
function justMigrated(h: H): void {
  for (const t of rows<{ name: string }>(h, `SELECT name FROM sqlite_master WHERE type = 'trigger'`))
    h.db.run(`DROP TRIGGER "${t.name}"`)
  for (const table of [
    ...TABLES,
    'message_search_vocab',
    'person_search_vocab',
    'message_search',
    'person_search',
    'lead_count',
  ])
    h.db.run(`DROP TABLE "${table}"`)
  h.db.run(`DROP INDEX "identity_domain_idx"`)
  h.db.run(`UPDATE inbox_meta SET applied = ${BEFORE_SUMMARY}`)
  expect(migrate(sqlOver(h.db))).toBe(INBOX_VERSION)
  madeAgain(h)
}

const changes = (h: H): number => (rows<{ n: number }>(h, `SELECT total_changes() AS n`)[0] as { n: number }).n

describe('the first build after the migration', () => {
  test('the migration writes the same few rows whatever the store holds, and the start bound makes no more than it is given', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    const conversations = rows(h, `SELECT 1 FROM conversation`).length
    expect(conversations).toBeGreaterThan(10)
    justMigrated(h)
    // Not one summary, part, party, mark or count: a single row says the build is owed. (The same for a store of any size: the migration has no statement that reads or writes a row per conversation.)
    // (Migration 25's `mailbox_state` has a row for each Gmail account and mail-server mailbox, a handful and not one for each conversation.)
    expect(rows(h, `SELECT 1 FROM mailbox_state`)).toHaveLength(
      rows(h, `SELECT 1 FROM mailbox WHERE kind IN ('gmail', 'jmap')`).length,
    )
    for (const table of TABLES.filter((t) => t !== 'summary_meta' && t !== 'mailbox_state'))
      expect(rows(h, `SELECT 1 FROM "${table}"`), table).toHaveLength(table === 'summary_clock' ? 1 : 0)
    expect(rows<{ value: string }>(h, `SELECT value FROM summary_meta WHERE key = 'backfill'`)[0]?.value).toBe(
      '{"level":"all","after":"","holds":false}',
    )
    // The start's bound is in conversations: a bound of 4 makes no more than 4 and leaves the build owed.
    expect(h.inbox.backfillSummary(4)).toBe(true)
    expect(rows(h, `SELECT 1 FROM conversation_summary`).length).toBeLessThanOrEqual(4)
    expect(h.inbox.summaryBuilding()).toBe(true)
  })

  test('a store with nothing in it has nothing to build, and a store with only contacts has its counts to set', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.db.run(`DELETE FROM message`)
    h.db.run(`DELETE FROM participant`)
    h.db.run(`DELETE FROM conversation`)
    justMigrated(h)
    expect(h.inbox.summaryBuilding()).toBe(true)
    expect(h.inbox.backfillSummary(100)).toBe(false)
    expect(h.inbox.summaryBuilding()).toBe(false)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
    })
  })

  test('while it is under way a write is marked and answered, every read equals the fold, and the end is the summary the messages say', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.inbox.listQueueFacts()
    justMigrated(h)
    let writes = 0
    for (let step = 0; step < 100; step += 1) {
      // The messages change between the steps: a conversation that is already built, one that is not, and one more that arrives.
      const some = rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY id LIMIT 1 OFFSET ${step % 7}`)[0]
      if (some !== undefined) {
        h.db.run(
          `UPDATE message SET read_at = ?2, read_by = 'tessa@northfield.example' WHERE id = (SELECT id FROM message WHERE conversation_id = ?1 LIMIT 1)`,
          [some.id, `2026-11-11T0${step % 10}:00:00.000Z`],
        )
        writes += 1
      }
      // Settling what a write marked is the call's own, as in the object; the build does not wait for it.
      h.inbox.settleSummary()
      const before = h.inbox.summaryBuilding()
      const more = h.inbox.backfillSummary(3)
      expect(h.inbox.listQueueFacts()).toEqual(h.inbox.foldEveryConversation().map((e) => e.fact))
      if (!more) {
        expect(before).toBe(true)
        break
      }
    }
    expect(writes).toBeGreaterThan(2)
    expect(h.inbox.summaryBuilding()).toBe(false)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
      menu: 0,
    })
  })

  test('the counts of what a mailbox holds are set from the tables at the first step, whatever the triggers counted from zero before it', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    justMigrated(h)
    // A message stored and one deleted before the first step: the triggers count from nothing.
    h.db.run(`DELETE FROM message WHERE id = (SELECT id FROM message WHERE mailbox_id IS NOT NULL LIMIT 1)`)
    expect(h.inbox.backfillSummary(1)).toBe(true)
    while (h.inbox.backfillSummary(50));
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({ holds: 0 })
  })
})

describe('a rule that changed remakes stage two in steps and marks nothing', () => {
  test('the conversations are not marked, the reads answer from the messages meanwhile, and the end is as the rules say', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.inbox.listQueueFacts()
    h.inbox.spaceRowCounts(TEAM, EVERYONE)
    const menu = h.inbox.spaceRowCounts(TEAM, EVERYONE)
    expect(h.inbox.summaryBuilding()).toBe(false)
    // The rules this build's code applies differ from those the summaries were made under.
    h.db.run(`UPDATE summary_meta SET value = '[0,0]' WHERE key = 'rules'`)
    madeAgain(h)
    h.inbox.settleSummary()
    expect(rows(h, `SELECT 1 FROM summary_people_dirty`)).toHaveLength(0)
    expect(rows(h, `SELECT 1 FROM summary_dirty`)).toHaveLength(0)
    expect(h.inbox.summaryBuilding()).toBe(true)
    expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
    while (h.inbox.backfillSummary(3)) expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
    expect(h.inbox.summaryBuilding()).toBe(false)
    expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({ stale: 0, totals: 0, holds: 0, facts: 0, menu: 0 })
  })
})

describe('the daily check runs in steps', () => {
  test('a window of conversations a step, to the end, finds what the whole check finds, and a step never looks at more than its window', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.inbox.listQueueFacts()
    const [a, b] = rows<{ conversation_id: string }>(
      h,
      `SELECT conversation_id FROM conversation_summary ORDER BY conversation_id DESC LIMIT 2`,
    ).map((r) => r.conversation_id)
    h.db.run(`UPDATE conversation_summary SET unread = 1 - unread WHERE conversation_id = ?1`, [a as string])
    h.db.run(`DELETE FROM conversation_summary WHERE conversation_id = ?1`, [b as string])
    const whole = h.inbox.checkSummary({ repair: false })
    expect(whole).toMatchObject({ missing: 1 })
    expect(whole.stale).toBeGreaterThanOrEqual(1)
    h.inbox.startSummaryCheck(false)
    expect(h.inbox.summaryCheckOwed()).toBe(true)
    let steps = 0
    let done: ReturnType<typeof h.inbox.stepSummaryCheck> = null
    while (done === null) {
      done = h.inbox.stepSummaryCheck(3)
      steps += 1
      expect(steps).toBeLessThan(200)
    }
    expect(h.inbox.summaryCheckOwed()).toBe(false)
    expect(steps).toBeGreaterThan(rows(h, `SELECT 1 FROM conversation`).length / 3)
    expect(done).toEqual(whole)
  })

  test('with repair the steps put right what they find, in the window that holds it, and a sound store is left as it was: not one row written', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.inbox.listQueueFacts()
    const sound = changes(h)
    h.inbox.startSummaryCheck()
    let done: ReturnType<typeof h.inbox.stepSummaryCheck> = null
    while (done === null) done = h.inbox.stepSummaryCheck(4)
    expect(done).toMatchObject({ missing: 0, stale: 0, extra: 0, totals: 0, holds: 0, facts: 0, menu: 0 })
    expect(changes(h)).toBe(sound)
    // Now a summary wrong, one missing, a part gone and a count wrong.
    const [a, b, c] = rows<{ conversation_id: string }>(
      h,
      `SELECT conversation_id FROM conversation_summary ORDER BY conversation_id LIMIT 3`,
    ).map((r) => r.conversation_id)
    h.db.run(`UPDATE conversation_summary SET unread = 1 - unread WHERE conversation_id = ?1`, [a as string])
    h.db.run(`DELETE FROM conversation_summary WHERE conversation_id = ?1`, [b as string])
    h.db.run(`DELETE FROM menu_part WHERE conversation_id = ?1`, [c as string])
    h.db.run(`UPDATE menu_total SET rows = rows + 5 WHERE dim LIKE 'msgs:%'`)
    h.inbox.startSummaryCheck()
    done = null
    while (done === null) done = h.inbox.stepSummaryCheck(4)
    expect(done.missing).toBe(1)
    expect(done.stale).toBeGreaterThanOrEqual(2)
    expect(done.holds).toBeGreaterThan(0)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
      menu: 0,
    })
  })

  test('a check waits while the summary is being built, and a second start is the one already under way', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    justMigrated(h)
    h.inbox.startSummaryCheck()
    expect(h.inbox.stepSummaryCheck(10)).toBeNull()
    expect(h.inbox.summaryBuilding()).toBe(true)
    while (h.inbox.backfillSummary(50));
    h.inbox.startSummaryCheck()
    let done: ReturnType<typeof h.inbox.stepSummaryCheck> = null
    while (done === null) done = h.inbox.stepSummaryCheck(10)
    expect(done).toMatchObject({ missing: 0, stale: 0, totals: 0, holds: 0 })
  })
})

/**
 * A write lands between two turns of the build or of the daily check, as a push does in the alarm: stored, marked by its triggers, and not settled (no page is open to read, and the alarm settles nothing). Whatever turn it
 * falls between, every count the menu and the mailbox statuses read must be what the messages say once it is settled.
 */
describe('a write between any two turns', () => {
  /** Change what some open conversations show (unread, read, closed) the way a sync does: the labels of a message, with no settle after. */
  function landWrites(h: H, n: number): void {
    const variants = ['["INBOX","UNREAD"]', '["INBOX"]', '["UNREAD"]']
    const picked = rows<{ id: string }>(
      h,
      `SELECT id FROM message WHERE gmail_id IS NOT NULL AND conversation_id IS NOT NULL ORDER BY id LIMIT 4 OFFSET ${(n * 3) % 17}`,
    )
    for (const [i, m] of picked.entries())
      h.db.run(`UPDATE message SET labels = ?2 WHERE id = ?1`, [m.id, variants[(n + i) % 3] as string])
  }

  const equalToTheMessages = (h: H, what: string): void => {
    h.inbox.settleSummary()
    expect(h.inbox.listQueueFacts(), what).toEqual(h.inbox.foldEveryConversation().map((e) => e.fact))
    expect(h.inbox.checkSummary({ repair: false }), what).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
      menu: 0,
    })
  }

  test('between any two turns of the daily check, the counts the check repairs are not left short', async () => {
    const probe = await world()
    leaveOutOfOracle(probe.db)
    probe.inbox.startSummaryCheck()
    let turns = 0
    while (probe.inbox.stepSummaryCheck(4) === null) turns += 1
    expect(turns).toBeGreaterThan(8)
    for (let landing = 0; landing <= turns; landing += 1) {
      const h = await world()
      leaveOutOfOracle(h.db)
      h.inbox.listQueueFacts()
      h.inbox.spaceRowCounts(TEAM, EVERYONE)
      h.inbox.startSummaryCheck()
      for (let turn = 0; turn <= turns; turn += 1) {
        if (turn === landing) landWrites(h, landing)
        if (h.inbox.stepSummaryCheck(4) !== null) break
      }
      // A count the check had to put right is put right once; the settle after it must leave them equal to the messages.
      equalToTheMessages(h, `a write before turn ${landing}`)
    }
  })

  test('between any two turns of the build, every read and the end equal the messages', async () => {
    const probe = await world()
    leaveOutOfOracle(probe.db)
    justMigrated(probe)
    let turns = 0
    while (probe.inbox.backfillSummary(3)) turns += 1
    expect(turns).toBeGreaterThan(4)
    for (let landing = 0; landing <= turns; landing += 1) {
      const h = await world()
      leaveOutOfOracle(h.db)
      justMigrated(h)
      for (let turn = 0; turn <= turns; turn += 1) {
        if (turn === landing) landWrites(h, landing)
        expect(h.inbox.listQueueFacts()).toEqual(h.inbox.foldEveryConversation().map((e) => e.fact))
        if (!h.inbox.backfillSummary(3)) break
      }
      equalToTheMessages(h, `a write before turn ${landing}`)
    }
  })

  test('a rule that changes while a build is under way starts it again from the first conversation', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    justMigrated(h)
    expect(h.inbox.backfillSummary(6)).toBe(true)
    const at = (): { level: string; after: string } =>
      JSON.parse(
        rows<{ value: string }>(h, `SELECT value FROM summary_meta WHERE key = 'backfill'`)[0]?.value as string,
      )
    expect(at().after).not.toBe('')
    h.db.run(`UPDATE summary_meta SET value = '[0,0]' WHERE key = 'rules'`)
    madeAgain(h)
    h.inbox.settleSummary()
    h.inbox.backfillSummary(0)
    expect(at()).toMatchObject({ level: 'all', after: '' })
    while (h.inbox.backfillSummary(50));
    equalToTheMessages(h, 'after the rule changed mid-build')
  })
})

describe('the check of what each mailbox holds', () => {
  test('run while a conversation is marked, it leaves the counts of open conversations as the summaries as kept say, and the settle after it leaves them equal to the truth', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    const open = rows<{ id: string; mailbox_id: string }>(
      h,
      `SELECT conversation_id AS id, mailbox_id FROM conversation_summary WHERE open = 1 AND mailbox_id IS NOT NULL LIMIT 1`,
    )[0] as { id: string; mailbox_id: string }
    const co = (): number =>
      rows<{ rows: number }>(h, `SELECT rows FROM menu_total WHERE dim = ?1`, `co:${open.mailbox_id}`)[0]?.rows ?? 0
    const truth = (): number =>
      (
        rows<{ n: number }>(
          h,
          `SELECT count(*) AS n FROM conversation_summary WHERE open = 1 AND mailbox_id = ?1`,
          open.mailbox_id,
        )[0] as { n: number }
      ).n
    expect(co()).toBe(truth())
    // A write that no read has settled yet, as the alarm leaves one (raw, so the harness does not settle it).
    h.db.run(`INSERT INTO summary_dirty (conversation_id) VALUES (?1)`, [open.id])
    const keeper = (h.inbox as unknown as { keeperOf(): { checkHolds(repair: boolean): number } }).keeperOf()
    expect(keeper.checkHolds(true)).toBe(0)
    h.inbox.settleSummary()
    expect(co()).toBe(truth())
  })
})

describe('what the summary is doing, readable on a real store (`summaryState`)', () => {
  test('a settled store reads the summary: nothing marked, every trigger there, no check yet', async () => {
    const h = await world()
    h.inbox.settleSummary()
    const state = h.inbox.summaryState()
    expect(state).toMatchObject({
      reads: 'summary',
      because: null,
      building: null,
      marked: { conversations: 0, people: 0 },
      triggers: { missing: [] },
      check: { running: false, last: null },
    })
    expect(state.triggers.found).toBe(state.triggers.expected)
    expect(state.clock).toBeGreaterThan(0)
    // It is a read: it writes nothing.
    const before = changes(h)
    h.inbox.summaryState()
    expect(changes(h)).toBe(before)
  })

  test('a build under way says so, with its place, and the messages are what is read meanwhile', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    justMigrated(h)
    expect(h.inbox.summaryState()).toMatchObject({
      reads: 'messages',
      because: 'building',
      building: { level: 'all', after: '', holds: false },
    })
    h.inbox.backfillSummary(4)
    const state = h.inbox.summaryState()
    expect(state.building?.after).not.toBe('')
    expect(state.building?.holds).toBe(true)
    while (h.inbox.backfillSummary(100));
    expect(h.inbox.summaryState()).toMatchObject({ reads: 'summary', building: null })
  })

  test('the way back (the switch off) is said, a missing trigger is named, and the last check that ended is kept with when', async () => {
    const off = harness({}, { ai: null, readsSummary: false })
    expect(off.inbox.summaryState()).toMatchObject({ reads: 'messages', because: 'switched off' })

    const h = await world()
    leaveOutOfOracle(h.db)
    h.db.run(`DROP TRIGGER "message_hold_insert"`)
    expect(h.inbox.summaryState().triggers).toEqual({
      expected: h.inbox.summaryState().triggers.expected,
      found: h.inbox.summaryState().triggers.expected - 1,
      missing: ['message_hold_insert'],
    })

    const checked = await world()
    const done = checked.inbox.checkSummary({ repair: false })
    checked.inbox.noteSummaryCheck(done)
    const last = checked.inbox.summaryState().check.last
    expect(last).toMatchObject({ missing: 0, stale: 0, extra: 0, totals: 0, holds: 0 })
    expect(typeof last?.at).toBe('string')
  })
})
