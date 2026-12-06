// A push tells the open pages only when it stored something a page shows. A bridge's or Gmail's push that brings nothing new stamps its mailbox (when it came, how far it has read) and nothing else; every page that is told
// reads the menu, the list and the open conversation again, so a stamp told to them is a read of everything for nothing. Held through the real Durable Object over a real SQLite, with what the live object was told counted.
import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, mock, test } from 'bun:test'
import { deferredStart } from '../test-support/deferred-start'
import { harness } from '../test-support/harness'
import { sqlOver } from '../test-support/sql-over-sqlite'
import * as telegram from '../test-support/telegram'
import * as texts from '../test-support/texts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

interface Pushed {
  call(method: string, args: unknown[]): Promise<unknown>
  alarm(): Promise<void>
  mailroom: { runAlarm: () => Promise<unknown> }
  jmapRoom: { runAlarm: () => Promise<unknown> }
}
let InboxDO: new (ctx: unknown, env: unknown) => Pushed

beforeAll(async () => {
  InboxDO = ((await import('../src/durable')) as unknown as { InboxDO: typeof InboxDO }).InboxDO
})

async function made() {
  const start = deferredStart()
  const db = new Database(':memory:')
  db.run('PRAGMA foreign_keys = ON')
  const ctx = {
    storage: {
      sql: sqlOver(db),
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
    waitUntil: () => {},
  }
  const told: number[] = []
  const live = {
    idFromName: (n: string) => n,
    get: () => ({ tell: () => void told.push(Date.now()), openPeople: () => [], nudge: () => {} }),
  }
  const object = new InboxDO(ctx, { LIVE: live }) as Pushed
  await start.started()
  return { object, told }
}

describe('a Telegram push', () => {
  test('that stores a message tells the pages; the same push again, and one with nothing in it, tell nobody', async () => {
    const { object, told } = await made()
    const news = telegram.push([telegram.chat()], [telegram.message({ id: 5 })], { position: telegram.POSITION })
    await object.call('pushTelegram', [news])
    expect(told).toHaveLength(1)
    await object.call('pushTelegram', [news])
    await object.call('pushTelegram', [telegram.push([telegram.chat()], [], { position: telegram.POSITION })])
    expect(told).toHaveLength(1)
    // And one more message is news again.
    await object.call('pushTelegram', [
      telegram.push([telegram.chat()], [telegram.message({ id: 6, text: 'and another' })]),
    ])
    expect(told).toHaveLength(2)
  })
})

describe('a texts push', () => {
  test('that stores a text tells the pages; the same push again, and one with nothing in it, tell nobody', async () => {
    const { object, told } = await made()
    const news = texts.push([texts.person()], [texts.message({ id: 'm1' })])
    await object.call('pushTexts', [news])
    expect(told).toHaveLength(1)
    await object.call('pushTexts', [news])
    await object.call('pushTexts', [texts.push([texts.person()], [])])
    expect(told).toHaveLength(1)
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm2', text: 'again' })])])
    expect(told).toHaveLength(2)
  })
})

describe('the stamps a mailbox keeps (`Inbox.stamp`)', () => {
  /** A store whose port hears the stamped rows, and a tap on the rows every statement writes. */
  async function stamped() {
    const h = harness({}, { ai: null })
    h.google.mailbox.add({
      id: 'g0',
      threadId: 't0',
      from: 'A <a@x.example>',
      subject: 's',
      at: Date.parse('2026-10-20T11:00:00Z'),
      labels: ['INBOX'],
    })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const id = (h.db.query(`SELECT id FROM mailbox WHERE kind = 'gmail'`).get() as { id: string }).id
    const ports = (
      h.inbox as unknown as { ports: { quiet?: (n: number) => void; sql: { exec: (...a: never[]) => unknown } } }
    ).ports
    const heard = { stamped: 0, written: 0 }
    ports.quiet = (n) => {
      heard.stamped += n
    }
    const real = ports.sql
    ports.sql = {
      exec: (...a: never[]) => {
        const c = real.exec(...a) as { rowsWritten?: number }
        heard.written += c.rowsWritten ?? 0
        return c
      },
    }
    return { h, id, heard }
  }

  test('a push, and a sync that had nothing to mend, write only stamps', async () => {
    const { h, id, heard } = await stamped()
    h.inbox.recordPush(id)
    h.inbox.recordSyncSuccess(id, null)
    expect(heard.written).toBeGreaterThan(0)
    expect(heard.stamped).toBe(heard.written)
  })

  test('a push that answers "pushes may be broken" is a change a page shows: the amber goes, and the push after it is a stamp again', async () => {
    const { h, id, heard } = await stamped()
    const amber = () => h.inbox.mailboxStatus(id)?.health.reasons.filter((r) => r.includes('pushes may be broken'))
    h.tick()
    h.inbox.markPushSuspect(id)
    expect(amber()).toHaveLength(1)
    heard.written = 0
    heard.stamped = 0
    h.tick()
    h.inbox.recordPush(id)
    // Written, and not all of it a stamp: a call that wrote this tells the open pages (rows written less stamps is above nothing, as the object reads it).
    expect(heard.written).toBeGreaterThan(0)
    expect(heard.written - heard.stamped).toBeGreaterThan(0)
    expect(amber()).toEqual([])
    // Nothing is suspected now: the next push brings a time and nothing a page shows.
    heard.written = 0
    heard.stamped = 0
    h.tick()
    h.inbox.recordPush(id)
    expect(heard.written).toBeGreaterThan(0)
    expect(heard.stamped).toBe(heard.written)
  })

  test('a push while nothing is suspected, and one that arrives after the suspicion was answered, are quiet', async () => {
    const { h, id, heard } = await stamped()
    h.tick()
    h.inbox.markPushSuspect(id)
    h.tick()
    h.inbox.recordPush(id)
    heard.written = 0
    heard.stamped = 0
    h.tick()
    h.inbox.recordPush(id)
    h.tick()
    h.inbox.recordPush(id)
    expect(heard.written).toBeGreaterThan(0)
    expect(heard.stamped).toBe(heard.written)
  })

  test('a sync that clears an error is a change a page shows, and is not a stamp', async () => {
    const { h, id, heard } = await stamped()
    h.inbox.recordFailure(id, 'Google said no')
    heard.written = 0
    heard.stamped = 0
    h.inbox.recordSyncSuccess(id, null)
    expect(heard.written).toBeGreaterThan(0)
    expect(heard.stamped).toBe(0)
  })
})
