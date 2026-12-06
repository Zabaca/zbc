import type { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'
import { createInboxPartFactory, type InboxPartEnv } from '../src/space-part'
import { AGENT, asker, OWNER, TELEGRAM_ID, TEXTS_ID } from '../test-support/harness'
import {
  aMinuteLater,
  CHANNELS,
  LEFT_OUT,
  objectOver,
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
 * WHAT ONE ASK OF A BRIDGE COSTS THE OBJECT, THROUGH THE ROUTE IT TAKES IN LIFE. A bridge held on a socket asks for work once a minute, both in the same second, and almost always finds nothing owed; what an ask costs is
 * the calls it makes into the store's object and the SQL statements those calls run (a statement is a trip to SQLite, and the ask is most of what an idle space does).
 *
 * The seam is the inbox's part as the space's Worker holds it (`createInboxPartFactory`, whose `telegram` and `texts` are the real routers), over a namespace whose stub counts every `call` it is given and hands it to the REAL
 * object (`InboxDO`) made over a real SQLite with its SQL metered, as the runtime makes it again for each ask. The store is a production shape (test-support/quiet-world.ts: a thousand conversations of mail, a hundred and
 * twenty Telegram chats with eight channels that keep a position of their own, a hundred and thirty text chats of which six are left out, every chat read for its files), with and without work owed to each bridge. A
 * measurement of an inner function, or of a store without the object, has given a false green here before.
 */

const MANY = 100

interface Ask {
  /** The calls the route made into the object, by method. */
  calls: string[]
  statements: Statement[]
  status: number
  body: unknown
}

interface Door {
  ask(body: object): Promise<Ask>
}

/** Both bridges' doors over a fresh object made for each ask (the runtime evicts it between them), counting what the route does. */
function doors(w: World): { telegram: Door; texts: Door } {
  const db = w.h.db as unknown as Database
  const meter = estimating(db, sqlOver(db))
  const open = (id: string, name: 'telegram' | 'texts'): Door => ({
    ask: async (body) => {
      aMinuteLater(db)
      const object = await objectOver(meter.sql, db)
      meter.take()
      const calls: string[] = []
      const stub = {
        call: (method: string, args: unknown[]) => {
          calls.push(method)
          return object.call(method, args)
        },
      }
      const env = {
        INBOX: { idFromName: (n: string) => n, get: () => stub },
        TELEGRAM_ACCESS_CLIENT_ID: TELEGRAM_ID,
        TEXTS_ACCESS_CLIENT_ID: TEXTS_ID,
      } as unknown as InboxPartEnv
      const part = createInboxPartFactory()(env)
      const res = await part[name](
        new Request('https://space.northfield.example/api/work', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
        { kind: 'service', commonName: id, exp: 9_999_999_999 },
      )
      const statements = meter.take()
      return { calls, statements, status: res.status, body: await res.json() }
    },
  })
  return { telegram: open(TELEGRAM_ID, 'telegram'), texts: open(TEXTS_ID, 'texts') }
}

const rows = (s: readonly Statement[]): number => s.reduce((n, x) => n + x.rows, 0)
const ofSetting = (s: readonly Statement[]): Statement[] => s.filter((x) => /\bFROM setting\b/.test(x.query))
const rangeReads = (s: readonly Statement[]): Statement[] => s.filter((x) => /FROM setting WHERE key >=/.test(x.query))

/** What an ask did, as a line for the report: `BRIDGE_ASK_PRINT=1`. */
const say = (name: string, a: Ask): void => {
  if (process.env.BRIDGE_ASK_PRINT !== '1') return
  console.log(
    `${name}: ${a.calls.length} call(s), ${a.statements.length} statements, ${rangeReads(a.statements).length} prefix reads of setting, ${rows(a.statements)} rows (estimate)`,
  )
}

type Owed = { kind: string }
const owedKinds = (a: Ask): string[] =>
  ((a.body as { owed?: Owed[] }).owed ?? []).map((o) => o.kind).sort((x, y) => x.localeCompare(y))

const press = async (w: World, conversationId: string, key: string) => {
  const through =
    ((await w.h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json as { through?: number }).through ??
    0
  return w.h.space().send(await asker(OWNER), { key: key.padEnd(24, '0'), conversationId, through, text: 'On my way.' })
}
const open = async (w: World, conversationId: string) => {
  const through =
    ((await w.h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json as { through?: number }).through ??
    0
  return w.h.space().markRead(await asker(OWNER), [{ conversationId, through }])
}
const one = <T>(w: World, sql: string): T => w.h.db.query(sql).get() as T

let w: World
let d: { telegram: Door; texts: Door }
const quiet: Record<string, Ask> = {}
const owed: Record<string, Ask> = {}

beforeAll(async () => {
  w = await world(1)
  d = doors(w)
  // The first ask of a store keeps what it works out; the ones measured are the minute after, as they are in life.
  await d.telegram.ask(telegramAsk)
  await d.texts.ask(textsAsk)
  quiet.telegram = await d.telegram.ask(telegramAsk)
  quiet.texts = await d.texts.ask(textsAsk)

  // Work owed, one kind at a time and then all of it: the ask that finds it, and the one after. The object runs on the real clock, so what the store writes here is written at its time.
  w.h.tick(Date.now() - w.h.now())
  const chat = one<{ id: string }>(w, `SELECT id FROM conversation WHERE telegram_chat_id = '3010'`).id
  expect((await press(w, chat, 'tg-send')).ok).toBe(true)
  owed.telegramSend = await d.telegram.ask(telegramAsk)
  const unread = one<{ id: string }>(
    w,
    `SELECT m.conversation_id AS id FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.telegram_chat_id IS NOT NULL AND c.telegram_chat_id NOT LIKE '-%' AND m.direction = 'in' AND m.read_at IS NULL AND m.conversation_id <> '${chat}' LIMIT 1`,
  ).id
  expect((await open(w, unread)).ok).toBe(true)
  owed.telegramRead = await d.telegram.ask(telegramAsk)
  const photo = tg.message({
    id: 99,
    chatId: '3011',
    text: '[Photo]',
    media: { kind: 'photo', size: 12, mime: 'image/jpeg' },
  } as never)
  expect(
    (w.h.inbox.pushTelegram(tg.push([tg.chat({ id: '3011', name: 'Chat 11' })], [photo])) as { ok: boolean }).ok,
  ).toBe(true)
  owed.telegramFile = await d.telegram.ask(telegramAsk)
  owed.telegramAgain = await d.telegram.ask(telegramAsk)

  const textChat = one<{ id: string }>(w, `SELECT id FROM conversation WHERE text_chat_id = 'c-4010'`).id
  expect((await press(w, textChat, 'tx-send')).ok).toBe(true)
  owed.textsSend = await d.texts.ask(textsAsk)
  const textUnread = one<{ id: string }>(
    w,
    `SELECT m.conversation_id AS id FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.text_chat_id IS NOT NULL AND c.text_chat_id <> 'c-4010' AND m.direction = 'in' AND m.read_at IS NULL LIMIT 1`,
  ).id
  expect((await open(w, textUnread)).ok).toBe(true)
  owed.textsRead = await d.texts.ask(textsAsk)
  const left = one<{ k: string }>(
    w,
    `SELECT substr(key, 16) AS k FROM setting WHERE key LIKE 'texts-left-out:%' LIMIT 1`,
  ).k
  expect((await w.h.store.call('bringBackTextChat', left, OWNER.email)).ok).toBe(true)
  owed.textsFill = await d.texts.ask(textsAsk)
  const textPhoto = tx.message({
    id: 'p99',
    chatId: 'c-4011',
    text: '[Photo]',
    file: { kind: 'photo', size: 12, mime: 'image/png' },
  } as never)
  expect(
    (
      w.h.inbox.pushTexts(
        tx.push([tx.person({ id: 'c-4011', name: 'Text 11', address: '+15555551011' })], [textPhoto]),
      ) as { ok: boolean }
    ).ok,
  ).toBe(true)
  owed.textsFile = await d.texts.ask(textsAsk)
  owed.textsAgain = await d.texts.ask(textsAsk)
}, 300_000)

describe('a quiet ask, through the route, on a store the size of a real one', () => {
  test('is one call into the object, answered, and one statement for everything the bridge could be owed', () => {
    for (const name of ['telegram', 'texts'] as const) {
      const a = quiet[name] as Ask
      say(`quiet ${name}`, a)
      expect(a.status).toBe(200)
      expect(a.calls).toEqual([name === 'telegram' ? 'telegramWork' : 'textsWork'])
      // The families of `setting` it could be owed are asked in one statement and not one each.
      expect(rangeReads(a.statements).length).toBeLessThanOrEqual(1)
    }
  })

  test('runs a handful of statements: the mailbox, the check-in, what is owed, and what the answer is made of', () => {
    expect((quiet.telegram as Ask).statements.length).toBeLessThanOrEqual(4)
    expect((quiet.texts as Ask).statements.length).toBeLessThanOrEqual(3)
  })

  test('does no work on the kept summary: nothing it wrote is one a page shows', () => {
    for (const name of ['telegram', 'texts'] as const) {
      const a = quiet[name] as Ask
      expect(a.statements.filter((s) => /summary_/.test(s.query))).toEqual([])
    }
  })

  test('reads tens of rows and no statement of it a hundred', () => {
    for (const name of ['telegram', 'texts'] as const) {
      const a = quiet[name] as Ask
      expect(rows(a.statements)).toBeLessThanOrEqual(40)
      expect(a.statements.flatMap((s) => s.steps.filter((x) => x.rows >= MANY))).toEqual([])
    }
  })

  test('is told what it always was: the channels’ positions, the chats left out, nothing owed, nothing to read again', () => {
    const t = quiet.telegram as Ask
    expect(Object.keys((t.body as { chatPositions: object }).chatPositions)).toHaveLength(CHANNELS)
    expect((t.body as { owed: unknown[] }).owed).toEqual([])
    expect((t.body as { mediaRead?: unknown }).mediaRead).toBeUndefined()
    const x = quiet.texts as Ask
    expect((x.body as { leftOut: string[] }).leftOut).toHaveLength(LEFT_OUT)
    expect((x.body as { owed: unknown[] }).owed).toEqual([])
    expect((x.body as { mediaRead?: unknown }).mediaRead).toBeUndefined()
  })
})

describe('an ask with work owed, through the route, is still one call and still tells the bridge at once', () => {
  test('Telegram: a send, a read mark and a file are each offered by the ask that follows the write', () => {
    expect(owedKinds(owed.telegramSend as Ask)).toEqual(['send'])
    expect(owedKinds(owed.telegramRead as Ask)).toEqual(['read', 'send'])
    expect(owedKinds(owed.telegramFile as Ask)).toEqual(['media', 'read', 'send'])
    expect(owedKinds(owed.telegramAgain as Ask)).toEqual(['media', 'read', 'send'])
  })

  test('texts: a send, a read mark, a fill and a file are each offered by the ask that follows the write', () => {
    expect(owedKinds(owed.textsSend as Ask)).toEqual(['send'])
    expect(owedKinds(owed.textsRead as Ask)).toEqual(['read'])
    expect(owedKinds(owed.textsFill as Ask)).toEqual(['fill', 'read'])
    expect(owedKinds(owed.textsFile as Ask)).toEqual(['fill', 'media', 'read'])
    expect(owedKinds(owed.textsAgain as Ask)).toEqual(['fill', 'media', 'read'])
    expect(((owed.textsFill as Ask).body as { leftOut: string[] }).leftOut).toHaveLength(LEFT_OUT - 1)
  })

  test('each is one call into the object, and what it asks of the files is the owed families and not the store', () => {
    for (const [name, a] of Object.entries(owed)) {
      say(`owed ${name}`, a)
      expect(a.status, name).toBe(200)
      expect(a.calls, name).toHaveLength(1)
      // Fifteen and sixteen statements before the one look at the settings; the work offered is what these are for.
      expect(a.statements.length, name).toBeLessThanOrEqual(12)
      expect(rows(a.statements), name).toBeLessThanOrEqual(80)
      expect(
        a.statements.flatMap((s) => s.steps.filter((x) => x.rows >= MANY)),
        name,
      ).toEqual([])
    }
  })

  test('the asks that find nothing new cost what a quiet ask does plus the work they are offering', () => {
    // A bridge owed a send, a read mark and a file is offered all three again by the next ask, in the same statements.
    expect(ofSetting((owed.telegramAgain as Ask).statements).length).toBeLessThanOrEqual(10)
    expect(ofSetting((owed.textsAgain as Ask).statements).length).toBeLessThanOrEqual(12)
  })
})
