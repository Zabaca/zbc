import type { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'
import { asker, OWNER } from '../test-support/harness'
import {
  aMinuteLater,
  CHANNELS,
  LEFT_OUT,
  objectOver,
  takeTold,
  telegramAsk,
  textsAsk,
  type World,
  world,
} from '../test-support/quiet-world'
import { estimating, type Statement } from '../test-support/rows-estimate'
import { sqlOver } from '../test-support/sql-over-sqlite'
import * as tg from '../test-support/telegram'
import * as tx from '../test-support/texts'

/**
 * WHAT THE OBJECT READS IN A QUIET MINUTE. A bridge held on a socket asks the space for work once a minute, both in the same second, and the object, which the runtime evicts between the asks, starts cold for them: the
 * store's rows read in that minute are the floor of what the inbox costs while nothing happens. This holds what the cold start and one ask from each bridge read to tens of rows, the same at ten times the store.
 *
 * The seam is the real object (`InboxDO`) over a real SQLite behind the real migrations, made again over the same storage as the runtime makes it again, with its SQL metered: the test SQL has no `rowsRead`, so the rows stand
 * for what each statement's plan can read from the store it runs over (test-support/rows-estimate.ts: a scan reads its table, a lookup by a key one row, a lookup by an index the widest group under it). What this cannot show is
 * Cloudflare's own count (the hand test: the object's rows read in a quiet quarter hour, from the meter) and the eviction itself (the runtime's).
 */

const MANY = 100

interface Minute {
  start: Statement[]
  telegram: Statement[]
  texts: Statement[]
  telegramAgain: Statement[]
  textsAgain: Statement[]
  answers: { telegram: unknown; texts: unknown }
}
const rows = (s: readonly Statement[]): number => s.reduce((n, x) => n + x.rows, 0)

/** The first start and asks of a store (which keep what they work out), then a cold object, one ask from each bridge, and a second ask from each on the object that is warm now. */
async function aQuietMinute(w: World): Promise<Minute> {
  const db = w.h.db as unknown as Database
  const first = await objectOver(sqlOver(db), db)
  await first.call('telegramWork', [telegramAsk])
  await first.call('textsWork', [textsAsk])
  aMinuteLater(db)
  const meter = estimating(db, sqlOver(db))
  const object = await objectOver(meter.sql, db)
  const start = meter.take()
  const telegramAnswer = await object.call('telegramWork', [telegramAsk])
  const telegram = meter.take()
  const textsAnswer = await object.call('textsWork', [textsAsk])
  const texts = meter.take()
  aMinuteLater(db)
  await object.call('telegramWork', [telegramAsk])
  const telegramAgain = meter.take()
  await object.call('textsWork', [textsAsk])
  const textsAgain = meter.take()
  return {
    start,
    telegram,
    texts,
    telegramAgain,
    textsAgain,
    answers: { telegram: telegramAnswer, texts: textsAnswer },
  }
}

type Answer<T> = { ok: boolean; value: T }
type TelegramAnswer = Answer<{ chatPositions: Record<string, number>; mediaRead?: string[] }>
type TextsAnswer = Answer<{ leftOut: string[]; mediaRead?: string[] }>

let small: Minute
let large: Minute
beforeAll(async () => {
  small = await aQuietMinute(await world(1))
  large = await aQuietMinute(await world(10))
}, 300_000)

describe('a cold object and one ask from each bridge', () => {
  test('read tens of rows, and the same at ten times the store', () => {
    const total = (m: Minute) => rows(m.start) + rows(m.telegram) + rows(m.texts)
    expect(total(small)).toBeLessThanOrEqual(100)
    expect(total(large)).toBe(total(small))
  })

  test('each part is flat by itself: the start, the Telegram ask, the texts ask', () => {
    expect(rows(large.start)).toBe(rows(small.start))
    expect(rows(large.telegram)).toBe(rows(small.telegram))
    expect(rows(large.texts)).toBe(rows(small.texts))
    expect(rows(small.start)).toBeLessThanOrEqual(60)
    expect(rows(small.telegram)).toBeLessThanOrEqual(40)
    expect(rows(small.texts)).toBeLessThanOrEqual(40)
  })

  test('no statement of them has a step that reads a hundred rows', () => {
    for (const m of [small, large]) {
      const heavy = [...m.start, ...m.telegram, ...m.texts].flatMap((s) =>
        s.steps.filter((x) => x.rows >= MANY).map((x) => `${x.rows} rows: ${x.step} in ${s.query.slice(0, 120)}`),
      )
      expect(heavy).toEqual([])
    }
  })

  test('a second ask on the warm object reads no more than the first, and tens of rows', () => {
    for (const m of [small, large]) {
      expect(rows(m.telegramAgain)).toBeLessThanOrEqual(rows(m.telegram))
      expect(rows(m.textsAgain)).toBeLessThanOrEqual(rows(m.texts))
      expect(rows(m.telegramAgain)).toBeLessThanOrEqual(40)
      expect(rows(m.textsAgain)).toBeLessThanOrEqual(40)
    }
    expect(rows(large.telegramAgain)).toBe(rows(small.telegramAgain))
    expect(rows(large.textsAgain)).toBe(rows(small.textsAgain))
  })

  test('the answers are what they were: the channels’ positions and the chats left out, whatever the store holds', () => {
    for (const m of [small, large]) {
      const telegram = m.answers.telegram as TelegramAnswer
      expect(telegram.ok).toBe(true)
      expect(Object.keys(telegram.value.chatPositions)).toHaveLength(CHANNELS)
      expect(telegram.value.chatPositions['-1003000']).toBe(5000)
      expect(telegram.value.mediaRead).toBeUndefined()
      const texts = m.answers.texts as TextsAnswer
      expect(texts.ok).toBe(true)
      expect(texts.value.leftOut).toHaveLength(LEFT_OUT)
      expect(texts.value.mediaRead).toBeUndefined()
    }
  })

  test('the channels’ positions are read from an index that holds only them', () => {
    for (const m of [small, large]) {
      const positions = m.telegram.find((s) => s.query.includes('telegram_pts AS pts'))
      expect(positions).toBeDefined()
      expect(positions?.plan.join(' ')).toContain('conversation_telegram_pts_idx')
      expect(positions?.rows).toBeLessThanOrEqual(CHANNELS)
    }
  })
})

describe('the answer to "which chats are to be read again for their files" is kept in the store', () => {
  const kept = (db: Database, like: string): number =>
    (db.query(`SELECT count(*) AS n FROM setting WHERE key LIKE '${like}'`).get() as { n: number }).n
  const named = async (object: Awaited<ReturnType<typeof objectOver>>, method: string, ask: object) =>
    ((await object.call(method, [ask])) as Answer<{ mediaRead?: string[] }>).value.mediaRead

  test('the first ask after a deploy works it out and keeps it, and the next cold ask reads none of the chats', async () => {
    const w = await world(1)
    const db = w.h.db as unknown as Database
    const first = await objectOver(sqlOver(db), db)
    await first.call('telegramWork', [telegramAsk])
    await first.call('textsWork', [textsAsk])
    // As a store is on the first ask of the build that keeps it: nothing kept yet.
    db.run(`DELETE FROM setting WHERE key LIKE 'bridge-files-none:%'`)
    const meter = estimating(db, sqlOver(db))
    aMinuteLater(db)
    const cold = await objectOver(meter.sql, db)
    meter.take()
    await cold.call('telegramWork', [telegramAsk])
    await cold.call('textsWork', [textsAsk])
    expect(rows(meter.take())).toBeGreaterThan(300)
    expect(kept(db, 'bridge-files-none:%')).toBe(2)

    aMinuteLater(db)
    const evicted = await objectOver(meter.sql, db)
    meter.take()
    await evicted.call('telegramWork', [telegramAsk])
    await evicted.call('textsWork', [textsAsk])
    expect(rows(meter.take())).toBeLessThanOrEqual(80)
  }, 120_000)

  test('a chat made after the object was evicted is named on the next ask, and is asked for once', async () => {
    const w = await world(1)
    const db = w.h.db as unknown as Database
    const first = await objectOver(sqlOver(db), db)
    await first.call('telegramWork', [telegramAsk])
    expect(await named(await objectOver(sqlOver(db), db), 'telegramWork', telegramAsk)).toBeUndefined()
    const chat = tg.chat({ id: '9001', name: 'New' })
    const pushed = (await (
      await objectOver(sqlOver(db), db)
    ).call('pushTelegram', [tg.push([chat], [tg.message({ id: 1, chatId: '9001' })])])) as { ok: boolean }
    expect(pushed.ok).toBe(true)
    expect(await named(await objectOver(sqlOver(db), db), 'telegramWork', telegramAsk)).toEqual(['9001'])
    // The bridge's push marks it, the answer is empty again, and it is kept.
    await (await objectOver(sqlOver(db), db)).call('pushTelegram', [{ ...tg.push([chat], []), mediaRead: ['9001'] }])
    expect(await named(await objectOver(sqlOver(db), db), 'telegramWork', telegramAsk)).toBeUndefined()
    expect(kept(db, 'bridge-files-none:telegram:%')).toBe(1)
  }, 120_000)

  test('a text chat made after another was left out takes its rowid, and is named though the object was evicted between', async () => {
    const w = await world(1)
    const db = w.h.db as unknown as Database
    const first = await objectOver(sqlOver(db), db)
    await first.call('textsWork', [textsAsk])
    expect(kept(db, 'bridge-files-none:texts:%')).toBe(1)
    const newest = db
      .query(`SELECT id FROM conversation WHERE text_chat_id IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
      .get() as { id: string }
    await first.call('leaveOutTextChat', [newest.id, 'owner@northfield.example'])
    // The delete forgot the kept answer, and no ask has made it again.
    expect(kept(db, 'bridge-files-none:%')).toBe(0)
    const pushed = (await (
      await objectOver(sqlOver(db), db)
    ).call('pushTexts', [
      tx.push(
        [tx.person({ id: 'c-9001', name: 'Eli', address: '+15555550199' })],
        [tx.message({ id: 'x1', chatId: 'c-9001' })],
      ),
    ])) as { ok: boolean }
    expect(pushed.ok).toBe(true)
    expect(await named(await objectOver(sqlOver(db), db), 'textsWork', textsAsk)).toEqual(['c-9001'])
  }, 120_000)
})

/**
 * AN OPEN PAGE THAT NOBODY TOUCHES, AND BOTH BRIDGES, FOR FIVE QUIET MINUTES. A page reads its screens again for three reasons only: the object told it a part moved, its socket came back after a gap, and its ten-minute net
 * (src/client/live.ts, notify.ts); on a minute that nothing happens in, the first is the inbox's to keep quiet. Each minute here is what a real one holds: the object cold, both bridges asking for work and pushing nothing
 * new, and the alarm. What the object told the live object in it (`takeTold`) is what the page would be told, and the page's batch (the menu and the list) is read once for each time it would be, and once in every minute
 * besides in the worst case, a page that is told or reconnects every minute.
 */
interface Quiet {
  minutes: { rows: number; told: string[] }[]
  page: { navigation: number; list: number }
}

async function fiveQuietMinutes(w: World): Promise<Quiet> {
  const db = w.h.db as unknown as Database
  const first = await objectOver(sqlOver(db), db)
  await first.call('telegramWork', [telegramAsk])
  await first.call('textsWork', [textsAsk])
  const meter = estimating(db, sqlOver(db))
  const minutes: Quiet['minutes'] = []
  for (let m = 0; m < 5; m++) {
    aMinuteLater(db)
    takeTold()
    meter.take()
    const object = await objectOver(meter.sql, db)
    await object.call('telegramWork', [telegramAsk])
    await object.call('textsWork', [textsAsk])
    // The bridges push on their own too, and a push that brings nothing is a stamp and no change.
    expect(((await object.call('pushTelegram', [tg.push([], [])])) as { ok: boolean }).ok).toBe(true)
    expect(((await object.call('pushTexts', [tx.push([], [])])) as { ok: boolean }).ok).toBe(true)
    await object.alarm()
    minutes.push({ rows: rows(meter.take()), told: takeTold() })
  }
  // The page's batch, as the Worker asks it of the object: the menu, and the list of the main view.
  aMinuteLater(db)
  const object = await objectOver(meter.sql, db)
  meter.take()
  await object.call('readNavigation', [asker(OWNER)])
  const navigation = rows(meter.take())
  await object.call('readPeople', [asker(OWNER)])
  const list = rows(meter.take())
  return { minutes, page: { navigation, list } }
}

describe('an idle open page and both bridges, five quiet minutes', () => {
  let one: Quiet
  let ten: Quiet
  beforeAll(async () => {
    one = await fiveQuietMinutes(await world(1))
    ten = await fiveQuietMinutes(await world(10))
  }, 300_000)

  test('the object tells no page in any of them, so the page reads nothing', () => {
    for (const q of [one, ten]) expect(q.minutes.flatMap((m) => m.told)).toEqual([])
  })

  test('each minute of the object reads tens of rows, the same at ten times the store', () => {
    for (const q of [one, ten]) for (const m of q.minutes) expect(m.rows).toBeLessThanOrEqual(200)
    expect(ten.minutes.map((m) => m.rows)).toEqual(one.minutes.map((m) => m.rows))
  })

  test('the page batch is a screen of rows: the menu a couple of hundred, the list under a thousand, the same at ten times', () => {
    for (const q of [one, ten]) {
      expect(q.page.navigation).toBeLessThanOrEqual(300)
      expect(q.page.list).toBeLessThanOrEqual(1000)
    }
    expect(ten.page).toEqual(one.page)
  })

  test('the worst case, a page that reads its batch every one of the five minutes, reads the same at ten times the store', () => {
    const worst = (q: Quiet) => q.minutes.reduce((n, m) => n + m.rows, 0) + 5 * (q.page.navigation + q.page.list)
    expect(worst(one)).toBeLessThanOrEqual(5 * (200 + 300 + 1000))
    expect(worst(ten)).toBe(worst(one))
  })
})
