import { describe, expect, test } from 'bun:test'
import { BRIDGE_FILES_LOOKED_AT_MS } from '../src/store/telegram'
import { SEND_RETRY_FOR_MS } from '../src/telegram/wire'
import { TEXTS_READ_OFFER_MS, TEXTS_SEND_NOT_OFFERED_MS } from '../src/texts/wire'
import { AGENT, asker, BRIDGE, harness, OWNER, TEXTS_BRIDGE } from '../test-support/harness'
import * as tg from '../test-support/telegram'
import * as tx from '../test-support/texts'

/**
 * WHAT OWES A BRIDGE SOMETHING, AND THE TIMERS THAT NO LONGER WAIT FOR ITS ASK (slice (c) of the inbox-reads problem's option 01). A bridge held on a socket is told "ask now" when the space has written work for it, so the
 * store notes which bridge a write owed (`takeBridgesOwed`, read by the Durable Object after the call that wrote), and the three timers that ran on every ask (a send never offered, a file owed for a week, a texts read
 * mark owed for two minutes) are also run by the object's one alarm (`expireBridgeTimers`, due at `nextBridgeTimerAt`), so a bridge that asks once a minute, or not at all, leaves none of them late or undone.
 *
 * The seam is the store's own methods over the real store on a real SQLite, with the bridges' doors and the space's own send and read for what writes (the harness the other bridge suites use). What this cannot show is the
 * object: that it nudges after the call and sets the alarm (test/bridge-push-do.test.ts) and the socket itself (the bridges' own tests and the hand test).
 */

type H = ReturnType<typeof harness>
const MIN = 60_000
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}

// ── Telegram ──
const tgPost = async (h: H, path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
const tgFeed = (h: H, body: unknown) => tgPost(h, '/api/push', body)
const tgWork = (h: H) => tgPost(h, '/api/work', { account: tg.account })
const tgConversation = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE telegram_chat_id = '${chatId}'`)[0] as { id: string }).id
const tgPress = async (h: H, chatId = '2001') => {
  const id = tgConversation(h, chatId)
  const through = ((await h.request(AGENT, 'GET', `/api/conversations/${id}`)).json as { through?: number }).through
  return h.space().send(await asker(OWNER), {
    key: 'compose-1'.padEnd(24, '0'),
    conversationId: id,
    through: through ?? 0,
    text: 'On my way.',
  })
}

// ── Texts ──
const txPost = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const txFeed = (h: H, body: unknown) => txPost(h, '/api/push', body)
const txWork = (h: H, over: Record<string, unknown> = {}) => txPost(h, '/api/work', { account: tx.account, ...over })
const txConversation = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const EARLY = '2026-10-20T11:00:00Z'
const txOne = (h: H) =>
  txFeed(h, tx.push([tx.person()], [tx.message({ id: 'm1', text: 'Can we move it?', at: EARLY })]))
const txShown = async (h: H, chatId: string): Promise<number> =>
  ((await h.request(AGENT, 'GET', `/api/conversations/${txConversation(h, chatId)}`)).json as { through: number })
    .through
const txPress = async (h: H, chatId = 'c-2001') => {
  const id = txConversation(h, chatId)
  return h.space().send(await asker(OWNER), {
    key: 'compose-1'.padEnd(24, '0'),
    conversationId: id,
    through: await txShown(h, chatId),
    text: 'On my way.',
  })
}
const txOpen = async (h: H, chatId = 'c-2001') =>
  h
    .space()
    .markRead(await asker(OWNER), [{ conversationId: txConversation(h, chatId), through: await txShown(h, chatId) }])

describe('what writes owe the Telegram bridge', () => {
  test('a chat the space has never held is a chat to read for its files, so the bridge is owed; the same chat again, with nothing new for the bridge, is not', async () => {
    const h = harness()
    expect(h.inbox.takeBridgesOwed()).toEqual([])
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Can we move it?' })]))
    expect(h.inbox.takeBridgesOwed()).toEqual(['telegram'])
    expect(h.inbox.takeBridgesOwed()).toEqual([])
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 2, text: 'Hello?' })]))
    expect(h.inbox.takeBridgesOwed()).toEqual([])
  })

  test('a photo owes the bridge its bytes; pressing Send owes it the send; the bridge asking owes it nothing', async () => {
    const h = harness()
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Can we move it?' })]))
    h.inbox.takeBridgesOwed()
    await tgFeed(
      h,
      tg.push(
        [tg.chat()],
        [tg.message({ id: 2, text: '[Photo]', media: { kind: 'photo', size: 12, mime: 'image/jpeg' } } as never)],
      ),
    )
    expect(h.inbox.takeBridgesOwed()).toEqual(['telegram'])
    await tgWork(h)
    expect(h.inbox.takeBridgesOwed()).toEqual([])
    unwrap(await tgPress(h))
    expect(h.inbox.takeBridgesOwed()).toEqual(['telegram'])
    await tgWork(h)
    expect(h.inbox.takeBridgesOwed()).toEqual([])
  })
})

describe('what writes owe the texts bridge', () => {
  test('a new chat, a send pressed, a conversation opened (a read mark owed), a chat left out and a chat brought back each owe it; asking does not', async () => {
    const h = harness()
    await txOne(h)
    expect(h.inbox.takeBridgesOwed()).toEqual(['texts'])
    await txWork(h, { sends: true, reads: true, media: true })
    expect(h.inbox.takeBridgesOwed()).toEqual([])

    unwrap(await txPress(h))
    expect(h.inbox.takeBridgesOwed()).toEqual(['texts'])
    await txWork(h, { sends: true })

    unwrap(await txOpen(h))
    expect(h.inbox.takeBridgesOwed()).toEqual(['texts'])

    const left = h.inbox.leaveOutTextChat(txConversation(h, 'c-2001'), 'tessa@northfield.example')
    unwrap(left)
    expect(h.inbox.takeBridgesOwed()).toEqual(['texts'])
    unwrap(h.inbox.bringBackTextChat('c-2001', 'tessa@northfield.example'))
    expect(h.inbox.takeBridgesOwed()).toEqual(['texts'])
  })

  test('the two bridges are told apart: a write owed to one names only that one', async () => {
    const h = harness()
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Hi' })]))
    await txOne(h)
    expect(h.inbox.takeBridgesOwed().sort()).toEqual(['telegram', 'texts'])
  })
})

describe('the timers the object’s alarm runs, so no ask is needed for them', () => {
  test('nothing is owed, nothing is timed', async () => {
    const h = harness()
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Hi' })]))
    await txOne(h)
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('Telegram: a send the bridge was never offered is timed five minutes (and a moment) after its claim, and the alarm makes it a draft again with its note, with no ask at all', async () => {
    const h = harness()
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Can we move it?', at: EARLY })]))
    const claimed = h.now()
    unwrap(await tgPress(h))
    expect(h.inbox.nextBridgeTimerAt()).toBe(claimed + SEND_RETRY_FOR_MS + 1)

    h.tick(SEND_RETRY_FOR_MS - 1000)
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT status FROM message WHERE direction = 'out' ORDER BY rowid DESC LIMIT 1`)).toEqual([
      { status: 'sending' },
    ])

    h.tick(2000)
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT status FROM message WHERE direction = 'out' ORDER BY rowid DESC LIMIT 1`)).toEqual([
      { status: 'draft' },
    ])
    expect(rows(h, `SELECT key FROM setting WHERE key LIKE 'telegram-send:%'`)).toEqual([])
    expect(
      rows<{ value: string }>(h, `SELECT value FROM setting WHERE key LIKE 'telegram-send-failed:%'`),
    ).toHaveLength(1)
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('Telegram: a send that was offered is not timed (its outcome, or the owner, settles it), and the ask that offered it is what stops the timer', async () => {
    const h = harness()
    await tgFeed(h, tg.push([tg.chat()], [tg.message({ id: 1, text: 'Can we move it?', at: EARLY })]))
    unwrap(await tgPress(h))
    expect(h.inbox.nextBridgeTimerAt()).not.toBeNull()
    await tgWork(h)
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('texts: a send never offered goes back to a draft five minutes after its claim, with no ask', async () => {
    const h = harness()
    await txOne(h)
    const claimed = h.now()
    unwrap(await txPress(h))
    expect(h.inbox.nextBridgeTimerAt()).toBe(claimed + TEXTS_SEND_NOT_OFFERED_MS + 1)
    h.tick(TEXTS_SEND_NOT_OFFERED_MS + 2 * MIN)
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT status FROM message WHERE direction = 'out' ORDER BY rowid DESC LIMIT 1`)).toEqual([
      { status: 'draft' },
    ])
    expect(rows(h, `SELECT key FROM setting WHERE key LIKE 'texts-send:%'`)).toEqual([])
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('texts: a read mark is timed to the end of its offer window and is dropped there, audited, with no ask (a bridge that is down never drops it by asking)', async () => {
    const h = harness()
    await txOne(h)
    const owedAt = h.now()
    unwrap(await txOpen(h))
    expect(h.inbox.nextBridgeTimerAt()).toBe(owedAt + TEXTS_READ_OFFER_MS)

    h.tick(TEXTS_READ_OFFER_MS - 1000)
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT key FROM setting WHERE key LIKE 'texts-read-owed:%'`)).toHaveLength(1)

    h.tick(1000)
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT key FROM setting WHERE key LIKE 'texts-read-owed:%'`)).toEqual([])
    expect(rows(h, `SELECT action FROM audit WHERE action = 'texts.read-mark-expired'`)).toHaveLength(1)
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('texts: a mark that was refused and sits there is not counted twice, and a row that is no mark is dropped at once', async () => {
    const h = harness()
    await txOne(h)
    h.db.run(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES ('texts-read-owed:c-9', 'not a mark', '2026-10-20T12:00:00.000Z', 'x')`,
    )
    expect(h.inbox.nextBridgeTimerAt()).toBe(h.now())
    h.inbox.expireBridgeTimers()
    expect(rows(h, `SELECT key FROM setting WHERE key LIKE 'texts-read-owed:%'`)).toEqual([])
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('files owed are looked at every few hours, and one asked for a week ago is given up on by the alarm, for both bridges', async () => {
    const h = harness()
    await tgFeed(
      h,
      tg.push(
        [tg.chat()],
        [tg.message({ id: 7, text: '[Photo]', media: { kind: 'photo', size: 12, mime: 'image/jpeg' } } as never)],
      ),
    )
    await txFeed(
      h,
      tx.push(
        [tx.person()],
        [
          tx.message({
            id: 'p1',
            text: '[Photo]',
            at: EARLY,
            file: { kind: 'photo', size: 12, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(
      rows(h, `SELECT key FROM setting WHERE key LIKE '%-media-owed:%' OR key LIKE 'telegram-media-owed:%'`).length,
    ).toBeGreaterThanOrEqual(2)
    expect(h.inbox.nextBridgeTimerAt()).toBe(h.now() + BRIDGE_FILES_LOOKED_AT_MS)

    h.tick(7 * 86_400_000 + MIN)
    h.inbox.expireBridgeTimers()
    expect(
      rows(h, `SELECT key FROM setting WHERE key LIKE 'telegram-media-owed:%' OR key LIKE 'texts-media-owed:%'`),
    ).toEqual([])
    expect(h.inbox.nextBridgeTimerAt()).toBeNull()
  })

  test('the earliest of the timers is the one answered', async () => {
    const h = harness()
    await txOne(h)
    const at = h.now()
    unwrap(await txPress(h))
    h.tick(MIN)
    unwrap(await txOpen(h))
    // The read mark (two minutes from now) comes before the send's five minutes from a minute ago.
    expect(h.inbox.nextBridgeTimerAt()).toBe(
      Math.min(at + TEXTS_SEND_NOT_OFFERED_MS + 1, h.now() + TEXTS_READ_OFFER_MS),
    )
  })
})
