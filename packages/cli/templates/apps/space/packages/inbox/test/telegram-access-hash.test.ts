import { describe, expect, test } from 'bun:test'
import { INBOX_MIGRATIONS, INBOX_VERSION, migrate } from '../src/store/schema'
import { isAccessHash, parsePush } from '../src/telegram/wire'
import { AGENT, asker, BRIDGE, harness, OWNER } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { memoryDatabase } from '../test-support/sql-over-sqlite'
import { account, chat, group, groupMessage, member, message, push } from '../test-support/telegram'

/**
 * THE SPACE KEEPS THE ACCESS HASH. The bridge keeps no state of its own, so after it restarts it knows nobody: a first message to a person the owner shares only a group with was refused ("has not seen this person since it last
 * started"). Now each group sender is pushed with their access hash, which the inbox keeps on the person's Telegram address (`telegram_person.access_hash`, migration 23) and hands back in the offer of the first message to them.
 * An access hash is an identifier and no part of a message, but it is the owner's private: it is never shown, never audited, and never copied into the claim of a send. The numbers below are made up; a real one is in no fixture.
 */

type H = ReturnType<typeof harness>

const HASH = '5540012345678'
const NEWER = '-3310012345678'
const ANA = member('3001', 'Ana Ruiz', { accessHash: HASH })
const BEN = member('3002', 'Ben Cole')
const WORDS = 'Hi Ana, it is Tessa. Are you coming Friday?'
const KEY = 'compose-1'.padEnd(24, '0')

const post = async (h: H, path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H) => post(h, '/api/work', { account })
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
type Owed = { kind: string; messageId: string; chatId: string; open?: true; accessHash?: string }
const sendsOwed = (owed: { kind: string }[]) => owed.filter((o) => o.kind === 'send') as Owed[]
const heldHash = (h: H, userId: string) =>
  rows<{ access_hash: string | null }>(
    h,
    `SELECT tp.access_hash FROM identity i JOIN telegram_person tp ON tp.identity_id = i.id WHERE i.kind = 'telegram' AND i.address = '${userId}'`,
  )[0]?.access_hash

const inGroup = (h: H, sender: ReturnType<typeof member> = ANA, id = 1, at = '2026-10-20T11:00:00Z') =>
  feed(h, push([group()], [groupMessage({ id, at, sender })]))

async function claimedFirstMessage(h: H, name = 'Ana Ruiz') {
  const contactId = (rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = '${name}'`)[0] as { id: string }).id
  const draft = unwrap((await h.store.call('createDraft', { contactId, body: WORDS }, OWNER_EMAIL)) as never) as {
    id: string
    rev: number
  }
  unwrap(await h.space().send(await asker(OWNER), { key: KEY, draftId: draft.id, rev: draft.rev, through: null }))
  return draft
}

describe('a group sender’s access hash is kept on their Telegram address', () => {
  test('the first push that carries it stores it; a later push of a newer one replaces it; a push with none leaves it alone', async () => {
    const h = harness()
    await inGroup(h)
    expect(heldHash(h, '3001')).toBe(HASH)

    await inGroup(h, member('3001', 'Ana Ruiz', { accessHash: NEWER }), 2, '2026-10-20T11:05:00Z')
    expect(heldHash(h, '3001')).toBe(NEWER)

    // A message with no hash (the bridge had none for them that time, or a short-form update named them by id) never erases the one held.
    await inGroup(h, member('3001', 'Ana Ruiz'), 3, '2026-10-20T11:10:00Z')
    await inGroup(h, { id: '3001', name: '', bot: false }, 4, '2026-10-20T11:15:00Z')
    expect(heldHash(h, '3001')).toBe(NEWER)
  })

  test('a person pushed with none holds none, and the hash of one person is never put on another', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 1, sender: ANA }), groupMessage({ id: 2, sender: BEN })]))
    expect(heldHash(h, '3001')).toBe(HASH)
    expect(heldHash(h, '3002')).toBeNull()
  })

  test('a sender who writes again and again in one push is written once, to the first message that carries a hash', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group()],
        [
          groupMessage({ id: 1, sender: member('3001', 'Ana Ruiz') }),
          groupMessage({ id: 2, sender: ANA }),
          groupMessage({ id: 3, sender: ANA }),
        ],
      ),
    )
    expect(heldHash(h, '3001')).toBe(HASH)
  })

  test('the door takes a hash only as a signed 64-bit number on a group’s sender: anything else refuses the push', () => {
    const asPush = (sender: Record<string, unknown>) =>
      parsePush(JSON.parse(JSON.stringify(push([group()], [groupMessage({ id: 1, sender: sender as never })]))))
    expect(asPush({ id: '3001', name: 'Ana', bot: false, accessHash: HASH }).ok).toBe(true)
    expect(asPush({ id: '3001', name: 'Ana', bot: false, accessHash: NEWER }).ok).toBe(true)
    for (const bad of ['0', '-0', '', 'abc', '12 3', '1'.repeat(25), 5, null, `${HASH}\n`]) {
      expect(asPush({ id: '3001', name: 'Ana', bot: false, accessHash: bad }).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(isAccessHash(HASH)).toBe(true)
    expect(isAccessHash('0')).toBe(false)
  })

  test('a one-to-one chat’s person is not read for a hash: only a group’s sender is written to first', () => {
    const body = JSON.parse(
      JSON.stringify({
        ...push([], []),
        chats: [
          {
            id: '2001',
            kind: 'user',
            person: { id: '2001', name: 'Dana', bot: false, accessHash: HASH },
            muted: false,
          },
        ],
      }),
    )
    const parsed = parsePush(body)
    expect(parsed.ok).toBe(true)
    expect(JSON.stringify(parsed)).not.toContain(HASH)
  })
})

describe('the first message to that person is offered the hash they were pushed with', () => {
  test('the bridge restarted and the person has not written since: the offer still carries the kept hash, and the claim of the send does not hold a copy of it', async () => {
    const h = harness()
    await inGroup(h)
    const draft = await claimedFirstMessage(h)
    const offered = sendsOwed((await work(h)).owed)
    expect(offered).toEqual([
      expect.objectContaining({ messageId: draft.id, chatId: '3001', open: true, accessHash: HASH }),
    ])
    // Offered again (the bridge asks every few seconds) it is the same, and no row of the claim keeps the number.
    expect(sendsOwed((await work(h)).owed)).toEqual(offered)
    const claim = rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'telegram-send:${draft.id}'`)[0]
    expect(claim?.value).not.toContain(HASH)
  })

  test('the offer carries the NEWEST hash held at the moment it is made', async () => {
    const h = harness()
    await inGroup(h)
    const draft = await claimedFirstMessage(h)
    await inGroup(h, member('3001', 'Ana Ruiz', { accessHash: NEWER }), 2, '2026-10-20T11:05:00Z')
    expect(sendsOwed((await work(h)).owed)).toEqual([
      expect.objectContaining({ messageId: draft.id, open: true, accessHash: NEWER }),
    ])
  })

  test('a person the space holds no hash for is offered with none, and the bridge then answers for itself (USER_NOT_KNOWN)', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 1, sender: BEN })]))
    const draft = await claimedFirstMessage(h, 'Ben Cole')
    const offered = sendsOwed((await work(h)).owed)
    expect(offered).toEqual([expect.objectContaining({ messageId: draft.id, open: true })])
    expect(offered[0]).not.toHaveProperty('accessHash')
  })

  test('a send into a chat that already exists never carries a hash, whatever is held for the person', async () => {
    const h = harness()
    await inGroup(h)
    await feed(
      h,
      push(
        [chat({ id: '3001', name: 'Ana Ruiz' })],
        [message({ chatId: '3001', id: 7, at: '2026-10-20T11:30:00Z', text: 'Hello' })],
      ),
    )
    // Ana now has a chat of her own: a draft on it is an ordinary reply, offered as one.
    const conversationId = (
      rows<{ id: string }>(h, `SELECT id FROM conversation WHERE telegram_chat_id = '3001'`)[0] as { id: string }
    ).id
    const through = (
      (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json as { through: number }
    ).through
    unwrap(await h.space().send(await asker(OWNER), { key: KEY, conversationId, through, text: WORDS }))
    const offered = sendsOwed((await work(h)).owed)
    expect(offered).toHaveLength(1)
    expect(offered[0]).not.toHaveProperty('open')
    expect(offered[0]).not.toHaveProperty('accessHash')
  })

  test('a person whose first message Telegram refused with USER_NOT_KNOWN is told so in words that do not blame a restart', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 1, sender: BEN })]))
    const draft = await claimedFirstMessage(h, 'Ben Cole')
    await work(h)
    const randomId = JSON.parse(
      (
        rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'telegram-send:${draft.id}'`)[0] as {
          value: string
        }
      ).value,
    ).randomId
    await post(h, '/api/outcomes', {
      account,
      outcomes: [{ kind: 'send', messageId: draft.id, randomId, ok: false, reason: 'USER_NOT_KNOWN' }],
    })
    const note =
      rows<{ value: string }>(h, `SELECT value FROM setting WHERE key LIKE 'telegram-send-failed:%'`)[0]?.value ?? ''
    expect(note).toContain('cannot address this person yet')
    expect(note).not.toContain('since it last started')
  })
})

describe('the hash is the owner’s private', () => {
  test('it is in no audit row, no setting row, no log of the inbox, no conversation or draft the space shows, and no contact or message row', async () => {
    const h = harness()
    await inGroup(h)
    const draft = await claimedFirstMessage(h)
    await work(h)
    const shown = [
      JSON.stringify(unwrap(await h.space().drafts(await asker(OWNER)))),
      JSON.stringify(rows(h, 'SELECT * FROM audit')),
      JSON.stringify(rows(h, 'SELECT * FROM setting')),
      JSON.stringify(rows(h, 'SELECT * FROM contact')),
      JSON.stringify(rows(h, 'SELECT * FROM identity')),
      JSON.stringify(rows(h, 'SELECT * FROM message')),
      JSON.stringify(rows(h, 'SELECT * FROM conversation')),
      JSON.stringify(await h.request(OWNER, 'GET', '/api/contacts').catch(() => null)),
    ].join('\n')
    expect(draft.id).toBeTruthy()
    expect(shown).not.toContain(HASH)
    // It is held in exactly one place.
    expect(
      rows<{ n: number }>(h, `SELECT count(*) AS n FROM telegram_person WHERE access_hash = '${HASH}'`)[0]?.n,
    ).toBe(1)
  })
})

describe('migration 23: the access hash of a person seen in a group', () => {
  const deployed = () => {
    const { sql, db } = memoryDatabase()
    sql.exec(`CREATE TABLE "inbox_meta" ("id" TEXT PRIMARY KEY CHECK ("id" = 'version'), "applied" INTEGER NOT NULL)`)
    for (const step of INBOX_MIGRATIONS.slice(0, 23)) sql.exec(step)
    sql.exec(`INSERT INTO inbox_meta (id, applied) VALUES ('version', 23)`)
    db.run(
      `INSERT INTO contact (id, name, created_at, created_by) VALUES ('c1', 'Ana Ruiz', 't', 'x'), ('c2', 'Weather', 't', 'x')`,
    )
    db.run(`INSERT INTO identity VALUES ('i1', 'c1', 'telegram', '3001', 't'), ('i2', 'c2', 'telegram', '3009', 't')`)
    db.run(`INSERT INTO telegram_person (identity_id, bot, username) VALUES ('i1', 0, 'ana_r'), ('i2', 1, NULL)`)
    return { sql, db }
  }

  test('it adds one nullable column to telegram_person and changes nothing else: every person is as they were, with no hash', () => {
    const { sql, db } = deployed()
    const before = db.query(`SELECT * FROM telegram_person ORDER BY rowid`).all() as Record<string, unknown>[]
    const identities = db.query(`SELECT * FROM identity ORDER BY rowid`).all()
    expect(migrate(sql)).toBe(INBOX_VERSION)
    expect(INBOX_VERSION).toBeGreaterThanOrEqual(24)
    expect(db.query(`SELECT * FROM telegram_person ORDER BY rowid`).all()).toEqual(
      before.map((p) => ({ ...p, access_hash: null })),
    )
    expect(db.query(`SELECT * FROM identity ORDER BY rowid`).all()).toEqual(identities)
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(
      db
        .query(
          `SELECT name, type, "notnull" AS required, dflt_value FROM pragma_table_info('telegram_person') WHERE name = 'access_hash'`,
        )
        .all(),
    ).toEqual([{ name: 'access_hash', type: 'TEXT', required: 0, dflt_value: null }])
  })

  test('it is applied once, and a build from before it refuses the store it made', () => {
    const { sql } = deployed()
    expect(migrate(sql)).toBe(INBOX_VERSION)
    expect(migrate(sql)).toBe(INBOX_VERSION)
    sql.exec(`UPDATE inbox_meta SET applied = ${INBOX_MIGRATIONS.length + 1}`)
    expect(() => migrate(sql)).toThrow(/older deploy/)
  })
})
