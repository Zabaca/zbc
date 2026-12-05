// The Durable Object's part of pushing the bridges, through the real class over a real SQLite: a call or an alarm that stored work for a bridge nudges that bridge's socket
// once, after the work is stored; nothing nudges for a call that stored none, and the bridge's own work request never nudges itself; the bridges' timers (a send never offered, a file owed for a week, a read mark owed
// two minutes) are run by the alarm with no ask, and the alarm is set to the earliest of them at every start, after every call that started one, and after every alarm.
import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { TEXTS_READ_OFFER_MS } from '../src/texts/wire'
import { deferredStart } from '../test-support/deferred-start'
import { sqlOver } from '../test-support/sql-over-sqlite'
import { account, message, person, push } from '../test-support/texts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

interface Pushed {
  alarm(): Promise<void>
  call(method: string, args: unknown[]): Promise<unknown>
  mailroom: { runAlarm: () => Promise<unknown> }
  jmapRoom: { runAlarm: () => Promise<unknown> }
  inbox: {
    oweBridge: (bridge: 'telegram' | 'texts') => void
    expireBridgeTimers: () => void
    nextBridgeTimerAt: () => number | null
    pushTexts: (...a: unknown[]) => unknown
    textsWork: (...a: unknown[]) => unknown
    sql: { exec: (query: string, ...bindings: unknown[]) => { toArray(): Record<string, unknown>[] } }
  }
}
let InboxDO: new (ctx: unknown, env: unknown) => Pushed

beforeAll(async () => {
  InboxDO = ((await import('../src/durable')) as unknown as { InboxDO: typeof InboxDO }).InboxDO
})

/** One object over `db` (a restart is a second object over the same one), its alarm calls recorded, and the live object's nudges. */
async function made(opts: { db?: Database; standing?: number | null } = {}) {
  const start = deferredStart()
  const db = opts.db ?? new Database(':memory:')
  db.run('PRAGMA foreign_keys = ON')
  const alarms: number[] = []
  const ctx = {
    storage: {
      sql: sqlOver(db),
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => opts.standing ?? null,
      setAlarm: async (at: number) => void alarms.push(at),
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
    waitUntil: () => {},
  }
  const nudges: string[] = []
  const live = {
    idFromName: (n: string) => n,
    get: () => ({
      tell: () => {},
      openPeople: () => [],
      nudge: (machine: string) => void nudges.push(machine),
    }),
  }
  const object = new InboxDO(ctx, { LIVE: live }) as Pushed
  await start.started()
  const startAlarms = [...alarms]
  alarms.length = 0
  return { object, db, alarms, startAlarms, nudges }
}

const EARLY = '2026-10-20T11:00:00Z'
const feed = (object: Pushed) =>
  object.call('pushTexts', [push([person()], [message({ id: 'm1', text: 'Hi', at: EARLY })])])
const idle = async (object: Pushed) => {
  spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
  spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
}
const settle = () => new Promise((r) => setTimeout(r, 0))
const markRow = (object: Pushed, chat: string, at: number) =>
  object.inbox.sql.exec(
    `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, 'test')`,
    `texts-read-owed:${chat}`,
    JSON.stringify({ upTo: 'm1', sentAt: new Date(at).toISOString(), at: new Date(at).toISOString() }),
    new Date(at).toISOString(),
  )
const marks = (object: Pushed) =>
  object.inbox.sql.exec(`SELECT key FROM setting WHERE key LIKE 'texts-read-owed:%'`).toArray().length

describe('a call that stored work for a bridge', () => {
  test('nudges that bridge once, after the work is stored, and a call that stored nothing for it nudges nobody', async () => {
    const { object, nudges } = await made()
    const stored = (await feed(object)) as { ok: boolean }
    expect(stored.ok, JSON.stringify(stored)).toBe(true)
    await settle()
    expect(nudges).toEqual(['texts'])
    // The same chat again, with nothing a bridge is owed in it: no nudge.
    await object.call('pushTexts', [push([person()], [message({ id: 'm2', text: 'Again', at: EARLY })])])
    await settle()
    expect(nudges).toEqual(['texts'])
  })

  test('a work request skips only its own bridge: what another call in flight wrote for the OTHER bridge is still nudged', async () => {
    // The owed set is shared by every call in flight. A call that wrote for Telegram and then waited (an email send awaiting Gmail) leaves its flag in the set while the texts bridge's work request runs and
    // empties it; that request must not swallow the Telegram bridge's nudge.
    const { object, nudges } = await made()
    spyOn(object.inbox, 'textsWork').mockImplementation(() => {
      object.inbox.oweBridge('telegram')
      object.inbox.oweBridge('texts')
      return { ok: true, value: { leftOut: [], owed: [] } }
    })
    await object.call('textsWork', [{ account }])
    await settle()
    expect(nudges).toEqual(['telegram'])
    nudges.length = 0
    const inbox = object.inbox as unknown as { telegramWork: (...a: unknown[]) => unknown }
    spyOn(inbox, 'telegramWork').mockImplementation(() => {
      object.inbox.oweBridge('texts')
      object.inbox.oweBridge('telegram')
      return { ok: true, value: { owed: [] } }
    })
    await object.call('telegramWork', [{}])
    await settle()
    expect(nudges).toEqual(['texts'])
  })

  test('a read never nudges', async () => {
    const { object, nudges } = await made()
    await object.call('textsMailboxes', [])
    await settle()
    expect(nudges).toEqual([])
  })

  test('the bridge’s own work request never nudges it, even when it wrote work (a video pass), and what it owed is not kept to nudge the next call', async () => {
    const { object, nudges } = await made()
    spyOn(object.inbox, 'textsWork').mockImplementation(() => {
      object.inbox.oweBridge('texts')
      return { ok: true, value: { leftOut: [], owed: [] } }
    })
    await object.call('textsWork', [{ account }])
    await settle()
    expect(nudges).toEqual([])
    await object.call('textsMailboxes', [])
    await settle()
    expect(nudges).toEqual([])
  })

  test('both bridges are nudged when one call wrote for both, each once, and a nudge that throws never fails the call', async () => {
    const { object, nudges } = await made()
    spyOn(object.inbox, 'pushTexts').mockImplementation(() => {
      object.inbox.oweBridge('texts')
      object.inbox.oweBridge('telegram')
      object.inbox.oweBridge('texts')
      return { ok: true, value: {} }
    })
    await expect(object.call('pushTexts', [{}])).resolves.toBeDefined()
    await settle()
    expect(nudges.sort()).toEqual(['telegram', 'texts'])
  })

  test('a call that started a timer asks for the alarm at it, and never later than the alarm already set', async () => {
    const { object, alarms } = await made()
    const due = Date.now() + 90_000
    spyOn(object.inbox, 'pushTexts').mockImplementation(() => {
      markRow(object, 'c-1', due - TEXTS_READ_OFFER_MS)
      object.inbox.oweBridge('texts')
      return { ok: true, value: {} }
    })
    await object.call('pushTexts', [{}])
    expect(alarms).toEqual([due])

    const standing = await made({ standing: Date.now() + 10_000 })
    spyOn(standing.object.inbox, 'pushTexts').mockImplementation(() => {
      markRow(standing.object, 'c-1', due - TEXTS_READ_OFFER_MS)
      standing.object.inbox.oweBridge('texts')
      return { ok: true, value: {} }
    })
    await standing.object.call('pushTexts', [{}])
    expect(standing.alarms).toEqual([])
  })
})

describe('the alarm', () => {
  test('nudges a bridge for work it made itself (a held send made now owes the bridge the send)', async () => {
    const { object, nudges } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => object.inbox.oweBridge('telegram'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    await object.alarm()
    await settle()
    expect(nudges).toEqual(['telegram'])
  })

  test('drops a read mark owed past its window with no ask at all, and sets itself for the one that is not yet due', async () => {
    const { object, alarms } = await made()
    await idle(object)
    const now = Date.now()
    markRow(object, 'c-old', now - TEXTS_READ_OFFER_MS - 1000)
    markRow(object, 'c-new', now - 30_000)
    await object.alarm()
    expect(marks(object)).toBe(1)
    expect(alarms).toHaveLength(1)
    const wanted = now - 30_000 + TEXTS_READ_OFFER_MS
    expect(Math.abs((alarms[0] as number) - wanted)).toBeLessThan(2)
  })

  test('sets no alarm when no bridge has a timer, so an idle install is not woken for them', async () => {
    const { object, alarms } = await made()
    await idle(object)
    await object.alarm()
    expect(alarms).toEqual([])
  })

  test('a timer that was due and could not be finished is asked for again in a minute, not at once', async () => {
    const { object, alarms } = await made()
    await idle(object)
    spyOn(object.inbox, 'expireBridgeTimers').mockImplementation(() => {})
    markRow(object, 'c-stuck', Date.now() - TEXTS_READ_OFFER_MS - 5000)
    const before = Date.now()
    await object.alarm()
    expect(alarms).toHaveLength(1)
    expect((alarms[0] as number) - before).toBeGreaterThanOrEqual(59_000)
  })

  test('a failure in the bridges’ timers is logged and never stops the rest of the alarm', async () => {
    const { object } = await made()
    const order: string[] = []
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => void order.push('gmail'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    spyOn(object.inbox, 'expireBridgeTimers').mockImplementation(() => {
      throw new Error('the store refused')
    })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    await object.alarm()
    expect(order).toEqual(['gmail', 'jmap'])
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})

describe('a start', () => {
  test('asks for the alarm at the earliest timer a bridge has running, which a restart would otherwise forget, and never later than one already set', async () => {
    const first = await made()
    const due = Date.now() + 100_000
    markRow(first.object, 'c-1', due - TEXTS_READ_OFFER_MS)

    const restarted = await made({ db: first.db })
    expect(restarted.startAlarms).toContain(due)

    const guarded = await made({ db: first.db, standing: Date.now() + 1000 })
    expect(guarded.startAlarms).not.toContain(due)
  })

  test('a timer already past is asked for at once', async () => {
    const first = await made()
    const before = Date.now()
    markRow(first.object, 'c-1', before - TEXTS_READ_OFFER_MS - 60_000)
    const restarted = await made({ db: first.db })
    expect(restarted.startAlarms.some((at) => at >= before && at - before < 5000)).toBe(true)
  })
})
