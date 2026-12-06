import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { type MailScope, scopeOf } from '../src/queue'
import { logIfHeavy, meteredSql, RowsRead } from '../src/rows-read'
import { readChanges } from '../src/store/changes'
import { INBOX_MIGRATIONS, migrate } from '../src/store/schema'
import { CHANGES_PAGE, type Changes } from '../src/types'
import { AGENT, AGENT_AUD, firstGmail, harness, madeAgain, mint, STRANGER } from '../test-support/harness'
import { leaveOutOfOracle, memoryDatabase, sqlOver } from '../test-support/sql-over-sqlite'

/** The version a store is at before migration 24, the kept summary: rewound to it, the next `migrate` makes the summary, its totals and what came after again. */
const BEFORE_SUMMARY = 24
/** The version a store is at before migration 25, the index of what changed and the states of the mailboxes that can lapse. */
const BEFORE_CHANGES = 25

/**
 * WHAT CHANGED SINCE A NUMBER (migration 25, src/store/changes.ts; the inbox's ADR 0001 decision 47): the read a watcher of Claude's asks, answered from the kept summary by an index. Held here:
 *
 *  1. what it says: nothing for a first ask but where the store stands; each conversation that changed, once, with the facts a watcher decides from and none of a message's words; the mailboxes whose state changed;
 *  2. that asking again from the number it gave loses nothing, whatever a page's cut: more than a page of changes, and a number shared by a whole pass;
 *  3. that it is cut to what the owner may read, and that it tells a store restored to an earlier point;
 *  4. what it costs: about nothing when nothing changed, the changed rows when something did, and the same however large the store, held by the plan of every statement and by the rows each reads (the same count the
 *     object logs, as `inbox: call changedSince read <n> rows`, when it passes 5,000);
 *  5. the migration: the index and the mailbox states are made over a store that holds mail, and the three triggers write a state only when the state word changes.
 */

type H = ReturnType<typeof harness>
const EVERYONE: MailScope = { mailboxIds: null, unfiled: true }
const rows = <R>(h: H, sql: string, ...args: unknown[]): R[] => h.db.query(sql).all(...(args as never[])) as R[]

const arrival = (n: number, from = `p${n}@example.org`, name = `Person ${n}`) =>
  `Return-Path: <${from}>\nMIME-Version: 1.0\nFrom: ${name} <${from}>\nDate: Mon, 10 Aug 2026 13:00:00 -0700\nMessage-ID: <chg${n}@example.org>\nSubject: Matter ${n}\nTo: info@ridgewaycycles.example\nContent-Type: text/plain; charset="UTF-8"\n\nA body that must never be told to a watcher: ${n}.\n`

/** `count` conversations in the business mailbox, one message each, arriving one after another. */
async function arrive(h: H, from: number, count: number): Promise<void> {
  for (let n = from; n < from + count; n++) {
    h.tick(1000)
    expect(
      (await h.deliver(arrival(n), { from: `p${n}@example.org`, to: 'info@ridgewaycycles.example' })).entered,
    ).toBe('filed')
    // The object settles the summary at the end of every call that wrote (`InboxDO.call`); the harness calls the store directly, so it is done here, and each arrival has a number of its own.
    h.inbox.settleSummary()
  }
}

async function world(conversations = 3): Promise<H> {
  const h = harness({}, { ai: null })
  await arrive(h, 1, conversations)
  await h.drain()
  return h
}

/** Every statement the store runs from now on, with the rows each hands back (what a statement that searches by key or index reads, and a floor for one that does not). */
function tap(h: H) {
  const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
  const real = ports.sql
  const ran: { query: string; bindings: unknown[]; returned: number }[] = []
  ports.sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const cursor = real.exec(query, ...bindings) as {
        toArray: () => unknown[]
        one: () => unknown
        rowsWritten: number
      }
      const entry = { query, bindings, returned: 0 }
      ran.push(entry)
      return {
        ...cursor,
        rowsWritten: cursor.rowsWritten,
        toArray: () => {
          const out = cursor.toArray()
          entry.returned = out.length
          return out
        },
        one: () => {
          const out = cursor.one()
          entry.returned = 1
          return out
        },
      }
    },
  }
  return {
    ran,
    returned: () => ran.reduce((n, r) => n + r.returned, 0),
    restore: () => {
      ports.sql = real
    },
  }
}

const plan = (h: H, r: { query: string; bindings: unknown[] }) =>
  (h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]).map(
    (p) => p.detail,
  )

describe('what it says', () => {
  test('a first ask lists nothing and says where the store stands; asking from that number finds nothing until something changes', async () => {
    const h = await world()
    const first = h.inbox.changedSince(null)
    expect(first).toEqual({
      since: null,
      number: first.number,
      more: false,
      reset: false,
      conversations: [],
      mailboxes: [],
    })
    expect(first.number).toBeGreaterThan(0)
    const quiet = h.inbox.changedSince(first.number)
    expect(quiet).toEqual({
      since: first.number,
      number: first.number,
      more: false,
      reset: false,
      conversations: [],
      mailboxes: [],
    })
  })

  test('a new conversation is one change with the facts a watcher decides from, and never a word of the message', async () => {
    const h = await world()
    const from = h.inbox.changedSince(null).number
    h.tick(60_000)
    await arrive(h, 10, 1)
    const got = h.inbox.changedSince(from)
    expect(got.conversations).toHaveLength(1)
    const c = got.conversations[0] as Changes['conversations'][number]
    expect(c).toMatchObject({
      open: true,
      unread: true,
      drafts: 0,
      newestDirection: 'in',
      newestFromClaude: false,
      inbound: { from: 'p10@example.org' },
      subject: 'Matter 10',
      mailbox: { address: 'info@ridgewaycycles.example' },
    })
    expect(c.changedNo).toBeGreaterThan(from)
    expect(got.number).toBeGreaterThanOrEqual(c.changedNo)
    // Nothing a message says is in the answer: not its body, not a snippet.
    expect(JSON.stringify(got)).not.toContain('must never be told')
    expect(Object.keys(c).sort()).toEqual(
      [
        'changedNo',
        'drafts',
        'id',
        'inbound',
        'lastActivityAt',
        'mailbox',
        'newestDirection',
        'newestFromClaude',
        'open',
        'subject',
        'unread',
      ].sort(),
    )
    // And asking again from the number it gave finds nothing more.
    expect(h.inbox.changedSince(got.number).conversations).toEqual([])
  })

  test('each kind of change to a conversation is a change: a read mark, a close, a draft, a reply that comes in', async () => {
    const h = await world()
    const id = (rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid LIMIT 1`)[0] as { id: string }).id
    const changed = (): string[] => {
      const got = h.inbox.changedSince(from)
      from = got.number
      return got.conversations.map((c) => c.id)
    }
    let from = h.inbox.changedSince(null).number
    h.tick(1000)
    rows(
      h,
      `UPDATE message SET read_at = '2026-11-10T13:00:00.000Z', read_by = 'owner' WHERE conversation_id = '${id}'`,
    )
    expect(changed()).toEqual([id])
    rows(
      h,
      `UPDATE message SET closed_at = '2026-11-10T13:05:00.000Z', closed_by = 'owner' WHERE conversation_id = '${id}'`,
    )
    expect(changed()).toEqual([id])
    // A write that changes nothing the summary holds (a column it does not read) is no change.
    rows(h, `UPDATE message SET body = body WHERE conversation_id = '${id}'`)
    expect(changed()).toEqual([])
    // Another conversation's change is its own, and the first is not told again.
    const other = (
      rows<{ id: string }>(h, `SELECT id FROM conversation WHERE id <> '${id}' ORDER BY rowid LIMIT 1`)[0] as {
        id: string
      }
    ).id
    rows(
      h,
      `UPDATE message SET read_at = '2026-11-10T13:10:00.000Z', read_by = 'owner' WHERE conversation_id = '${other}'`,
    )
    expect(changed()).toEqual([other])
  })

  test('oldest change first, each conversation once however often it changed, and its latest state', async () => {
    const h = await world(4)
    const ids = rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid`).map((r) => r.id)
    const from = h.inbox.changedSince(null).number
    for (const id of [ids[2], ids[0], ids[2], ids[1]] as string[]) {
      rows(
        h,
        `UPDATE message SET read_at = '2026-11-10T13:00:00.000Z', read_by = 'owner' WHERE conversation_id = '${id}'`,
      )
      h.inbox.changedSince(null)
      rows(h, `UPDATE message SET read_at = NULL, read_by = NULL WHERE conversation_id = '${id}'`)
      h.inbox.changedSince(null)
    }
    const got = h.inbox.changedSince(from)
    // The last change of each: ids[0], then ids[2] (changed twice, once in the middle), then ids[1].
    expect(got.conversations.map((c) => c.id)).toEqual([ids[0], ids[2], ids[1]] as string[])
    expect(got.conversations.every((c) => c.unread)).toBe(true)
    const numbers = got.conversations.map((c) => c.changedNo)
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
  })
})

describe('asking again from the number it gave loses nothing', () => {
  test('more than a page of changes comes in pages, oldest first, and the pages together are every change exactly once', async () => {
    const h = await world(0)
    const from = h.inbox.changedSince(null).number
    // Each arrival is its own call and its own change number, so the changes do not share one.
    await arrive(h, 100, CHANGES_PAGE * 2 + 37)
    const seen: string[] = []
    let since = from
    let pages = 0
    for (;;) {
      const got = h.inbox.changedSince(since)
      pages += 1
      expect(got.conversations.length).toBeLessThanOrEqual(CHANGES_PAGE)
      seen.push(...got.conversations.map((c) => c.id))
      expect(got.number).toBeGreaterThan(since)
      since = got.number
      if (!got.more) break
    }
    expect(pages).toBe(3)
    const all = rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid`).map((r) => r.id)
    expect(seen).toEqual(all)
    expect(h.inbox.changedSince(since).conversations).toEqual([])
  })

  test('a number shared by a whole pass is never cut in the middle: a page that would end inside it holds all of it, and asking on from its number reads the rest', () => {
    const { db, sql, transaction } = memoryDatabase()
    migrate(sql)
    // Summaries with no conversation behind them, made by hand: the suite's check of the summary against the messages leaves this store be.
    leaveOutOfOracle(db)
    // A store of summaries only: 150 conversations changed by ONE pass (one number) and 5 by later ones.
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, connected_at, connected_by) VALUES ('m', 'cloudflare', 'a@b.example', 'B', '2026-11-10T00:00:00Z', 'test')`,
    )
    const insert = db.prepare(
      `INSERT INTO conversation_summary (conversation_id, seq, mailbox_id, last_activity_at, open, unread, drafts, through, inbound_labels, inbound_unsubscribe, automated, client_ids, bulk, people, placed, changed_no)
       VALUES (?1, ?2, 'm', '2026-11-10T00:00:00Z', 1, 1, 0, 0, '[]', 0, 0, '[]', 0, '[]', '[]', ?3)`,
    )
    transaction(() => {
      for (let n = 0; n < 150; n++) insert.run(`a${n}`, n + 1, 5)
      for (let n = 0; n < 5; n++) insert.run(`b${n}`, 200 + n, 6 + n)
    })
    db.run(`UPDATE summary_clock SET n = 10`)
    const read = (since: number) => readFrom(sql, since)
    const first = read(0)
    expect(first.conversations).toHaveLength(150)
    expect(first.number).toBe(5)
    expect(first.more).toBe(true)
    const second = read(first.number)
    expect(second.conversations.map((c) => c.id)).toEqual(['b0', 'b1', 'b2', 'b3', 'b4'])
    expect(second.more).toBe(false)
    expect(second.number).toBe(10)
  })
})

/** The read over a bare SQL (a store of summaries and nothing else). */
const readFrom = (sql: ReturnType<typeof sqlOver>, since: number | null, scope: MailScope = EVERYONE) =>
  readChanges(sql, () => {}, since, scope)

describe('whose eyes', () => {
  test('a change in a mailbox the owner may not read moves the number on and tells nothing of itself', async () => {
    const h = await world()
    const mailboxes = rows<{ id: string }>(h, `SELECT id FROM mailbox ORDER BY rowid`).map((m) => m.id)
    const from = h.inbox.changedSince(null).number
    await arrive(h, 20, 1)
    const all = h.inbox.changedSince(from, EVERYONE)
    expect(all.conversations).toHaveLength(1)
    const nobody = scopeOf([], false)
    const hidden = h.inbox.changedSince(from, nobody)
    expect(hidden.conversations).toEqual([])
    expect(hidden.number).toBe(all.number)
    const onIt = scopeOf(mailboxes, false)
    expect(h.inbox.changedSince(from, onIt).conversations).toHaveLength(1)
  })

  test('a number beyond where the store stands is a restore: it lists nothing, says so, and answers where the store stands', async () => {
    const h = await world()
    const now = h.inbox.changedSince(null).number
    const got = h.inbox.changedSince(now + 50)
    expect(got).toEqual({ since: now + 50, number: now, more: false, reset: true, conversations: [], mailboxes: [] })
  })
})

describe('the mailboxes whose state changed', () => {
  test('a Gmail account that lapses, is disconnected and is connected again is a change each time, with its state word', async () => {
    const h = harness({}, { ai: null })
    h.google.mailbox.add({ id: 'x1', threadId: 'tx', from: 'Ann <ann@example.com>', subject: 'Hello' })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const id = (firstGmail(h.inbox) as { id: string }).id
    const states = (since: number) => h.inbox.changedSince(since).mailboxes.map((m) => `${m.address}:${m.state}`)
    let from = h.inbox.changedSince(null).number
    // The syncing, the pushes and the cursor that move all day are no change of state.
    h.inbox.recordPush(id)
    h.inbox.recordPush(id)
    expect(states(from)).toEqual([])
    h.inbox.markGrantLapsed(id)
    const lapsed = h.inbox.changedSince(from)
    expect(lapsed.mailboxes.map((m) => m.state)).toEqual(['lapsed'])
    expect(lapsed.mailboxes[0]).toMatchObject({ id, kind: 'gmail', changedNo: expect.any(Number) })
    from = lapsed.number
    // Lapsing again is not a change.
    h.inbox.markGrantLapsed(id)
    expect(states(from)).toEqual([])
    h.inbox.disconnectMailbox(id, 'owner', false)
    expect(h.inbox.changedSince(from).mailboxes.map((m) => m.state)).toEqual(['disconnected'])
    from = h.inbox.changedSince(null).number
    expect((await h.connect()).ok).toBe(true)
    expect(h.inbox.changedSince(from).mailboxes.map((m) => m.state)).toEqual(['connected'])
  })

  test('a mailbox of another kind (a business mailbox, Telegram, texts) has no state to tell, and a mailbox the scope may not read is not told', async () => {
    const h = harness({}, { ai: null })
    h.google.mailbox.add({ id: 'x1', threadId: 'tx', from: 'Ann <ann@example.com>', subject: 'Hello' })
    expect((await h.connect()).ok).toBe(true)
    const kinds = rows<{ kind: string }>(
      h,
      `SELECT m.kind FROM mailbox_state s JOIN mailbox m ON m.id = s.mailbox_id`,
    ).map((r) => r.kind)
    expect([...new Set(kinds)].sort()).toEqual(['gmail'])
    const id = (firstGmail(h.inbox) as { id: string }).id
    const from = h.inbox.changedSince(null).number
    h.inbox.markGrantLapsed(id)
    expect(h.inbox.changedSince(from, scopeOf([], true)).mailboxes).toEqual([])
    expect(h.inbox.changedSince(from, scopeOf([id], false)).mailboxes).toHaveLength(1)
  })
})

describe('what it costs', () => {
  test('nothing changed: the plan of every statement searches an index, and the rows it reads are the clock and the empty ends of two indexes', async () => {
    const h = await world(20)
    const now = h.inbox.changedSince(null).number
    const t = tap(h)
    expect(h.inbox.changedSince(now).conversations).toEqual([])
    // Nothing but the clock, the kept rules and the empty marks is read when nothing has changed since the number asked from.
    expect(t.returned()).toBeLessThanOrEqual(
      3 + (rows<{ n: number }>(h, `SELECT count(*) AS n FROM mailbox`)[0] as { n: number }).n,
    )
    h.inbox.changedSince(now - 1)
    for (const r of t.ran.filter((x) => /^\s*SELECT/i.test(x.query))) {
      const lines = plan(h, r).join(' | ')
      expect(lines, r.query).not.toMatch(/\bSCAN (conversation_summary|message|conversation|identity|mailbox_state)\b/)
    }
    t.restore()
  })

  test('the plan of what a change reads is by the index of change numbers, then the other tables by key', async () => {
    const h = await world(30)
    const from = h.inbox.changedSince(null).number
    await arrive(h, 50, 2)
    const t = tap(h)
    expect(h.inbox.changedSince(from).conversations).toHaveLength(2)
    const heavy = t.ran.filter((r) => /FROM conversation_summary s/.test(r.query))
    expect(heavy.length).toBeGreaterThan(0)
    for (const r of heavy) {
      const lines = plan(h, r)
      expect(lines.join(' | ')).toMatch(/SEARCH s USING (COVERING )?INDEX summary_changed_idx/)
      expect(lines.join(' | ')).not.toMatch(/\bSCAN\b/)
      // Ordered by the index itself: nothing is sorted.
      expect(lines.join(' | ')).not.toMatch(/USE TEMP B-TREE/)
    }
    t.restore()
  })

  test('the rows read are the rows that changed: none for a quiet store, a few for each change, and the same for a small store and one ten times its size', async () => {
    const small = await world(20)
    const large = await world(200)
    // The count the object logs for a call (`inbox: call <method> read <n> rows`): rows summed from the cursors of its statements.
    const cost = async (h: H, k: number): Promise<number> => {
      const from = h.inbox.changedSince(null).number
      await arrive(h, 1000 + Math.floor(Math.random() * 1000) * 1000, k)
      const meter = new RowsRead()
      const ports = (h.inbox as unknown as { ports: { sql: ReturnType<typeof sqlOver> } }).ports
      const real = ports.sql
      ports.sql = meteredSql(
        {
          exec(query: string, ...bindings: unknown[]) {
            const cursor = real.exec(query, ...bindings)
            let read = 0
            return {
              rowsWritten: cursor.rowsWritten,
              // A statement that searches by key or index reads the rows it hands back: that is what these ones do (the plans above), and a scan would show in the plan, not here.
              toArray: () => {
                const out = cursor.toArray()
                read = out.length
                return out
              },
              one: () => {
                const out = cursor.one()
                read = 1
                return out
              },
              get rowsRead() {
                return read
              },
            }
          },
        },
        meter,
      )
      const mark = meter.mark()
      const got = h.inbox.changedSince(from)
      expect(got.conversations).toHaveLength(k)
      const rowsRead = meter.since(mark)
      ports.sql = real
      // The line the object writes for a call that passes the threshold names this count.
      const said: string[] = []
      logIfHeavy('call changedSince', rowsRead, (l) => said.push(l))
      expect(said).toEqual([])
      return rowsRead
    }
    const quiet = async (h: H): Promise<number> => {
      const now = h.inbox.changedSince(null).number
      const t = tap(h)
      h.inbox.changedSince(now)
      const n = t.returned()
      t.restore()
      return n
    }
    // What every read of the summary does first (`settled`: the rules and the address list kept, one row for each mailbox, the two empty mark tables) and the clock: a few rows, none for a conversation.
    const mailboxes = (h: H) => (rows<{ n: number }>(h, `SELECT count(*) AS n FROM mailbox`)[0] as { n: number }).n
    expect(await quiet(small)).toBeLessThanOrEqual(3 + mailboxes(small))
    expect(await quiet(large)).toBe(await quiet(small))
    for (const k of [1, 5]) {
      const a = await cost(small, k)
      const b = await cost(large, k)
      expect(b, `k=${k}`).toBe(a)
      // Each change is its summary, its mailbox, the message it shows and the person who wrote: four rows, and a few for the clock; nothing that grows with the store.
      expect(a, `k=${k}`).toBeLessThanOrEqual(4 * k + 3 + mailboxes(small))
    }
  })
})

describe('while the summary is being built', () => {
  test('a change made while the build is under way is told, once, and the build itself is told as no change at all', async () => {
    const h = await world(6)
    // Put the store back as it was before migration 24 (as test/summary.test.ts does) and migrate it again: the summary is yet to be built, and reads answer from the messages meanwhile.
    for (const t of rows<{ name: string }>(h, `SELECT name FROM sqlite_master WHERE type = 'trigger'`))
      h.db.run(`DROP TRIGGER "${t.name}"`)
    for (const table of [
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
      'message_search_vocab',
      'person_search_vocab',
      'message_search',
      'person_search',
      'lead_count',
    ])
      h.db.run(`DROP TABLE "${table}"`)
    h.db.run(`DROP INDEX "identity_domain_idx"`)
    h.db.run(`UPDATE inbox_meta SET applied = ${BEFORE_SUMMARY}`)
    expect(migrate(sqlOver(h.db))).toBe(INBOX_MIGRATIONS.length)
    madeAgain(h)
    expect(h.inbox.summaryBuilding()).toBe(true)
    expect(rows(h, `SELECT 1 FROM conversation_summary`)).toHaveLength(0)
    const ids = rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid`).map((r) => r.id) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ]
    const start = h.inbox.changedSince(null)
    expect(start).toMatchObject({ conversations: [], mailboxes: [] })
    // One conversation is read, another comes in, while nothing has been built.
    h.tick(60_000)
    rows(
      h,
      `UPDATE message SET read_at = '2026-11-10T13:00:00.000Z', read_by = 'owner' WHERE conversation_id = '${ids[2]}'`,
    )
    await arrive(h, 90, 1)
    expect(h.inbox.summaryBuilding()).toBe(true)
    const told = h.inbox.changedSince(start.number)
    const newest = (
      rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid DESC LIMIT 1`)[0] as { id: string }
    ).id
    expect(told.conversations.map((c) => c.id).sort()).toEqual([ids[2], newest].sort())
    expect(told.conversations.find((c) => c.id === newest)).toMatchObject({
      open: true,
      unread: true,
      inbound: { from: 'p90@example.org' },
    })
    // The build goes on a few conversations at a time: it tells nothing new, whatever it makes, and asking again from the number gives finds nothing.
    let from = told.number
    for (let steps = 0; steps < 20; steps++) {
      const more = h.inbox.backfillSummary(2)
      const got = h.inbox.changedSince(from)
      expect(got.conversations, `step ${steps}`).toEqual([])
      from = got.number
      if (!more) break
    }
    expect(h.inbox.summaryBuilding()).toBe(false)
    // Whole, asking from the start still tells exactly the two that changed: not one of the six the build made.
    expect(
      h.inbox
        .changedSince(start.number)
        .conversations.map((c) => c.id)
        .sort(),
    ).toEqual([ids[2], newest].sort())
    // And a change after the build is told once, like any other.
    h.tick(60_000)
    rows(
      h,
      `UPDATE message SET read_at = '2026-11-10T14:00:00.000Z', read_by = 'owner' WHERE conversation_id = '${ids[4]}'`,
    )
    expect(h.inbox.changedSince(from).conversations.map((c) => c.id)).toEqual([ids[4]])
  })
})

describe('the daily repair', () => {
  test('a summary the daily check finds missing and makes again is a change: the conversation comes back into the lists, and a watcher is told', async () => {
    const h = await world(4)
    const ids = rows<{ id: string }>(h, `SELECT id FROM conversation ORDER BY rowid`).map((r) => r.id)
    const lost = ids[1] as string
    const from = h.inbox.changedSince(null).number
    // A write path that missed: the summary row is gone and nothing marks the conversation.
    h.db.run(`DELETE FROM conversation_summary WHERE conversation_id = '${lost}'`)
    expect(rows(h, `SELECT 1 FROM summary_dirty WHERE conversation_id = '${lost}'`)).toHaveLength(0)
    expect(h.inbox.summaryBuilding()).toBe(false)
    expect(h.inbox.checkSummary({ repair: false }).missing).toBe(1)
    expect(h.inbox.checkSummary().missing).toBe(1)
    const got = h.inbox.changedSince(from)
    expect(got.conversations.map((c) => c.id)).toEqual([lost])
    expect(got.conversations[0]?.changedNo).toBeGreaterThan(from)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({ missing: 0, stale: 0, extra: 0 })
  })
})

describe('the migration', () => {
  test('over a store at version 25 that holds mail, it adds the index and the states of the mailboxes that can lapse, at number 0, and nothing else changes', async () => {
    const db = new Database(':memory:')
    db.run('PRAGMA foreign_keys = ON')
    const sql = sqlOver(db)
    sql.exec(
      `CREATE TABLE IF NOT EXISTS "inbox_meta" ("id" TEXT PRIMARY KEY CHECK ("id" = 'version'), "applied" INTEGER NOT NULL)`,
    )
    for (let v = 0; v < BEFORE_CHANGES; v++) sql.exec(INBOX_MIGRATIONS[v] as string)
    sql.exec(`INSERT INTO inbox_meta (id, applied) VALUES ('version', ?1)`, BEFORE_CHANGES)
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, refresh_token, connected_at, connected_by) VALUES ('g1', 'gmail', 'a@x.example', 'A', 'tok', '2026-11-01T00:00:00Z', 'test')`,
    )
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, refresh_token, grant_lapsed_at, connected_at, connected_by) VALUES ('g2', 'gmail', 'b@x.example', 'B', 'tok', '2026-11-02T00:00:00Z', '2026-11-01T00:00:00Z', 'test')`,
    )
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, connected_at, connected_by) VALUES ('g3', 'gmail', 'c@x.example', 'C', '2026-11-01T00:00:00Z', 'test')`,
    )
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, connected_at, connected_by) VALUES ('cf', 'cloudflare', 'd@x.example', 'D', '2026-11-01T00:00:00Z', 'test')`,
    )
    const before = db.query(`SELECT count(*) AS n FROM mailbox`).get() as { n: number }
    expect(migrate(sql)).toBe(INBOX_MIGRATIONS.length)
    expect(db.query(`SELECT mailbox_id, state, changed_no FROM mailbox_state ORDER BY mailbox_id`).all()).toEqual([
      { mailbox_id: 'g1', state: 'connected', changed_no: 0 },
      { mailbox_id: 'g2', state: 'lapsed', changed_no: 0 },
      { mailbox_id: 'g3', state: 'disconnected', changed_no: 0 },
    ])
    expect(db.query(`SELECT count(*) AS n FROM mailbox`).get()).toEqual(before)
    const indexes = (db.query(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]).map(
      (i) => i.name,
    )
    expect(indexes).toContain('summary_changed_idx')
    expect(indexes).toContain('mailbox_state_changed_idx')
    // The migration's own fill is no change to anyone watching: the clock has not moved.
    expect(db.query(`SELECT n FROM summary_clock`).get()).toEqual({ n: 0 })
  })

  test('the triggers write a state only when the state word differs: a sync’s stamp, a cursor and a push are no write, a new mailbox is one and a deleted mailbox takes its state with it', () => {
    const { db, sql } = memoryDatabase()
    migrate(sql)
    const clock = () => (db.query(`SELECT n FROM summary_clock`).get() as { n: number }).n
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, refresh_token, connected_at, connected_by) VALUES ('g1', 'gmail', 'a@x.example', 'A', 'tok', '2026-11-01T00:00:00Z', 'test')`,
    )
    expect(clock()).toBe(1)
    db.run(
      `UPDATE mailbox SET last_sync_at = 'x', last_push_at = 'y', push_seq = push_seq + 1, history_id = '9' WHERE id = 'g1'`,
    )
    db.run(`UPDATE mailbox SET refresh_token = 'new' WHERE id = 'g1'`)
    expect(clock()).toBe(1)
    db.run(`UPDATE mailbox SET grant_lapsed_at = 'z' WHERE id = 'g1'`)
    expect(clock()).toBe(2)
    db.run(`UPDATE mailbox SET grant_lapsed_at = 'zz' WHERE id = 'g1'`)
    expect(clock()).toBe(2)
    db.run(`UPDATE mailbox SET grant_lapsed_at = NULL, refresh_token = NULL WHERE id = 'g1'`)
    expect(db.query(`SELECT state, changed_no FROM mailbox_state WHERE mailbox_id = 'g1'`).get()).toEqual({
      state: 'disconnected',
      changed_no: 3,
    })
    db.run(
      `INSERT INTO mailbox (id, kind, address, display_name, connected_at, connected_by) VALUES ('t1', 'telegram', 'tg', 'Telegram', '2026-11-01T00:00:00Z', 'test')`,
    )
    db.run(`UPDATE mailbox SET refresh_token = NULL WHERE id = 't1'`)
    expect(clock()).toBe(3)
    db.run(`DELETE FROM mailbox WHERE id = 'g1'`)
    expect(db.query(`SELECT count(*) AS n FROM mailbox_state`).get()).toEqual({ n: 0 })
  })
})

describe('Claude’s door', () => {
  const asAgent = async (h: H, path: string) =>
    h.app.request(
      `https://space.northfield.example${path}`,
      { headers: { 'cf-access-jwt-assertion': await mint(AGENT, { audience: AGENT_AUD }) } },
      h.env,
    )

  test('the read answers Claude’s token, takes a whole number or none, and refuses anything else and every other caller', async () => {
    const h = await world()
    const first = await asAgent(h, '/api/changes')
    expect(first.status).toBe(200)
    const { number } = (await first.json()) as Changes
    const again = await asAgent(h, `/api/changes?since=${number}`)
    expect(((await again.json()) as Changes).conversations).toEqual([])
    for (const bad of ['since=abc', 'since=-1', 'since=1.5', 'since=', 'since=99999999999999999999'])
      expect((await asAgent(h, `/api/changes?${bad}`)).status, bad).toBe(400)
    // A person's assertion, and no assertion, are not Claude's.
    const person = await h.app.request(
      'https://space.northfield.example/api/changes',
      { headers: { 'cf-access-jwt-assertion': await mint(STRANGER, { audience: AGENT_AUD }) } },
      h.env,
    )
    expect([401, 403]).toContain(person.status)
    expect((await h.app.request('https://space.northfield.example/api/changes', {}, h.env)).status).toBe(401)
  })

  test('the answer is no-store and carries no message’s words', async () => {
    const h = await world()
    const from = h.inbox.changedSince(null).number
    await arrive(h, 90, 1)
    const res = await asAgent(h, `/api/changes?since=${from}`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const text = await res.text()
    expect(text).toContain('Matter 90')
    expect(text).not.toContain('must never be told')
  })
})

describe('what remakes a conversation without changing what a watcher decides from is no change', () => {
  test('a contact’s Client, a contact’s name and a change of the owner’s addresses move no number; a message still does', async () => {
    const h = await world(3)
    h.inbox.settleSummary()
    const stands = (): number => (h.inbox.changedSince(null, EVERYONE) as Changes).number
    const before = stands()
    const contact = (
      rows<{ contact_id: string }>(h, `SELECT contact_id FROM identity WHERE address = 'p1@example.org'`)[0] as {
        contact_id: string
      }
    ).contact_id
    // A contact's Client and name are read by stage two of every conversation they are on: those are remade (and marked) and take no number.
    h.tick(1000)
    expect(h.inbox.assignClient(contact, 9, 'tessa@northfield.example')).toBeDefined()
    h.inbox.renameContact(contact, 'Person One', 'tessa@northfield.example')
    h.inbox.settleSummary()
    expect(rows(h, `SELECT 1 FROM conversation_summary WHERE changed_no > ${before}`)).toEqual([])
    expect(stands()).toBe(before)
    expect((h.inbox.changedSince(before, EVERYONE) as Changes).conversations).toEqual([])
    // The owner's addresses change (a rule's input): stage two is remade for the conversations of the contacts that held one, and no number moves.
    h.db.run(`UPDATE summary_meta SET value = '[]' WHERE key = 'inside'`)
    madeAgain(h)
    h.inbox.settleSummary()
    expect(stands()).toBe(before)
    // A message is a change as ever.
    await arrive(h, 10, 1)
    const after = h.inbox.changedSince(before, EVERYONE) as Changes
    expect(after.conversations).toHaveLength(1)
    expect(after.number).toBeGreaterThan(before)
  })
})
