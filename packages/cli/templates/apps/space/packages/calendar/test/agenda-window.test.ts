import { describe, expect, test } from 'bun:test'
import { CALENDAR_MIGRATIONS, CALENDAR_VERSION, migrate, SHORT_EVENT_MS } from '../src/schema'
import { DAY, HOUR, type Harness, harness, T0 } from '../test-support/harness'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * THE AGENDA READS THE WINDOW IT SHOWS. A real install's trace of a quiet quarter hour showed `SELECT * FROM event WHERE block IS NULL AND ((end_ms > ?1 ...` reading 1,033 rows a run: the index led with `end_ms`, so every event that ends after the
 * window's start was visited, up to six months ahead, and the busy blocks among them. Migration 7 adds two partial indexes by start (`event_short_idx`, `event_long_idx`) and the agenda reads by them.
 *
 * The seam is the engine's own `agenda` over a real SQLite with the real migrations, over a store shaped as a real one is: three accounts with two calendars each, three months of past events and six ahead, a "Busy" block held for most of them,
 * the same meeting in two accounts, multi-day events, all-day events, instants. What is counted is the index entries a statement visits, which a test SQLite does not say, so it is worked out from the plan the statement is given (`EXPLAIN QUERY PLAN`)
 * and the rows each range holds; the answers are compared with the answers the old statement gave over the same store.
 */

const ACCOUNTS = ['tessa@northfield.example', 'tessa@ashgrove.example', 'tessa_marlow@gmail.com']

/** The statement before this change, word for word (src/store.ts at 0.4.17). */
const OLD_AGENDA = `SELECT * FROM event WHERE block IS NULL AND ((end_ms > ?1 AND start_ms < ?2) OR (start_ms = end_ms AND start_ms >= ?1 AND start_ms < ?2)) ORDER BY start_ms, end_ms, title`
const IS_NEW_AGENDA = /^SELECT \* FROM \(\s*SELECT \*, rowid AS seq FROM event/

interface Fixture {
  h: Harness
  /** Every event row of the store, blocks included. */
  rows: number
}

/**
 * A store `scale` times the size of one person's: for each day from three months ago to six months ahead, each account's calendars hold meetings (the same meeting on two accounts now and then), and a block stands for each meeting on the other accounts.
 * Rows are written as a sync writes them (the columns it fills); the accounts and calendars are the real ones the harness makes by reading its fake Google.
 */
async function store(scale: number): Promise<Fixture> {
  const h = harness()
  for (const a of ACCOUNTS) {
    h.connect(a)
    h.google.addCalendar(a, { id: a, summary: a, primary: true })
    h.google.addCalendar(a, { id: `${a}-team`, summary: `${a} team` })
  }
  await h.work()
  const calendars = h.rows<{ id: string; account: string }>(`SELECT id, account FROM calendar ORDER BY id`)
  expect(calendars).toHaveLength(6)
  const calendarId = (i: number): string => calendars[i]?.id as string
  const put = h.db.prepare(
    `INSERT INTO event (calendar_id, id, ical_uid, title, start_ms, end_ms, all_day, start_date, end_date, status, response, guests, free, block, block_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'confirmed', ?10, '[]', 0, ?11, ?12)`,
  )
  let n = 0
  const day = (d: number) => new Date(T0 + d * DAY).toISOString().slice(0, 10)
  h.db.transaction(() => {
    for (let d = -92; d < 180; d++) {
      const base = T0 + d * DAY - 8 * HOUR
      calendars.forEach((c, ci) => {
        for (let k = 0; k < 2 * scale; k++) {
          const start = base + (k % 8) * HOUR + (k % 3) * 600_000
          // Every fourth meeting of the first account is also on the second, as an invitation both accepted.
          const shared = ci === 0 && k % 4 === 0
          put.run(c.id, `m${n++}`, shared ? `shared-${d}-${k}` : `u-${d}-${ci}-${k}`, `Meeting ${d} ${ci} ${k}`, start, start + HOUR, 0, null, null, 'accepted', null, null)
          if (shared) put.run(calendarId((ci + 2) % 6), `m${n++}`, `shared-${d}-${k}`, `Meeting ${d} ${ci} ${k}`, start, start + HOUR, 0, null, null, 'accepted', null, null)
          // The block this meeting makes on the other accounts' main calendars, and the ones of past meetings are held for ever.
          if (ci % 2 === 0) put.run(calendarId((ci + 2) % 6), `b${n++}`, null, 'Busy', start, start + HOUR, 0, null, null, null, `meeting-${d}-${k}`, 'install')
        }
        // An all-day event, and an instant (an event with no length).
        if (d % 5 === 0) put.run(c.id, `a${n++}`, `day-${d}-${ci}`, `Day ${d}`, T0 + d * DAY, T0 + (d + 1) * DAY, 1, day(d), day(d + 1), 'needsAction', null, null)
        if (d % 17 === 0) put.run(c.id, `i${n++}`, `instant-${d}-${ci}`, `Reminder ${d}`, base + 3 * HOUR, base + 3 * HOUR, 0, null, null, null, null, null)
      })
    }
    // A trip of nine days and a month away, a long event that began months ago, and one that spans the whole store.
    put.run(calendarId(0), `t${n++}`, 'trip', 'Trip', T0 + 20 * DAY, T0 + 29 * DAY, 1, day(20), day(29), 'accepted', null, null)
    put.run(calendarId(2), `o${n++}`, 'ooo', 'Away', T0 - 40 * DAY, T0 - 10 * DAY, 1, day(-40), day(-10), 'accepted', null, null)
    put.run(calendarId(4), `l${n++}`, 'all', 'Sabbatical', T0 - 91 * DAY, T0 + 179 * DAY, 1, day(-91), day(179), 'accepted', null, null)
  })()
  return { h, rows: h.rows<{ n: number }>(`SELECT count(*) AS n FROM event`)[0]?.n as number }
}

const agenda = async (h: Harness, from: number, to: number) => {
  const got = await h.engine.agenda(from, to)
  if (!got.ok) throw new Error(got.error)
  return got.value
}

/** The agenda as it was before this change, over the same store: the new statement's text is answered with the old one's, the same bindings. */
async function asItWas(h: Harness, from: number, to: number) {
  const real = h.sql.exec.bind(h.sql)
  h.sql.exec = (query: string, ...bindings: unknown[]) => real(IS_NEW_AGENDA.test(query.trim()) ? OLD_AGENDA : query, ...bindings)
  try {
    return await agenda(h, from, to)
  } finally {
    h.sql.exec = real
  }
}

/** The statements a piece of work ran, by their text. */
async function ran<T>(h: Harness, work: () => Promise<T>): Promise<{ done: T; statements: string[] }> {
  const statements: string[] = []
  const real = h.sql.exec.bind(h.sql)
  h.sql.exec = (query: string, ...bindings: unknown[]) => {
    statements.push(query.replace(/\s+/g, ' ').trim())
    return real(query, ...bindings)
  }
  try {
    return { done: await work(), statements }
  } finally {
    h.sql.exec = real
  }
}

const count = (h: Harness, sql: string, ...bindings: number[]): number => (h.db.query(sql).get(...bindings) as { n: number }).n

/**
 * The index entries the agenda's statement visits for a window, from its plan: every `SEARCH event` step it plans is a range of one index, whose entries are counted by the same range. Throws for a step this does not know, so a plan
 * that changes shape is noticed, not counted as zero.
 */
function visited(h: Harness, query: string, from: number, to: number): { entries: number; plan: string[] } {
  const bindings = [from, to]
  const plan = (h.db.query(`EXPLAIN QUERY PLAN ${query}`).all(...bindings) as { detail: string }[]).map((p) => p.detail)
  let entries = 0
  for (const step of plan) {
    if (/^(MULTI-INDEX OR|INDEX \d+|USE TEMP B-TREE|CO-ROUTINE|COMPOUND QUERY|LEFT-MOST SUBQUERY|UNION ALL|SCAN \(?subquery|MATERIALIZE|SCAN SUBQUERY|MERGE|LEFT$|RIGHT$)/i.test(step)) continue
    if (step === 'SEARCH event USING INDEX event_time_idx (end_ms>?)') entries += count(h, `SELECT count(*) AS n FROM event INDEXED BY event_time_idx WHERE end_ms > ?1`, from)
    else if (step === 'SEARCH event USING INDEX event_time_idx (end_ms>? AND end_ms<?)') entries += count(h, `SELECT count(*) AS n FROM event INDEXED BY event_time_idx WHERE end_ms > ?1 AND end_ms < ?2`, from, to)
    else if (step === 'SEARCH event USING INDEX event_short_idx (start_ms>? AND start_ms<?)')
      entries += count(h, `SELECT count(*) AS n FROM event INDEXED BY event_short_idx WHERE block IS NULL AND end_ms - start_ms <= ${SHORT_EVENT_MS} AND start_ms > ?1 - ${SHORT_EVENT_MS} AND start_ms < ?2`, from, to)
    else if (step === 'SEARCH event USING INDEX event_long_idx (start_ms<?)')
      entries += count(h, `SELECT count(*) AS n FROM event INDEXED BY event_long_idx WHERE block IS NULL AND end_ms - start_ms > ${SHORT_EVENT_MS} AND start_ms < ?2`, from, to)
    else if (/^SCAN event$/.test(step)) entries += count(h, `SELECT count(*) AS n FROM event`)
    else throw new Error(`a step this count does not know: ${step} (plan: ${plan.join(' / ')})`)
  }
  return { entries, plan }
}

const FORTNIGHT = [T0, T0 + 14 * DAY] as const

describe('the agenda reads the window it shows', () => {
  test('the old statement visits every event that ends after the window starts; the new one the events that start in it, and the same at ten times the events', async () => {
    const small = await store(1)
    const big = await store(10)
    expect(big.rows).toBeGreaterThan(small.rows * 8)
    const [from, to] = FORTNIGHT

    const before = [visited(small.h, OLD_AGENDA, from, to), visited(big.h, OLD_AGENDA, from, to)]
    const newText = (await ran(small.h, () => agenda(small.h, from, to))).statements.find((s) => IS_NEW_AGENDA.test(s)) as string
    expect(newText).toBeDefined()
    const after = [visited(small.h, newText, from, to), visited(big.h, newText, from, to)]

    // Before: MULTI-INDEX OR over `event_time_idx`, every future event once or twice, and ten times as many at ten times the store.
    expect(before[0]?.plan).toContain('SEARCH event USING INDEX event_time_idx (end_ms>?)')
    expect(before[0]?.entries).toBeGreaterThan(1000)
    expect(before[1]?.entries).toBeGreaterThan(before[0]?.entries as number * 8)
    // After: the two partial indexes by start, the short one over the window and the two days before it, the long one over the few long events.
    expect(after[0]?.plan).toContain('SEARCH event USING INDEX event_short_idx (start_ms>? AND start_ms<?)')
    expect(after[0]?.plan).toContain('SEARCH event USING INDEX event_long_idx (start_ms<?)')
    expect(after[0]?.plan.some((p) => /^SCAN event/.test(p) && !/subquery/i.test(p))).toBe(false)
    console.log(`agenda, a fortnight: events ${small.rows} / ${big.rows}; index entries visited before ${before[0]?.entries} / ${before[1]?.entries}, after ${after[0]?.entries} / ${after[1]?.entries}`)
    // A fortnight and two days of events not blocks: 16 days at six calendars and two to six meetings a day.
    expect(after[0]?.entries).toBeLessThan(300)
    expect(before[0]?.entries as number).toBeGreaterThan((after[0]?.entries as number) * 8)
    // Ten times the store reads about ten times the window's events (a window holds ten times as many), not ten times the store's future: the cost follows the window.
    expect(after[1]?.entries).toBeLessThan((after[0]?.entries as number) * 11)
    expect(after[1]?.entries).toBeLessThan((before[1]?.entries as number) / 10)
  })

  test('a window in the past or far ahead costs its own events, not the store from there on', async () => {
    const { h } = await store(1)
    const text = (await ran(h, () => agenda(h, T0, T0 + DAY))).statements.find((s) => IS_NEW_AGENDA.test(s)) as string
    const a = visited(h, text, T0 + 100 * DAY, T0 + 107 * DAY)
    const b = visited(h, text, T0 - 60 * DAY, T0 - 53 * DAY)
    const old = visited(h, OLD_AGENDA, T0 - 60 * DAY, T0 - 53 * DAY)
    expect(a.entries).toBeLessThan(160)
    expect(b.entries).toBeLessThan(160)
    // The old read of the same week in the past visited everything that ended after it began: almost the whole store.
    expect(old.entries).toBeGreaterThan(2500)
  })

  test('the screen’s read and the event read beside it run few statements and read nothing that grows with the store', async () => {
    const small = await store(1)
    const big = await store(10)
    const statementsFor = async (h: Harness) => {
      const [from, to] = FORTNIGHT
      const { done, statements } = await ran(h, () => agenda(h, from, to))
      const first = done.events[0]
      expect(first).toBeDefined()
      const one = await ran(h, async () => h.engine.event((first as { id: string }).id))
      console.log(`statements: the agenda ${statements.length}, the event beside it ${one.statements.length}`)
      return { agenda: statements.length, event: one.statements.length }
    }
    const a = await statementsFor(small.h)
    const b = await statementsFor(big.h)
    // The same statements at ten times the events: none is made for each event.
    expect(b).toEqual(a)
    expect(a.event).toBeLessThanOrEqual(5)
    // The event's own reads are by key and by iCalendar id.
    const eventStatements = (await ran(small.h, async () => small.h.engine.event(((await agenda(small.h, ...FORTNIGHT)).events[0] as { id: string }).id))).statements
    for (const s of eventStatements) {
      const plan = (small.h.db.query(`EXPLAIN QUERY PLAN ${s.replace(/\?\d/g, '?')}`).all(...Array(s.match(/\?/g)?.length ?? 0).fill('x')) as { detail: string }[]).map((p) => p.detail)
      expect(plan.filter((p) => /^SCAN event$/.test(p)), s).toEqual([])
    }
  })
})

describe('the answers are the same', () => {
  const windows: [string, number, number][] = [
    ['a fortnight from now', T0, T0 + 14 * DAY],
    ['a day', T0 + 3 * DAY, T0 + 4 * DAY],
    ['the longest window, 62 days', T0 - 30 * DAY, T0 + 32 * DAY],
    ['a window in the past', T0 - 60 * DAY, T0 - 53 * DAY],
    ['a window far ahead', T0 + 120 * DAY, T0 + 134 * DAY],
    ['a window inside the trip', T0 + 22 * DAY, T0 + 23 * DAY],
    ['a window inside the long event only (a day with no other mention of it)', T0 + 150 * DAY + 20 * HOUR, T0 + 150 * DAY + 21 * HOUR],
    ['a window that starts as an event ends (it is not in it)', T0 + HOUR - 8 * HOUR + 3_600_000, T0 + 2 * DAY],
    ['a window that starts at an instant', T0 + 17 * DAY - 8 * HOUR + 3 * HOUR, T0 + 17 * DAY + DAY],
    ['a window that ends where an event starts (it is not in it)', T0 + 40 * DAY - 8 * HOUR - DAY, T0 + 40 * DAY - 8 * HOUR],
    ['the moments an instant is at and just after', T0 + 17 * DAY - 8 * HOUR + 3 * HOUR - 1, T0 + 17 * DAY - 8 * HOUR + 3 * HOUR + 1],
  ]

  for (const [name, from, to] of windows) {
    test(`${name}: byte for byte what the old statement gave, over a real store's shape`, async () => {
      const { h } = await store(1)
      const now = await agenda(h, from, to)
      const was = await asItWas(h, from, to)
      expect(JSON.stringify(now)).toBe(JSON.stringify(was))
    })
  }

  test('windows tried at every edge: an event just inside, ending exactly at the start, starting exactly at the end, an instant at either edge', async () => {
    const { h } = await store(1)
    // Edge events of every length around one moment: they end or start 1 ms either side, exactly on, and for each of the short and the long kinds.
    const at = T0 + 7 * DAY
    const put = h.db.prepare(`INSERT INTO event (calendar_id, id, ical_uid, title, start_ms, end_ms, all_day, status, guests, free) VALUES ('tessa@northfield.example|tessa@northfield.example', ?1, ?2, ?3, ?4, ?5, 0, 'confirmed', '[]', 0)`)
    let i = 0
    for (const span of [0, 1, HOUR, SHORT_EVENT_MS - 1, SHORT_EVENT_MS, SHORT_EVENT_MS + 1, 5 * DAY])
      for (const delta of [-2, -1, 0, 1, 2]) {
        put.run(`edge-end-${i}`, `edge-${i}`, `Ends at ${delta} span ${span}`, at + delta - span, at + delta)
        put.run(`edge-start-${i}`, `edge-s-${i}`, `Starts at ${delta} span ${span}`, at + delta, at + delta + span)
        i++
      }
    for (const [from, to] of [[at, at + 1], [at - 1, at], [at, at + DAY], [at - DAY, at], [at - 3 * DAY, at + 3 * DAY], [at + 1, at + 2], [at - SHORT_EVENT_MS, at + HOUR], [at - SHORT_EVENT_MS - 1, at - SHORT_EVENT_MS + 1], [at - 6 * DAY, at - 5 * DAY]] as const) {
      const now = await agenda(h, from, to)
      const was = await asItWas(h, from, to)
      expect([from - at, to - at, JSON.stringify(now)]).toEqual([from - at, to - at, JSON.stringify(was)])
    }
  })

  test('the same meeting held on two accounts is one event, and the one drawn is the one stored first, as it was', async () => {
    const { h } = await store(1)
    const now = await agenda(h, T0 - DAY, T0 + 3 * DAY)
    const was = await asItWas(h, T0 - DAY, T0 + 3 * DAY)
    expect(JSON.stringify(now)).toBe(JSON.stringify(was))
    const shared = now.events.filter((e) => e.accounts.length === 2)
    expect(shared.length).toBeGreaterThan(0)
    // The copy drawn is the one stored first: the first calendar's (the other is the same meeting on another account, stored after it).
    for (const e of shared) expect(e.id.startsWith('tessa@ashgrove.example|')).toBe(true)
  })

  test('a block is never in it, whatever it covers; an event is, once, however many calendars hold it', async () => {
    const { h } = await store(1)
    const now = await agenda(h, T0, T0 + 14 * DAY)
    expect(now.events.some((e) => e.title === 'Busy')).toBe(false)
    const ids = now.events.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('with the hour’s events as a sync writes them: nothing is lost between the store and the answer', async () => {
    const h = harness()
    for (const a of ACCOUNTS) {
      h.connect(a)
      h.google.addCalendar(a, { id: a, summary: a, primary: true })
    }
    const iso = (ms: number) => new Date(ms).toISOString()
    h.google.setEvent(ACCOUNTS[0] as string, ACCOUNTS[0] as string, { id: 'short', summary: 'Standup', start: iso(T0 + HOUR), end: iso(T0 + 2 * HOUR) })
    h.google.setEvent(ACCOUNTS[1] as string, ACCOUNTS[1] as string, { id: 'trip', summary: 'Trip', start: iso(T0 - 3 * DAY), end: iso(T0 + 6 * DAY) })
    h.google.setEvent(ACCOUNTS[2] as string, ACCOUNTS[2] as string, { id: 'earlier', summary: 'Before', start: iso(T0 - 2 * HOUR), end: iso(T0 - HOUR) })
    await h.work()
    const now = await agenda(h, T0, T0 + DAY)
    expect(now.events.map((e) => e.title)).toEqual(['Trip', 'Standup'])
    expect(JSON.stringify(now)).toBe(JSON.stringify(await asItWas(h, T0, T0 + DAY)))
  })
})

describe('the migration', () => {
  test('is the eighth: two partial indexes, no row changed, and an older store gets them when it is opened', async () => {
    expect(CALENDAR_VERSION).toBe(8)
    expect(CALENDAR_MIGRATIONS).toHaveLength(8)
    const mem = memoryDatabase()
    for (let i = 0; i < 7; i++) mem.sql.exec(CALENDAR_MIGRATIONS[i] as string)
    mem.sql.exec(`CREATE TABLE "calendar_meta" ("id" TEXT PRIMARY KEY CHECK ("id" = 'version'), "applied" INTEGER NOT NULL)`)
    mem.sql.exec(`INSERT INTO calendar_meta (id, applied) VALUES ('version', 7)`)
    mem.db.run(`INSERT INTO account (address, label, hue, state, first_seen_at) VALUES ('a@x.example', 'a', 0, 'live', 1)`)
    mem.db.run(`INSERT INTO calendar (id, account, google_id, name, shown) VALUES ('a@x.example|c', 'a@x.example', 'c', 'c', 1)`)
    mem.db.run(`INSERT INTO event (calendar_id, id, title, start_ms, end_ms, all_day, status) VALUES ('a@x.example|c', 'e', 'Standup', 1000, 2000, 0, 'confirmed')`)
    mem.db.run(`INSERT INTO event (calendar_id, id, title, start_ms, end_ms, all_day, status, block) VALUES ('a@x.example|c', 'b', 'Busy', 1000, 2000, 0, 'confirmed', 'm')`)
    mem.db.run(`INSERT INTO event (calendar_id, id, title, start_ms, end_ms, all_day, status) VALUES ('a@x.example|c', 'long', 'Trip', 1000, ${1000 + 5 * DAY}, 1, 'confirmed')`)
    const before = mem.db.query(`SELECT * FROM event ORDER BY id`).all()
    expect(migrate(mem.sql)).toBe(8)
    expect(mem.db.query(`SELECT * FROM event ORDER BY id`).all()).toEqual(before)
    const idx = (name: string, span: string) => (mem.db.query(`SELECT count(*) AS n FROM event INDEXED BY ${name} WHERE block IS NULL AND end_ms - start_ms ${span} ${SHORT_EVENT_MS}`).get() as { n: number }).n
    // The block is in neither; the short event in the first, the long in the second.
    expect([idx('event_short_idx', '<='), idx('event_long_idx', '>')]).toEqual([1, 1])
    // The old index is still there for what reads by `end_ms`.
    expect(mem.db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'event_time_idx'`).all()).toHaveLength(1)
  })

  test('a build that does not know it refuses the store it was made in, loudly; one that does applies it twice as once', () => {
    const mem = memoryDatabase()
    migrate(mem.sql)
    // Said as an older build says it: the store is marked as at a version past what it knows.
    mem.sql.exec(`UPDATE calendar_meta SET applied = ${CALENDAR_VERSION + 1} WHERE id = 'version'`)
    expect(() => migrate(mem.sql)).toThrow('deploy forwards rather than back')
    mem.sql.exec(`UPDATE calendar_meta SET applied = ${CALENDAR_VERSION} WHERE id = 'version'`)
    expect(migrate(mem.sql)).toBe(CALENDAR_VERSION)
  })
})
