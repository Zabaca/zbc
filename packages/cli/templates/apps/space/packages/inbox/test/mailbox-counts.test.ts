import { describe, expect, test } from 'bun:test'
import { BRIDGE, harness, T0, TEXTS_BRIDGE } from '../test-support/harness'
import { rawMail } from '../test-support/raw-mail'
import * as telegram from '../test-support/telegram'
import * as texts from '../test-support/texts'

/**
 * The messages and conversations each mailbox holds, as every mailbox's status says them (Gmail, a business mailbox, Telegram, texts, the mail server's). The menu reads all five statuses, and each used to count its own
 * mailbox by reading the whole message table and the whole conversation table: the menu's cost grew with the number of mailboxes times the size of the store. Now the counts come from one grouped read of each table,
 * made once for a state of the store and shared by every status. Held here, over the real store on a real SQLite with the real migrations: the same numbers as the old per-mailbox count gave, a grouped read of each
 * table once for all five statuses, no per-mailbox count at all, and a fresh count after a write.
 */

type H = ReturnType<typeof harness>
type Ran = { query: string; bindings: unknown[] }

const DAY = 24 * 60 * 60 * 1000

/** Every statement the store runs from now on, in order, as it was given to SQLite. */
function tap(h: H): Ran[] {
  const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
  const real = ports.sql
  const ran: Ran[] = []
  ports.sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      ran.push({ query, bindings })
      return real.exec(query, ...bindings)
    },
  }
  return ran
}

const squash = (query: string) => query.replace(/\s+/g, ' ').trim()
const grouped = (ran: Ran[], table: 'message' | 'conversation') =>
  ran.filter((r) => new RegExp(`FROM ${table} .*GROUP BY mailbox_id`, 'i').test(squash(r.query)))
/** What each mailbox's count was before: one count of a whole table for each mailbox and each table. */
const perMailbox = (ran: Ran[]) =>
  ran.filter((r) => /count\(\*\)[^()]* FROM (message|conversation) WHERE mailbox_id = \?1/i.test(squash(r.query)))

/** A Gmail account, a business mailbox, Telegram, texts and a mail server's mailbox, each holding mail of its own (and the Gmail account two conversations and the texts two). */
async function everyKind() {
  const h = harness({}, { jmap: true, readsSummary: true })
  h.google.mailbox.add({ id: 'z1', threadId: 'tz1', from: 'Dana Smith <dana@example.com>', subject: 'Quote', at: T0 })
  h.google.mailbox.add({
    id: 'z2',
    threadId: 'tz2',
    from: 'Arun Mehta <arun@example.org>',
    subject: 'Seed round',
    at: T0,
  })
  h.google.mailbox.add({
    id: 'z3',
    threadId: 'tz2',
    from: 'Arun Mehta <arun@example.org>',
    subject: 'Re: Seed round',
    at: T0,
  })
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
  await h.deliver(rawMail('first'))
  await h.bridge(
    BRIDGE,
    '/api/push',
    telegram.push([telegram.chat()], [telegram.message({ id: 5 }), telegram.message({ id: 6 })], {
      position: telegram.POSITION,
    }),
  )
  await h.texts(
    TEXTS_BRIDGE,
    '/api/push',
    texts.push(
      [texts.person(), texts.person({ id: 'c-3001', name: 'Eli Park', address: '+15555550124' })],
      [texts.message({ id: 'm1' }), texts.message({ id: 'm2', chatId: 'c-3001' })],
    ),
  )
  h.jmapServer.deliver({ subject: 'Unread', from: 'Dana Smith <dana@example.com>', at: T0 - 2 * DAY })
  h.jmapServer.deliver({ subject: 'Another', from: 'Arun Mehta <arun@example.org>', at: T0 - 3 * DAY })
  await h.jmapRoom.requestJmapSync()
  await h.drain()
  return h
}

/** What the menu asks, in the order it asks: every kind's statuses. Answers each mailbox's messages and conversations by its id. */
async function menu(h: H): Promise<Map<string, { messages: number; conversations: number }>> {
  const all = [
    ...h.inbox.mailboxStatuses(),
    ...h.inbox.cloudflareMailboxes(),
    ...h.inbox.telegramMailboxes(),
    ...h.inbox.textsMailboxes(),
    ...h.jmapRoom.jmapMailboxes(),
  ]
  return new Map(all.map((s) => [s.id, { messages: s.messages, conversations: s.conversations }]))
}

/** The old count, by its own statements, for every mailbox in the store. */
function oldCounts(h: H) {
  const count = (table: string, id: string) =>
    (h.db.query(`SELECT count(*) AS n FROM ${table} WHERE mailbox_id = ?1`).get(id) as { n: number }).n
  return new Map(
    (h.db.query(`SELECT id FROM mailbox`).all() as { id: string }[]).map((m) => [
      m.id,
      { messages: count('message', m.id), conversations: count('conversation', m.id) },
    ]),
  )
}

describe('every status says what the per-mailbox count said', () => {
  test('all five kinds, each holding mail, and the numbers are not all the same', async () => {
    const h = await everyKind()
    const said = await menu(h)
    const was = oldCounts(h)
    expect(said.size).toBe(5)
    expect(said).toEqual(was)
    // The test world means something: mailboxes of different sizes, none empty.
    const sizes = [...said.values()].map((c) => c.messages)
    expect(new Set(sizes).size).toBeGreaterThan(1)
    expect(sizes.every((n) => n > 0)).toBe(true)
  })

  test('a mailbox with nothing in it counts zero, and messages that belong to no mailbox are counted in none', async () => {
    const h = await everyKind()
    // A draft of a new email belongs to no conversation and may belong to no mailbox.
    h.db.run(
      `UPDATE message SET mailbox_id = NULL WHERE id = (SELECT id FROM message WHERE mailbox_id IS NOT NULL LIMIT 1)`,
    )
    h.db.run(`INSERT INTO mailbox (id, kind, address, connected_at, connected_by, display_name)
              VALUES ('empty-one', 'cloudflare', 'nobody@ridgewaycycles.example', '2026-11-02T00:00:00.000Z', 'cloudflare', 'Nobody')`)
    h.tick(20_000)
    const said = await menu(h)
    expect(said.get('empty-one')).toEqual({ messages: 0, conversations: 0 })
    for (const [id, was] of oldCounts(h)) expect(said.get(id), id).toEqual(was)
  })

  test('the Cloudflare mailbox’s count of messages Clef judged is the same too', async () => {
    const h = await everyKind()
    const id = (h.db.query(`SELECT id FROM mailbox WHERE kind = 'cloudflare'`).get() as { id: string }).id
    h.db.run(`UPDATE message SET clef_junk = 0 WHERE mailbox_id = ?1`, [id])
    h.tick(20_000)
    const old = (
      h.db.query(`SELECT count(*) AS n FROM message WHERE mailbox_id = ?1 AND clef_junk IS NOT NULL`).get(id) as {
        n: number
      }
    ).n
    expect(old).toBeGreaterThan(0)
    expect(h.inbox.cloudflareMailboxes().find((m) => m.id === id)?.assistant.judged).toBe(old)
  })
})

describe('the menu counts no table: what each mailbox holds is kept', () => {
  test('the five statuses read the counters, and count no table and no mailbox', async () => {
    const h = await everyKind()
    h.tick(20_000)
    await menu(h)
    const ran = tap(h)
    await menu(h)
    expect(perMailbox(ran)).toEqual([])
    expect(grouped(ran, 'message')).toEqual([])
    expect(grouped(ran, 'conversation')).toEqual([])
    expect(
      ran.filter((r) => /count\(/i.test(r.query) && /FROM (message|conversation)\b/i.test(squash(r.query))),
    ).toEqual([])
    // What they read is the counters: a keyed read of `menu_total` for each, three per mailbox at most.
    const reads = ran.filter((r) => /\bmenu_total\b/.test(r.query))
    expect(reads.length).toBeGreaterThan(0)
    for (const r of reads) {
      const plan = (
        h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]
      ).map((p) => p.detail)
      expect(plan.join(' | '), r.query).not.toMatch(/\bSCAN\b/)
    }
  })

  test('a write is in the next read: a message stored in one mailbox is counted at once, in that mailbox alone', async () => {
    const h = await everyKind()
    h.tick(20_000)
    const before = await menu(h)
    await h.texts(
      TEXTS_BRIDGE,
      '/api/push',
      texts.push([texts.person()], [texts.message({ id: 'm9' }), texts.message({ id: 'm10' })]),
    )
    const after = await menu(h)
    const textsId = (h.db.query(`SELECT id FROM mailbox WHERE kind = 'texts'`).get() as { id: string }).id
    for (const [id, was] of before) {
      expect(after.get(id)?.messages, id).toBe(id === textsId ? was.messages + 2 : was.messages)
    }
    expect(after).toEqual(oldCounts(h))
  })

  test('every way a row is counted in or out moves the counter in the statement itself: a delete, a move to another mailbox, a conversation gone, a message judged', async () => {
    const h = await everyKind()
    const ids = (h.db.query(`SELECT id FROM mailbox ORDER BY id`).all() as { id: string }[]).map((m) => m.id)
    const same = async (what: string) => expect(await menu(h), what).toEqual(oldCounts(h))
    await same('as built')
    const [from, to] = ids as [string, string]
    h.db.run(`UPDATE message SET mailbox_id = ?2 WHERE id = (SELECT id FROM message WHERE mailbox_id = ?1 LIMIT 1)`, [
      from,
      to,
    ])
    await same('a message moved to another mailbox')
    h.db.run(`UPDATE message SET mailbox_id = NULL WHERE id = (SELECT id FROM message WHERE mailbox_id = ?1 LIMIT 1)`, [
      to,
    ])
    await same('a message taken out of every mailbox')
    h.db.run(`DELETE FROM message WHERE id = (SELECT id FROM message WHERE mailbox_id = ?1 LIMIT 1)`, [from])
    await same('a message deleted')
    h.db.run(
      `UPDATE conversation SET mailbox_id = ?2 WHERE id = (SELECT id FROM conversation WHERE mailbox_id = ?1 LIMIT 1)`,
      [from, to],
    )
    await same('a conversation moved')
    const gone = (h.db.query(`SELECT id FROM conversation WHERE mailbox_id = ?1 LIMIT 1`).get(to) as { id: string }).id
    for (const table of ['message', 'participant']) h.db.run(`DELETE FROM ${table} WHERE conversation_id = ?1`, [gone])
    h.db.run(`DELETE FROM conversation WHERE id = ?1`, [gone])
    await same('a conversation deleted')
    h.db.run(`UPDATE message SET clef_junk = 0.5 WHERE id = (SELECT id FROM message WHERE mailbox_id = ?1 LIMIT 1)`, [
      from,
    ])
    h.db.run(`UPDATE message SET clef_junk = NULL WHERE id = (SELECT id FROM message WHERE mailbox_id = ?1 LIMIT 1)`, [
      from,
    ])
    await same('a message judged and unjudged')
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({ holds: 0 })
  })
})
