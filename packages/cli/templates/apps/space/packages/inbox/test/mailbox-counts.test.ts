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
  const h = harness({}, { jmap: true })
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

describe('the menu reads each table once for all of them', () => {
  test('one grouped read of messages and one of conversations for the five statuses, and no count per mailbox', async () => {
    const h = await everyKind()
    h.tick(20_000)
    const ran = tap(h)
    await menu(h)
    expect(perMailbox(ran)).toEqual([])
    expect(grouped(ran, 'message')).toHaveLength(1)
    expect(grouped(ran, 'conversation')).toHaveLength(1)
  })

  test('each grouped read goes over its table once, in the order of a covering index, and searches no index once for each mailbox', async () => {
    const h = await everyKind()
    h.tick(20_000)
    const ran = tap(h)
    await menu(h)
    for (const table of ['message', 'conversation'] as const) {
      const [one] = grouped(ran, table)
      const plan = (
        h.db.query(`EXPLAIN QUERY PLAN ${(one as Ran).query}`).all(...((one as Ran).bindings as never[])) as {
          detail: string
        }[]
      ).map((p) => p.detail)
      // One line: the table is gone over once (a SEARCH of the range "has a mailbox" over a covering index is one pass over the index, not a lookup for each mailbox), the index already holds the groups in order so
      // nothing is sorted (a sort reads every row twice), and no row of the table itself is read for it (migration 24's `message_mailbox_idx` and `conversation_mailbox_idx` cover these reads).
      expect(plan, `${table}: ${plan.join(' | ')}`).toHaveLength(1)
      expect(plan[0], table).toMatch(/\b(SCAN|SEARCH) (message|conversation|m|c) USING COVERING INDEX \w+_mailbox_idx(?: \(mailbox_id>\?\))?$/)
    }
  })

  test('a check-in that is not due, and a read, leave the counts standing: asked again, nothing is read again', async () => {
    const h = await everyKind()
    h.tick(20_000)
    await menu(h)
    const ran = tap(h)
    await menu(h)
    await menu(h)
    expect(grouped(ran, 'message')).toHaveLength(0)
    expect(grouped(ran, 'conversation')).toHaveLength(0)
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
    const ran = tap(h)
    const after = await menu(h)
    expect(grouped(ran, 'message')).toHaveLength(1)
    const textsId = (h.db.query(`SELECT id FROM mailbox WHERE kind = 'texts'`).get() as { id: string }).id
    for (const [id, was] of before) {
      expect(after.get(id)?.messages, id).toBe(id === textsId ? was.messages + 2 : was.messages)
    }
    expect(after).toEqual(oldCounts(h))
  })

  test('counts that are kept are not kept for long: after fifteen seconds they are read again, as the kept fold of every conversation is', async () => {
    const h = await everyKind()
    h.tick(20_000)
    await menu(h)
    const ran = tap(h)
    h.tick(16_000)
    await menu(h)
    expect(grouped(ran, 'message')).toHaveLength(1)
  })
})
