import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { changesTheMailboxes } from '../src/store/store'
import { asker, harness, OWNER } from '../test-support/harness'
import { aMinuteLater, objectOver, telegramAsk, textsAsk, world } from '../test-support/quiet-world'
import { estimating } from '../test-support/rows-estimate'
import { sqlOver } from '../test-support/sql-over-sqlite'
import * as tg from '../test-support/telegram'
import * as tx from '../test-support/texts'

/**
 * THE OWNER'S OWN ADDRESSES ARE READ ONCE, NOT FOR EVERY SETTLE. `SELECT address FROM mailbox` ran 24 to 27 times in one request for the menu and 9 times in one for a conversation on a real install, because every settle of the
 * kept summary asks which addresses are inside, and a page's read settles a dozen times. They change only when a mailbox row comes, goes or has its address set, so the store keeps them in memory and the one place every
 * statement goes through (`Inbox.sql`) drops them for exactly those statements.
 */

const MAILBOX_READ = /^SELECT address FROM mailbox$/

describe('a request reads the mailboxes’ addresses at most once in the object’s life', () => {
  test('the menu, a person’s conversation and both bridges’ asks read them no more, on the real object over every kind of mailbox', async () => {
    const w = await world(1)
    const db = w.h.db as unknown as Database
    // Once, long ago: what a store keeps of its own work.
    const first = await objectOver(sqlOver(db), db)
    await first.call('telegramWork', [telegramAsk])
    await first.call('textsWork', [textsAsk])
    aMinuteLater(db)
    const meter = estimating(db, sqlOver(db))
    const object = await objectOver(meter.sql, db)
    const reads = () => meter.take().filter((s) => MAILBOX_READ.test(s.query)).length
    // The start settles the kept summary, which is where they are read once.
    expect(reads()).toBeLessThanOrEqual(1)

    // The owner's own scope and the object's own steps: the Worker's call as it is made.
    await object.call('readNavigation', [asker(OWNER)])
    expect(reads()).toBe(0)
    await object.call('readPeople', [asker(OWNER)])
    expect(reads()).toBe(0)
    const contact = (
      db.query(`SELECT contact_id FROM identity WHERE kind = 'email' LIMIT 1`).get() as { contact_id: string }
    ).contact_id
    await object.call('readMessagesWith', [asker(OWNER), { contactId: contact }, { include: ['bulk', 'closed'] }])
    expect(reads()).toBe(0)
    await object.call('telegramWork', [telegramAsk])
    expect(reads()).toBe(0)
    await object.call('textsWork', [textsAsk])
    expect(reads()).toBe(0)
  }, 120_000)
})

describe('the kept addresses follow the mailboxes', () => {
  /** What the page says "you" by, as the store answers it for the first conversation it holds. */
  function own(h: ReturnType<typeof harness>): string[] {
    const id = (h.db.query(`SELECT id FROM conversation LIMIT 1`).get() as { id: string }).id
    return (h.inbox.spaceMessages([id], null, 10)?.own ?? []).sort()
  }

  function held(): ReturnType<typeof harness> {
    const h = harness({}, { jmap: [] })
    h.google.mailbox.add({
      id: 'g1',
      threadId: 't1',
      from: 'Dana <dana@acme.example>',
      subject: 'Hello',
      at: Date.parse('2026-11-10T12:00:00.000Z'),
    })
    return h
  }

  test('a Gmail account connected after they were read is in them', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const before = own(h)
    expect(before).toContain(OWNER.email)
    h.inbox.connectMailbox(
      { address: 'Second@Example.test', refreshToken: 'r', scopes: ['mail'], historyId: '1', query: 'in:inbox' },
      OWNER.email,
    )
    expect(own(h)).toEqual([...before, 'second@example.test'].sort())
  })

  test('a Cloudflare mailbox made after they were read is in them', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const before = own(h)
    h.inbox.cloudflareMailbox({ address: 'desk@ridgewaycycles.example', name: 'Desk' })
    expect(own(h)).toEqual([...before, 'desk@ridgewaycycles.example'].sort())
  })

  test('a JMAP mailbox declared after they were read is in them', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const before = own(h)
    h.inbox.declareJmap([{ address: 'ops@harborline.example', name: 'ops' }])
    expect(own(h)).toEqual([...before, 'ops@harborline.example'].sort())
  })

  test('the Telegram account and the phone, made by the bridges’ first words after they were read, are in them', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const before = own(h)
    expect(h.inbox.pushTelegram(tg.push([], [])).ok).toBe(true)
    expect(own(h)).toEqual([...before, tg.account.id].sort())
    expect(h.inbox.pushTexts(tx.push([], [])).ok).toBe(true)
    expect(own(h)).toEqual([...before, tg.account.id, tx.account.id].sort())
  })

  test('a mailbox row taken away, or given another address, by the store’s own statement leaves them', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    h.inbox.cloudflareMailbox({ address: 'desk@ridgewaycycles.example', name: 'Desk' })
    expect(own(h)).toContain('desk@ridgewaycycles.example')
    const sql = (h.inbox as unknown as { sql: { exec: (q: string, ...b: unknown[]) => unknown } }).sql
    sql.exec(
      `UPDATE mailbox SET address = ?1 WHERE kind = 'cloudflare' AND address = ?2`,
      'moved@ridgewaycycles.example',
      'desk@ridgewaycycles.example',
    )
    expect(own(h)).toContain('moved@ridgewaycycles.example')
    expect(own(h)).not.toContain('desk@ridgewaycycles.example')
    sql.exec(`DELETE FROM mailbox WHERE kind = 'cloudflare' AND address = ?1`, 'moved@ridgewaycycles.example')
    expect(own(h)).not.toContain('moved@ridgewaycycles.example')
  })

  test('a mailbox’s stamps and cursors, written all day, do not drop them: one read serves until the addresses move', async () => {
    const h = held()
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    own(h)
    const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
    const real = ports.sql
    const ran: string[] = []
    ports.sql = {
      exec: (q: string, ...b: unknown[]) => {
        ran.push(q.replace(/\s+/g, ' ').trim())
        return real.exec(q, ...b)
      },
    }
    const sql = (h.inbox as unknown as { sql: { exec: (q: string, ...b: unknown[]) => unknown } }).sql
    sql.exec(`UPDATE mailbox SET last_push_at = ?1 WHERE kind = 'gmail'`, 'now')
    own(h)
    own(h)
    expect(ran.filter((q) => MAILBOX_READ.test(q))).toEqual([])
    sql.exec(`UPDATE mailbox SET address = address WHERE kind = 'gmail'`)
    own(h)
    own(h)
    expect(ran.filter((q) => MAILBOX_READ.test(q))).toHaveLength(1)
    ports.sql = real
  })
})

describe('which statements change the mailboxes’ addresses', () => {
  test.each([
    ['INSERT INTO mailbox (id, kind, address) VALUES (?1, ?2, ?3)', true],
    ['  insert or replace into "mailbox" (id) values (1)', true],
    ['INSERT OR IGNORE INTO mailbox (id) VALUES (1)', true],
    ['INSERT INTO mailbox(id, address) VALUES (1, 2)', true],
    ['INSERT INTO main.mailbox (id, kind, address) VALUES (?1, ?2, ?3)', true],
    ['INSERT INTO main . "mailbox" (id) VALUES (?1)', true],
    ['INSERT INTO `mailbox` (id) VALUES (?1)', true],
    ['WITH x AS (SELECT 1) INSERT INTO mailbox (id) SELECT 1 FROM x', true],
    ['with x as (select 1) update mailbox set address = ?2 where id in (select * from x)', true],
    ['/* kept */ INSERT INTO mailbox (id) VALUES (1)', true],
    ['-- kept\nINSERT INTO mailbox (id) VALUES (1)', true],
    ['/* a */ -- b\n  /* c */ DELETE FROM mailbox WHERE id = ?1', true],
    ['REPLACE INTO mailbox (id) VALUES (1)', true],
    ['DELETE FROM mailbox WHERE id = ?1', true],
    ['DELETE FROM main.mailbox', true],
    ['UPDATE mailbox SET address = ?2 WHERE id = ?1', true],
    ['UPDATE mailbox SET "address" = ?2 WHERE id = ?1', true],
    ['UPDATE mailbox SET address=?2 WHERE id = ?1', true],
    ['UPDATE mailbox SET\naddress = lower(?2) WHERE id = ?1', true],
    ['UPDATE main.mailbox SET address = ?2 WHERE id = ?1', true],
    ['UPDATE OR REPLACE mailbox SET address = ?2 WHERE id = ?1', true],
    ['UPDATE mailbox SET display_name = ?3,\n address = ?2 WHERE id = ?1', true],
    ['UPDATE mailbox SET display_name = ?3 WHERE address = ?2', true],
    ['UPDATE mailbox SET last_push_at = ?2, push_seq = push_seq + 1 WHERE id = ?1', false],
    ['UPDATE mailbox SET last_error = NULL, last_error_at = NULL WHERE id = ?1', false],
    ['/* stamp */ UPDATE mailbox SET last_error = NULL WHERE id = ?1', false],
    ['INSERT INTO mailbox_person (mailbox_id, person) VALUES (?1, ?2)', false],
    ['DELETE FROM mailbox_person WHERE mailbox_id = ?1', false],
    ['INSERT INTO mailbox_state (mailbox_id) VALUES (?1)', false],
    ['INSERT INTO lead (id, contact_id, mailbox, stage) VALUES (?1, ?2, ?3, ?4)', false],
    ['INSERT INTO message (id) SELECT id FROM mailbox', false],
    ['SELECT address FROM mailbox', false],
    ['/* read */ SELECT address FROM mailbox', false],
    ['WITH x AS (SELECT 1) SELECT id FROM message', false],
  ])('%s', (query, changes) => {
    expect(changesTheMailboxes(query)).toBe(changes)
  })

  test('every statement of the store that writes the mailbox table is one the store drops its memory for, or one that never touches an address', () => {
    // The statements are read from the store's own source: a new way to add a mailbox that the function did not see would be a mailbox the kept addresses never learn of.
    const dir = join(import.meta.dir, '../src')
    const files: string[] = []
    const walk = (d: string) => {
      for (const name of readdirSync(d, { withFileTypes: true })) {
        const path = join(d, name.name)
        if (name.isDirectory()) walk(path)
        else if (name.name.endsWith('.ts')) files.push(path)
      }
    }
    walk(dir)
    // Every string that begins as a write or a WITH, behind any comments, and names the table.
    const writes: string[] = []
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const m of source.matchAll(
        /`((?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:INSERT|REPLACE|DELETE|UPDATE|WITH)\b[^`]*)`/gi,
      )) {
        const q = m[1] as string
        if (/\bmailbox(?!\w)/i.test(q)) writes.push(q)
      }
    }
    expect(writes.length).toBeGreaterThan(30)
    const bare = (q: string) => q.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/, '')
    // What can change the answer, stated without the function: a row added or removed (the table is the statement's own target), or anything that names the table and an address and is not a read.
    const mustDrop = writes.filter(
      (q) =>
        /^(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|delete\s+from)\s+(?:main\.)?["`[]?mailbox(?!\w)/i.test(
          bare(q),
        ) || /\baddress\b/i.test(q.split(/\bwhere\b/i)[0] ?? ''),
    )
    expect(mustDrop.filter((q) => !changesTheMailboxes(q))).toEqual([])
    expect(mustDrop.filter((q) => /^(?:insert|replace|delete)/i.test(bare(q))).length).toBeGreaterThanOrEqual(5)
    // And the stamps and cursors are not dropped for: otherwise every push would read the table again.
    const stamps = writes.filter((q) => /^update\s+mailbox\s+set\s/i.test(bare(q)) && !changesTheMailboxes(q))
    expect(stamps.length).toBeGreaterThanOrEqual(20)
  })
})
