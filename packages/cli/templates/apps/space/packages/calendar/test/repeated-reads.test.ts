import { describe, expect, test } from 'bun:test'
import { DAY, HOUR, type Harness, harness, T0 } from '../test-support/harness'

/**
 * WHAT ONE RUN OF THE ALARM AND ONE SCREEN'S READ ASK THE STORE, COUNTED. A real install's traces showed `SELECT * FROM calendar WHERE account = ?1` in bursts of 79 to 121 inside ONE alarm, because the busy blocks' plan asked an
 * account's calendars once for every block it held (a block of a meeting that has been is never taken down, and a store holds three months of them), and a screen's read asked an account's calendars three times for the three
 * things it says of the account. Each account's calendars are read once now, and an account is not asked about for a block that stands for something.
 */

const Z = 'tessa@northfield.example'
const F = 'tessa@ashgrove.example'
const G = 'tessa_marlow@gmail.com'
const iso = (ms: number) => new Date(ms).toISOString()

const OF_AN_ACCOUNT = /^SELECT \* FROM calendar WHERE account = \?1/

/** The statements a piece of work runs, by their text. */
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

const readsOfAccounts = (statements: string[]): number => statements.filter((q) => OF_AN_ACCOUNT.test(q)).length

/**
 * Three accounts with the switch on and a month of meetings, each of which has made its "Busy" on the two accounts that do not hold it, then the clock moved past all of them: what a store holds after a few weeks of use, where
 * every block is of a meeting that has been.
 */
async function aMonthOfBlocks() {
  const h = harness()
  for (const a of [Z, F, G]) {
    h.connect(a)
    h.google.addCalendar(a, { id: a, summary: a, primary: true })
  }
  await h.engine.work()
  for (let i = 1; i <= 30; i++)
    h.google.setEvent(Z, Z, { id: `m${i}`, summary: `Meeting ${i}`, iCalUID: `m${i}@meet.test`, start: iso(T0 + i * HOUR), end: iso(T0 + i * HOUR + HOUR / 2) })
  h.store.askAll()
  await h.engine.work()
  const on = await h.engine.setBlocking(true)
  expect(on.ok).toBe(true)
  // The blocks are made twenty to a run, a few seconds apart.
  for (let run = 0; run < 8; run++) {
    await h.engine.work()
    h.advance(6000)
  }
  expect(h.rows<{ n: number }>(`SELECT count(*) AS n FROM event WHERE block IS NOT NULL`)[0]?.n).toBe(60)
  h.advance(40 * HOUR)
  return h
}

describe('one run of the alarm, with the busy blocks on and a month of blocks held', () => {
  test('asks an account’s calendars a few times, not for each of the sixty blocks', async () => {
    const h = await aMonthOfBlocks()
    const { statements } = await ran(h, () => h.engine.work())
    // The sync reads each account's calendars once and the plan once: well under what sixty blocks made of it (69 before).
    expect(readsOfAccounts(statements)).toBeLessThanOrEqual(2 * 3)
  })

  test('a run that has nothing to do changes nothing and writes nothing to Google', async () => {
    const h = await aMonthOfBlocks()
    // The first run after the clock moved reads the calendars again (the safety resync); the next has nothing owed.
    await h.engine.work()
    const before = h.google.writes.length
    const tellsBefore = h.told.n
    const { done } = await ran(h, () => h.engine.work())
    expect(done).toBeUndefined()
    expect(h.google.writes.length).toBe(before)
    expect(h.told.n).toBe(tellsBefore)
  })

  test('a switch turned off still takes every block down, each account asked about once', async () => {
    const h = await aMonthOfBlocks()
    // The blocks of the meetings that have been stand; only the future ones are taken down, so put the clock back among them.
    h.advance(-40 * HOUR)
    const off = await h.engine.setBlocking(false)
    expect(off.ok).toBe(true)
    const { statements } = await ran(h, () => h.engine.work())
    const removed = h.google.writes.filter((w) => w.op === 'events.delete').length
    expect(removed).toBe(20)
    // Twenty removals in the run, each of an account that can be written to: asked about once for each account, not for each block.
    expect(readsOfAccounts(statements)).toBeLessThanOrEqual(2 * 3)
  })
})

describe('a screen’s read', () => {
  async function accounts() {
    const h = harness()
    for (const a of [Z, F, G]) {
      h.connect(a)
      h.google.addCalendar(a, { id: a, summary: a, primary: true })
    }
    // A second and a third calendar on Z, whose names sort after the main one, with a failure on each.
    h.google.addCalendar(Z, { id: 'team', summary: 'Team', accessRole: 'owner' })
    h.google.addCalendar(Z, { id: 'aaa', summary: 'Aardvark', accessRole: 'owner' })
    await h.engine.work()
    return h
  }

  test('the agenda asks no account for its calendars once for each thing it says of it', async () => {
    const h = await accounts()
    const { done, statements } = await ran(h, () => h.engine.agenda(T0 - DAY, T0 + 14 * DAY))
    expect(done.ok).toBe(true)
    expect(readsOfAccounts(statements)).toBe(0)
  })

  test('and says what it said: the state, the reason from the first calendar that has a problem, and when each account was read', async () => {
    const h = await accounts()
    const ids = h.rows<{ id: string; name: string }>(`SELECT id, name FROM calendar WHERE account = '${Z}' ORDER BY is_primary DESC, name`)
    expect(ids.map((c) => c.name)).toEqual([Z, 'Aardvark', 'Team'])
    for (const c of ids.slice(1)) h.store.recordCalendarFailure(c.id, `${c.name} did not answer`)
    const got = await h.engine.agenda(T0 - DAY, T0 + 14 * DAY)
    if (!got.ok) throw new Error(got.error)
    const mine = got.value.accounts.find((a) => a.address === Z)
    // The order `calendars(address)` gave them: the main calendar, then by name. The first with a problem is Aardvark's.
    expect(mine?.reason).toBe(`The last read of Aardvark (${Z}) failed: Aardvark did not answer`)
    expect(mine?.state).toBe('live')
    const views = await h.engine.calendars()
    if (!views.ok) throw new Error(views.error)
    const settings = views.value.find((a) => a.address === Z)
    expect(mine?.readAt).toBe(settings?.readAt ?? null)
    expect(got.value.accounts.map((a) => a.address).sort()).toEqual([F, G, Z].sort())
  })

  test('Settings’ view of the busy blocks asks each account’s calendars once', async () => {
    const h = await aMonthOfBlocks()
    const { done, statements } = await ran(h, () => h.engine.blocking())
    expect(done.ok).toBe(true)
    expect(readsOfAccounts(statements)).toBeLessThanOrEqual(3)
  })
})

describe('what an alarm says of the next one', () => {
  test('an idle install’s alarm names who asked for the next ring and how far on, so a trace shows what rings it', async () => {
    const h = await aMonthOfBlocks()
    await h.engine.work()
    h.logs.length = 0
    await h.engine.work()
    expect(h.logs.filter((l) => l.startsWith('calendar: the next alarm'))).toEqual(['calendar: the next alarm is in 3600 seconds, asked for by the sync'])
  })

  test('a notification that wakes it says its state and nothing that opens a channel', async () => {
    const h = await aMonthOfBlocks()
    const channel = h.google.channels[0]
    expect(channel).toBeDefined()
    h.logs.length = 0
    const accepted = await h.engine.receivePush({ channelId: channel?.id ?? '', token: channel?.token ?? null, resourceId: channel?.resourceId ?? null, state: 'exists' })
    expect(accepted).toBe(true)
    expect(h.logs).toEqual(['calendar: a notification (exists) woke the alarm'])
  })
})
