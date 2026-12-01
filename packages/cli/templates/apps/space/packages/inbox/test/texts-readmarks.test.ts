import { describe, expect, test } from 'bun:test'
import { TEXTS_READ_OFFER_MS } from '../src/texts/wire'
import { AGENT, AGENT_ID, asHttp, asker, harness, OWNER, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { account, group, groupMessage, message, person, push, shortCode } from '../test-support/texts'

/**
 * READ MARKS BOTH WAYS (decision 40), "like on your phone". Reading a chat on his phone marks it read in the space (the bridge's `events` read marks); opening a conversation in the space marks it read on his phone,
 * up to exactly the message he was shown, and the other side sees it read. That second direction is an outward signal, so these tests hold the line around it: the OWNER's own opening is the only thing that owes one.
 * Claude's reading, a push (a live text, a first fill, a catch-up, a Bring back), the phone's own news of a read, another actor's read and a close or a reopen owe nothing; a mark is offered only to a bridge that says `reads`,
 * is dropped after TEXTS_READ_OFFER_MS (a late mark could clear texts he has not seen), and is exact (the newest message this read stamped, never the newest the chat has).
 *
 * The seam is the same as the other texts suites': the bridge's door as a function over the real store on a real SQLite, the space's own mark-read for what Tessa does, and Claude's real router for what it can
 * and cannot do. What this cannot show is Google: that the phone clears a chat on a mark, what it does with a newer text, and whether the other side sees "Read". Those are the hand test.
 */

type H = ReturnType<typeof harness>

const post = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const events = (h: H, body: Record<string, unknown>) =>
  post(h, '/api/events', { account, edits: [], deletions: [], ...body })
const work = (h: H, over: Record<string, unknown> = { reads: true }) => post(h, '/api/work', { account, ...over })
const outcomes = (h: H, list: unknown[]) => post(h, '/api/outcomes', { account, outcomes: list })
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const detail = async (h: H, id: string) => (await h.request(AGENT, 'GET', `/api/conversations/${id}`)).json
const conversationOf = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const stamps = (h: H, chatId: string) =>
  rows<{ id: string; read_at: string | null; read_by: string | null }>(
    h,
    `SELECT substr(m.arrival_key, length(c.text_chat_id) + 2) AS id, m.read_at, m.read_by
       FROM message m JOIN conversation c ON c.id = m.conversation_id
      WHERE c.text_chat_id = '${chatId}' ORDER BY m.sender_date, m.rowid`,
  )
const unread = (h: H, chatId: string) =>
  stamps(h, chatId)
    .filter((s) => s.read_at === null)
    .map((s) => s.id)
const owedRows = (h: H) => rows<{ key: string }>(h, `SELECT key FROM setting WHERE key LIKE 'texts-read-owed:%'`)
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}

/** What the page shows: how far into the conversation it reached, the number the space sends back with a read. */
const shown = async (h: H, chatId: string): Promise<number> => (await detail(h, conversationOf(h, chatId))).through

/** Tessa opens the conversation in the space: the space's own mark-read, which is the one thing that reads. */
async function open(h: H, chatId: string, through?: number) {
  const a = await asker(OWNER)
  return h
    .space()
    .markRead(a, [{ conversationId: conversationOf(h, chatId), through: through ?? (await shown(h, chatId)) }])
}

const at = (n: number) => `2026-11-05T10:${String(n).padStart(2, '0')}:00.000Z`
const three = [message({ id: 'a1' }), message({ id: 'a2', at: at(1) }), message({ id: 'a3', at: at(2) })]
const CHAT = 'c-2001'

describe('opening a conversation in the space marks it read on the phone, up to what he was shown', () => {
  test('a one-to-one chat: a bridge that says it marks reads is offered the newest message he saw, and nothing before he opened it', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    expect((await work(h)).owed).toEqual([])

    expect(unwrap(await open(h, CHAT)).read).toEqual([conversationOf(h, CHAT)])

    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'a3' }])
    expect(unread(h, CHAT)).toEqual([])
  })

  test('a bridge that does not say `reads` is offered nothing, and the owed mark is not kept for it past the offer window', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))

    expect((await work(h, {})).owed).toEqual([])
    expect((await work(h, { reads: false })).owed).toEqual([])
    expect(owedRows(h)).toHaveLength(1)
    h.tick(TEXTS_READ_OFFER_MS + 1000)
    expect((await work(h, {})).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
    // and a bridge that comes up later with `reads` is offered nothing: the mark would be late
    expect((await work(h)).owed).toEqual([])
  })

  test('only what he was shown: a text that arrived after the page was drawn refuses the read, and nothing is owed', async () => {
    const h = harness()
    await feed(h, push([person()], three.slice(0, 2)))
    const stale = await shown(h, CHAT)
    await feed(h, push([person()], [message({ id: 'a3', at: at(2) })]))

    const refused = unwrap(await open(h, CHAT, stale))
    expect(refused.read).toEqual([])
    expect(refused.notRead).toHaveLength(1)
    expect(unread(h, CHAT)).toEqual(['a1', 'a2', 'a3'])
    expect((await work(h)).owed).toEqual([])

    // The page reads again and shows a3: now it is read, and a3 is owed.
    expect(unwrap(await open(h, CHAT)).read).toHaveLength(1)
    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'a3' }])
  })

  test('only the unread: texts the phone already had read are not marked again, so the mark is the newest text this read changed (ids are not ordered, the time is)', async () => {
    const h = harness()
    // The phone has the first two read (a first fill); two more came after, the later one with the smaller id.
    await feed(
      h,
      push([person()], [message({ id: 'z1', read: true }), message({ id: 'z2', at: at(1), read: true })], {
        mirror: true,
      }),
    )
    await feed(h, push([person()], [message({ id: 'm9', at: at(3) }), message({ id: 'b2', at: at(4) })]))
    expect(unread(h, CHAT)).toEqual(['m9', 'b2'])

    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'b2' }])
  })

  test('a conversation with nothing unread owes nothing, however often it is opened, and his own text is never a reason', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        three.map((m) => ({ ...m, read: true })),
        { mirror: true },
      ),
    )
    unwrap(await open(h, CHAT))
    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toEqual([])
    await feed(h, push([person()], [message({ id: 'o1', at: at(3), out: true, read: true })]))
    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })

  test('a later read of the same chat replaces the mark, one row per chat', async () => {
    const h = harness()
    await feed(h, push([person()], three.slice(0, 1)))
    unwrap(await open(h, CHAT))
    await feed(h, push([person()], [message({ id: 'a2', at: at(1) })]))
    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'a2' }])
    expect(owedRows(h)).toHaveLength(1)
  })

  test('a group and a business sender each owe their own mark, by their own chat id', async () => {
    const h = harness()
    await feed(h, push([person()], three.slice(0, 1)))
    await feed(h, push([group()], [groupMessage({ id: 'g1', at: at(5) })]))
    await feed(h, push([shortCode()], [message({ chatId: 'c-5501', id: 's1', at: at(6) })]))

    for (const chat of [CHAT, 'g-9001', 'c-5501']) unwrap(await open(h, chat))

    const owed = (await work(h)).owed as { kind: string; chatId: string; upTo: string }[]
    expect(owed.map((o) => `${o.chatId}:${o.upTo}`).sort()).toEqual(['c-2001:a1', 'c-5501:s1', 'g-9001:g1'])
    expect(owed.every((o) => o.kind === 'read')).toBe(true)
  })

  test('work offers a mark again until an outcome settles it, and not after the offer window', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toHaveLength(1)
    h.tick(TEXTS_READ_OFFER_MS - 5000)
    expect((await work(h)).owed).toHaveLength(1)
    h.tick(10_000)
    expect((await work(h)).owed).toEqual([])
    expect(
      rows<{ actor: string; action: string; after: string }>(
        h,
        `SELECT actor, action, after FROM audit WHERE action = 'texts.read-mark-expired'`,
      ),
    ).toEqual([{ actor: 'texts', action: 'texts.read-mark-expired', after: expect.any(String) }])
    expect(unread(h, CHAT)).toEqual([])
  })
})

describe('a chat he leaves out is never marked', () => {
  test('leaving a chat out takes the mark it was owed with it, and a mark owed for a left-out chat is never offered', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))
    expect((await work(h)).owed).toHaveLength(1)

    const left = unwrap(await h.store.call('leaveOutTextChat', conversationOf(h, CHAT), OWNER_EMAIL)) as {
      chatId: string
    }
    expect(left.chatId).toBe(CHAT)
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })
})

describe('what became of a mark the bridge was owed', () => {
  test('done settles it; a second report of the same is counted and changes nothing', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))

    expect(await outcomes(h, [{ kind: 'read', chatId: CHAT, upTo: 'a3', ok: true }])).toEqual({
      settled: 1,
      unknown: 0,
    })
    expect((await work(h)).owed).toEqual([])
    expect(await outcomes(h, [{ kind: 'read', chatId: CHAT, upTo: 'a3', ok: true }])).toEqual({
      settled: 0,
      unknown: 1,
    })
  })

  test('a mark replaced while the old one was in flight is kept: the old outcome settles nothing', async () => {
    const h = harness()
    await feed(h, push([person()], three.slice(0, 2)))
    unwrap(await open(h, CHAT))
    await feed(h, push([person()], [message({ id: 'a3', at: at(2) })]))
    unwrap(await open(h, CHAT))

    expect(await outcomes(h, [{ kind: 'read', chatId: CHAT, upTo: 'a2', ok: true }])).toEqual({
      settled: 0,
      unknown: 1,
    })
    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'a3' }])
  })

  test('a mark the phone would not take is settled and put on record with the reason, and the space keeps the chat read', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))
    expect(await outcomes(h, [{ kind: 'read', chatId: CHAT, upTo: 'a3', ok: false, reason: 'NEWER_MESSAGE' }])).toEqual(
      { settled: 1, unknown: 0 },
    )
    expect((await work(h)).owed).toEqual([])
    expect(unread(h, CHAT)).toEqual([])
    expect(
      rows<{ actor: string; after: string }>(
        h,
        `SELECT actor, after FROM audit WHERE action = 'texts.read-mark-failed'`,
      ),
    ).toEqual([{ actor: 'texts', after: JSON.stringify({ reason: 'NEWER_MESSAGE' }) }])
  })

  test('an outcome is checked like every call: the shape, the bound, a reason that is plain words', async () => {
    const h = harness()
    const bad = [
      { kind: 'read', chatId: 'bad id', upTo: 'a3', ok: true },
      { kind: 'read', chatId: CHAT, upTo: 'a:3', ok: true },
      { kind: 'read', chatId: CHAT, upTo: 'a3' },
      { kind: 'read', chatId: CHAT, upTo: 'a3', ok: false },
      { kind: 'read', chatId: CHAT, upTo: 'a3', ok: false, reason: 'a message text <script>' },
    ]
    for (const o of bad) {
      const res = await h.texts(TEXTS_BRIDGE, '/api/outcomes', { account, outcomes: [o] })
      expect(res.status, JSON.stringify(o)).toBe(422)
    }
    const many = Array.from({ length: 101 }, () => ({ kind: 'read', chatId: CHAT, upTo: 'a3', ok: true }))
    expect((await h.texts(TEXTS_BRIDGE, '/api/outcomes', { account, outcomes: many })).status).toBe(422)
  })

  test('the work request’s flag is a true or false and nothing else', async () => {
    const h = harness()
    expect((await h.texts(TEXTS_BRIDGE, '/api/work', { account, reads: 'yes' })).status).toBe(422)
    expect((await h.texts(TEXTS_BRIDGE, '/api/work', { account, reads: true })).status).toBe(200)
  })
})

describe('reading a chat on his phone marks it read in the space', () => {
  test('every text of the other side at or before the mark is read, as the phone has it; the ones after stay unread; nothing is owed back', async () => {
    const h = harness()
    await feed(h, push([person()], [...three, message({ id: 'a4', at: at(3) })]))

    const res = await events(h, { reads: [{ chatId: CHAT, upTo: at(2), at: at(5) }] })
    expect(res).toEqual({ edited: 0, ignored: 0, read: 3, unknown: 0 })

    expect(stamps(h, CHAT)).toEqual([
      { id: 'a1', read_at: expect.any(String), read_by: 'texts' },
      { id: 'a2', read_at: expect.any(String), read_by: 'texts' },
      { id: 'a3', read_at: expect.any(String), read_by: 'texts' },
      { id: 'a4', read_at: null, read_by: null },
    ])
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })

  test('it never marks anything unread, never touches a text Tessa already read, and a mark below what is read changes nothing', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    unwrap(await open(h, CHAT))
    const before = stamps(h, CHAT)
    expect(await events(h, { reads: [{ chatId: CHAT, upTo: at(1), at: at(5) }] })).toEqual({
      edited: 0,
      ignored: 0,
      read: 0,
      unknown: 0,
    })
    expect(stamps(h, CHAT)).toEqual(before)
    expect(before.every((s) => s.read_by === OWNER_EMAIL)).toBe(true)
  })

  test('a mark for a chat the space does not hold is counted and stored nowhere', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    expect(await events(h, { reads: [{ chatId: 'c-9999', upTo: at(2), at: at(5) }] })).toMatchObject({
      read: 0,
      unknown: 1,
    })
    expect(unread(h, CHAT)).toEqual(['a1', 'a2', 'a3'])
  })
})

describe('only Tessa opening a conversation in the space counts', () => {
  test('Claude reading the queue, a conversation and a search marks nothing and owes the phone nothing, and its door has no read', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    const id = conversationOf(h, CHAT)
    const before = JSON.stringify(stamps(h, CHAT))

    await h.request(AGENT, 'GET', '/api/queue')
    await detail(h, id)
    await h.request(AGENT, 'GET', '/api/search?q=message')
    expect(
      (await h.request(AGENT, 'POST', `/api/conversations/${id}/read`, { through: await shown(h, CHAT) })).status,
    ).toBe(404)

    expect(JSON.stringify(stamps(h, CHAT))).toBe(before)
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })

  test('closing and reopening, which Claude may do, owe the phone nothing either', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    const id = conversationOf(h, CHAT)
    expect(
      (await h.request(AGENT, 'POST', `/api/conversations/${id}/close`, { through: await shown(h, CHAT) })).status,
    ).toBe(200)
    expect((await h.request(AGENT, 'POST', `/api/conversations/${id}/reopen`, {})).status).toBe(200)
    expect((await work(h)).owed).toEqual([])
  })

  test('a read made by anyone but the owner owes nothing, even if it reached the store (the owner’s actor is the only one that does)', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    const id = conversationOf(h, CHAT)
    const through = await shown(h, CHAT)
    expect(asHttp(await h.store.call('changeConversation', id, 'read', `agent:${AGENT_ID}`, through)).status).toBe(200)
    expect(unread(h, CHAT)).toEqual([])
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })

  test('the owner’s read through the store owes the mark exactly as the space’s does', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    const id = conversationOf(h, CHAT)
    expect(asHttp(await h.store.call('changeConversation', id, 'read', OWNER_EMAIL, await shown(h, CHAT))).status).toBe(
      200,
    )
    expect((await work(h)).owed).toEqual([{ kind: 'read', chatId: CHAT, upTo: 'a3' }])
  })

  test('a push (live, a first fill, a catch-up, a Bring back), an edit and the phone’s own news of a read owe the phone nothing', async () => {
    const h = harness()
    await feed(h, push([person()], three))
    await events(h, { reads: [{ chatId: CHAT, upTo: at(2), at: at(5) }] })
    // a mirror that finds the chat read, and a catch-up that carries a newer text
    await feed(h, push([person()], [message({ id: 'a4', at: at(3), read: true })], { mirror: true }))
    await feed(h, push([person()], [message({ id: 'a5', at: at(4) })]))
    await events(h, { edits: [{ chatId: CHAT, id: 'a5', text: 'fixed', at: at(6) }] })
    await events(h, { reads: [{ chatId: CHAT, upTo: at(4), at: at(7) }] })

    expect(unread(h, CHAT)).toEqual([])
    expect((await work(h)).owed).toEqual([])
    expect(owedRows(h)).toEqual([])
  })
})
