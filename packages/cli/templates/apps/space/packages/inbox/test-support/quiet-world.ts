import type { Database } from 'bun:sqlite'
import { expect, mock } from 'bun:test'
import type { InboxSql } from '../src/store/schema'
import { TELEGRAM_VIDEO_MAX_BYTES } from '../src/telegram/wire'
import { deferredStart } from './deferred-start'
import { harness, OWNER } from './harness'
import { leaveOutOfOracle } from './sql-over-sqlite'
import * as tg from './telegram'
import * as tx from './texts'

/**
 * A store the size of a real one (a thousand conversations and about five thousand messages) times `k`, and the Durable Object over it, for the tests of what the object reads while nothing happens (test/quiet-floor.test.ts).
 *
 * What a real store holds that matters to the reads of a quiet minute: Gmail conversations by the hundred, Telegram and texts chats by the hundred, each chat marked as read for its files (the bridges did that once, long ago), a few
 * channels that keep a position of their own and a few text chats the owner left out (both are the owner's, a handful whatever the store's size), and nothing owed to either bridge.
 */

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

const T = Date.parse('2026-11-10T12:00:00.000Z')

/** The channels that keep a position of their own, and the text chats left out, at every size. */
export const CHANNELS = 8
export const LEFT_OUT = 6

export interface World {
  h: Awaited<ReturnType<typeof built>>
  k: number
}

async function built(k: number) {
  const h = harness({}, { ai: null })
  // A store this size is checked against the fold by the preload after every test, which at ten times the size is most of a minute; this file's tests read, and the oracle has its own.
  leaveOutOfOracle(h.db)
  for (let t = 0; t < 750 * k; t++)
    for (let j = 0; j < 3; j++)
      h.google.mailbox.add({
        id: `g${t}-${j}`,
        threadId: `t${t}`,
        from: `Person ${t} <p${t}@town${t % 60}.example>`,
        subject: `Matter ${t}`,
        at: T - t * 60_000 - j * 1000,
        labels: t % 5 === 0 ? ['INBOX'] : ['INBOX', 'UNREAD'],
      })
  expect((await h.connect()).ok).toBe(true)
  await h.drain(10_000)
  const chats = 120 * k
  for (let from = 0; from < chats; from += 20) {
    const cs = []
    const ms = []
    const positions: Record<string, number> = {}
    for (let c = from; c < Math.min(chats, from + 20); c++) {
      const id = String(3000 + c)
      // The first few chats are channels, which keep a position of their own.
      if (c < CHANNELS) {
        cs.push(tg.channel({ id: `-100${id}`, title: `Channel ${c}` }))
        positions[`-100${id}`] = 5000 + c
        for (let m = 1; m <= 12; m++)
          ms.push(tg.groupMessage({ id: m, chatId: `-100${id}`, at: new Date(T - c * 1000 - m * 100).toISOString() }))
        continue
      }
      cs.push(tg.chat({ id, name: `Chat ${c}` }))
      for (let m = 1; m <= 12; m++)
        ms.push(tg.message({ id: m, chatId: id, at: new Date(T - c * 1000 - m * 100).toISOString(), out: m % 3 === 0 }))
    }
    expect(h.inbox.pushTelegram(tg.push(cs, ms, { chatPositions: positions })).ok).toBe(true)
  }
  const texts = 130 * k
  for (let from = 0; from < texts; from += 20) {
    const cs = []
    const ms = []
    for (let c = from; c < Math.min(texts, from + 20); c++) {
      const id = `c-${4000 + c}`
      cs.push(tx.person({ id, name: `Text ${c}`, address: `+1555555${String(1000 + c).slice(-4)}` }))
      for (let m = 1; m <= 8; m++)
        ms.push(
          tx.message({
            id: `${id}-${m}`,
            chatId: id,
            at: new Date(T - c * 1000 - m * 100).toISOString(),
            out: m % 3 === 0,
            read: m % 2 === 0,
          }),
        )
    }
    expect(h.inbox.pushTexts(tx.push(cs, ms)).ok).toBe(true)
  }
  // The chats the owner left out: a handful, at every size.
  for (let c = 0; c < LEFT_OUT; c++) {
    const conversation = (
      h.db.query(`SELECT id FROM conversation WHERE text_chat_id = ?1`).get(`c-${4000 + c}`) as { id: string }
    ).id
    await h.store.call('leaveOutTextChat', conversation, OWNER.email)
  }
  // The bridges have read every chat for its files once, long ago, and nothing is owed to either.
  h.db.run(
    `INSERT INTO setting (key, value, updated_at, updated_by)
     SELECT 'telegram-media-read:' || telegram_chat_id, '{}', '2026-11-01T00:00:00.000Z', 'telegram' FROM conversation WHERE telegram_chat_id IS NOT NULL`,
  )
  h.db.run(
    `INSERT INTO setting (key, value, updated_at, updated_by)
     SELECT 'texts-media-read:' || text_chat_id, '{}', '2026-11-01T00:00:00.000Z', 'texts' FROM conversation WHERE text_chat_id IS NOT NULL`,
  )
  await h.drain(10_000)
  return h
}

export async function world(k: number): Promise<World> {
  return { h: await built(k), k }
}

export interface Obj {
  call(method: string, args: unknown[]): Promise<unknown>
  alarm(): Promise<void>
}

const told: string[] = []

/** What the object told the live object since this was last called: every page's frame and every bridge's nudge it asked for, by name. */
export function takeTold(): string[] {
  return told.splice(0)
}

let InboxDO: (new (ctx: unknown, env: unknown) => Obj) | undefined

/** What the object does when the runtime makes it: its constructor, and the callbacks it asked to run before a request, which are run here as workerd runs them. */
export async function objectOver(sql: InboxSql, db: Database, env: Record<string, unknown> = {}) {
  InboxDO ??= ((await import('../src/durable')) as unknown as { InboxDO: new (ctx: unknown, env: unknown) => Obj })
    .InboxDO
  const start = deferredStart()
  const ctx = {
    storage: {
      sql,
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
    waitUntil: () => {},
  }
  const live = {
    idFromName: (n: string) => n,
    get: () => ({
      tell: (m: unknown) => void told.push(`tell ${JSON.stringify(m)}`),
      nudge: (m: unknown) => void told.push(`nudge ${String(m)}`),
      openPeople: () => [],
    }),
  }
  const object = new InboxDO(ctx, { LIVE: live, ...env })
  await start.started()
  return object
}

/** The two bridges' work requests, as they send them every minute. */
export const telegramAsk = { account: tg.account, media: true, videoMax: TELEGRAM_VIDEO_MAX_BYTES, pictures: true }
export const textsAsk = { account: tx.account, sends: true, media: true, pictures: true, reads: true }

/** The checked-in stamps are a minute old, as they are when a bridge asks once a minute. */
export function aMinuteLater(db: Database): void {
  db.run(`UPDATE mailbox SET checked_in_at = '2020-01-01T00:00:00.000Z' WHERE checked_in_at IS NOT NULL`)
}
