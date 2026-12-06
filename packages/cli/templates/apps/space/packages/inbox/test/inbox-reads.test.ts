import { describe, expect, test } from 'bun:test'
import { TELEGRAM_VIDEO_MAX_BYTES } from '../src/telegram/wire'
import { BRIDGE, harness, TEXTS_BRIDGE } from '../test-support/harness'
import * as telegram from '../test-support/telegram'
import * as texts from '../test-support/texts'

/**
 * What the two bridges' work requests read, which is most of what the inbox's object reads while nothing happens: each asks every few seconds, day and night. Three things are held here, through the bridges' own doors
 * over the real store on a real SQLite: no lookup of `setting` by a key prefix scans the table, a check-in inside its minute leaves the kept fold of every conversation standing, and the question "which chats are
 * to be read again for their files" is not asked again once it has been answered with nothing and no chat has been added.
 */

type H = ReturnType<typeof harness>
type Ran = { query: string; bindings: unknown[] }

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
/** The kept fold of every conversation is made from every conversation's kept summary, read once, in this order and no other statement does. */
const folds = (ran: Ran[]) => ran.filter((r) => squash(r.query) === 'SELECT * FROM conversation_summary').length

const tgWork = async (h: H, over: Record<string, unknown> = {}) =>
  (await h.bridge(BRIDGE, '/api/work', { account: telegram.account, ...over })).json
const tgPush = async (h: H, body: unknown) => (await h.bridge(BRIDGE, '/api/push', body)).json
const txWork = async (h: H, over: Record<string, unknown> = {}) =>
  (await h.texts(TEXTS_BRIDGE, '/api/work', { account: texts.account, ...over })).json
const txPush = async (h: H, body: unknown) => (await h.texts(TEXTS_BRIDGE, '/api/push', body)).json

/** Both bridges' mailboxes exist and hold a chat each. */
async function bothBridges() {
  const h = harness({}, { readsSummary: true })
  await tgPush(h, telegram.push([telegram.chat()], [telegram.message({ id: 5 })], { position: telegram.POSITION }))
  await txPush(h, texts.push([texts.person()], [texts.message({ id: 'm1' })]))
  return h
}

const EVERYTHING_TG = { newest: true, media: true, pictures: true, videoMax: TELEGRAM_VIDEO_MAX_BYTES }
const EVERYTHING_TX = { newest: true, media: true, pictures: true, sends: true, reads: true }

describe('no lookup of `setting` by a key prefix scans the table', () => {
  /** The plan SQLite makes of a statement as the store ran it: every line of it. */
  const plan = (h: H, r: Ran) =>
    (h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]).map(
      (p) => p.detail,
    )

  async function scansOf(h: H, run: () => Promise<unknown> | unknown): Promise<{ scans: string[]; ranges: number }> {
    // A table with many keys that belong to nothing the bridges ask for: a lookup that reads it all is the failure.
    for (let i = 0; i < 2_000; i++)
      h.db.run(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, 'x', '2026-12-01T00:00:00.000Z', 'test')`,
        [`chat-note:${i}`],
      )
    const ran = tap(h)
    await run()
    const onSetting = ran.filter((r) => /\bsetting\b/.test(r.query))
    const scans = onSetting.flatMap((r) =>
      plan(h, r)
        .filter((line) => /\bSCAN (setting|s)\b/.test(line))
        .map((line) => `${squash(r.query)} => ${line}`),
    )
    return { scans, ranges: onSetting.filter((r) => /key >= \?\d+ AND key < \?\d+/.test(r.query)).length }
  }

  test('a Telegram work request, asking for everything', async () => {
    const h = await bothBridges()
    const { scans, ranges } = await scansOf(h, () => tgWork(h, EVERYTHING_TG))
    expect(scans).toEqual([])
    // The families a work request could be owed are one statement (src/store/setting-probe.ts), and the back-read marks are asked beside it.
    expect(ranges).toBeGreaterThanOrEqual(2)
  })

  test('a texts work request, asking for everything', async () => {
    const h = await bothBridges()
    const { scans, ranges } = await scansOf(h, () => txWork(h, EVERYTHING_TX))
    expect(scans).toEqual([])
    expect(ranges).toBeGreaterThanOrEqual(1)
  })

  test('what the alarm and the drafts and the statuses ask of the table', async () => {
    const h = await bothBridges()
    const { scans, ranges } = await scansOf(h, () => {
      h.inbox.nextScheduledSendAt()
      h.inbox.dueScheduledSends()
      h.inbox.sendWatches()
      h.inbox.listDrafts()
      h.inbox.textsLeftOutList()
      h.inbox.telegramMailboxes()
      h.inbox.textsMailboxes()
      h.inbox.claimCompose('one-compose-key')
    })
    expect(scans).toEqual([])
    expect(ranges).toBeGreaterThanOrEqual(8)
  })
})

describe('a check-in inside its minute leaves the kept fold standing', () => {
  test('the Telegram bridge: ask again and again, and the fold is made once; a check-in that is due is a change and makes it again', async () => {
    const h = await bothBridges()
    await tgWork(h, EVERYTHING_TG)
    const ran = tap(h)
    h.inbox.listQueueFacts()
    expect(folds(ran)).toBe(1)
    for (let i = 0; i < 4; i++) {
      await tgWork(h, EVERYTHING_TG)
      h.inbox.listQueueFacts()
    }
    expect(folds(ran)).toBe(1)
    // The stamp is due again after a minute: that one is written, and the fold is made again.
    h.tick(61_000)
    await tgWork(h, EVERYTHING_TG)
    h.inbox.listQueueFacts()
    expect(folds(ran)).toBe(2)
  })

  test('the texts bridge, and the two together', async () => {
    const h = await bothBridges()
    await tgWork(h, EVERYTHING_TG)
    await txWork(h, EVERYTHING_TX)
    const ran = tap(h)
    h.inbox.listQueueFacts()
    expect(folds(ran)).toBe(1)
    for (let i = 0; i < 4; i++) {
      await txWork(h, EVERYTHING_TX)
      await tgWork(h, EVERYTHING_TG)
      h.inbox.listQueueFacts()
    }
    expect(folds(ran)).toBe(1)
    h.tick(61_000)
    await txWork(h, EVERYTHING_TX)
    h.inbox.listQueueFacts()
    expect(folds(ran)).toBe(2)
  })

  test('a write after the fold is in the next read, as before: a message a bridge pushes', async () => {
    const h = await bothBridges()
    await tgWork(h, EVERYTHING_TG)
    const ran = tap(h)
    const before = h.inbox.listQueueFacts()
    await tgPush(h, telegram.push([telegram.chat()], [telegram.message({ id: 6, text: 'and another' })]))
    const after = h.inbox.listQueueFacts()
    expect(folds(ran)).toBe(2)
    expect(after.length).toBe(before.length)
  })
})

describe('the chats to be read again for their files are asked only when a chat was added since the last empty answer', () => {
  /** The statements that ask which chats have no marker. */
  const asked = (ran: Ran[], column: 'telegram_chat_id' | 'text_chat_id') =>
    ran.filter(
      (r) =>
        squash(r.query).includes(`c.${column} IS NOT NULL`) && /NOT EXISTS \(SELECT 1 FROM setting s/.test(r.query),
    ).length

  test('Telegram: named until marked, then not asked again until a chat is added', async () => {
    const h = harness({}, { readsSummary: true })
    await tgPush(h, telegram.push([telegram.chat()], [telegram.message({ id: 1 })]))
    expect((await tgWork(h, { media: true })).mediaRead).toEqual(['2001'])
    await tgPush(h, { ...telegram.push([telegram.chat()], []), mediaRead: ['2001'] })
    const ran = tap(h)
    expect((await tgWork(h, { media: true })).mediaRead).toBeUndefined()
    expect(asked(ran, 'telegram_chat_id')).toBe(1)
    for (let i = 0; i < 3; i++) expect((await tgWork(h, { media: true })).mediaRead).toBeUndefined()
    expect(asked(ran, 'telegram_chat_id')).toBe(1)
    // A chat arrives: it is asked again, and named.
    await tgPush(
      h,
      telegram.push([telegram.chat({ id: '2002', name: 'Sam' })], [telegram.message({ id: 2, chatId: '2002' })]),
    )
    expect((await tgWork(h, { media: true })).mediaRead).toEqual(['2002'])
    expect(asked(ran, 'telegram_chat_id')).toBe(2)
    await tgPush(h, { ...telegram.push([telegram.chat({ id: '2002', name: 'Sam' })], []), mediaRead: ['2002'] })
    expect((await tgWork(h, { media: true })).mediaRead).toBeUndefined()
    const after = asked(ran, 'telegram_chat_id')
    for (let i = 0; i < 3; i++) await tgWork(h, { media: true })
    expect(asked(ran, 'telegram_chat_id')).toBe(after)
  })

  test('texts: the same, and a chat made after another was left out is named though it takes the rowid the left-out one had', async () => {
    const h = harness({}, { readsSummary: true })
    await txPush(h, texts.push([texts.person()], [texts.message({ id: 'm1' })]))
    expect((await txWork(h, { media: true })).mediaRead).toEqual(['c-2001'])
    await txPush(h, { ...texts.push([texts.person()], []), mediaRead: ['c-2001'] })
    const ran = tap(h)
    expect((await txWork(h, { media: true })).mediaRead).toBeUndefined()
    for (let i = 0; i < 3; i++) expect((await txWork(h, { media: true })).mediaRead).toBeUndefined()
    expect(asked(ran, 'text_chat_id')).toBe(1)

    // The only chat is left out, which removes its conversation; the next chat made is the newest row with the same rowid.
    const conversation = (
      h.db.query(`SELECT id FROM conversation WHERE text_chat_id = 'c-2001'`).get() as { id: string }
    ).id
    await h.store.call('leaveOutTextChat', conversation, 'owner@northfield.example')
    // No work request here: one would ask the question afresh and hide whether the delete forgot the kept answer.
    await txPush(
      h,
      texts.push(
        [texts.person({ id: 'c-3001', name: 'Eli', address: '+15555550124' })],
        [texts.message({ id: 'm2', chatId: 'c-3001' })],
      ),
    )
    expect((await txWork(h, { media: true })).mediaRead).toEqual(['c-3001'])
  })
})
