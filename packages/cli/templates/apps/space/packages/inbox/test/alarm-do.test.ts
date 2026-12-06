// The Durable Object's one alarm through the real class: the order it runs the two sides in (Gmail first, then the mailboxes on the mail server), and that a failure on either side is its own. Gmail's side must behave as it
// did before the mail server's existed: the alarm still FAILS when Gmail's run fails (the runtime retries it), and it is Gmail's run that is skipped only when it asked for a later time. What is new is that
// Gmail failing no longer skips the mail server's pass, which every retry would otherwise repeat for as long as Gmail failed.
import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { deferredStart } from '../test-support/deferred-start'
import { sqlOver } from '../test-support/sql-over-sqlite'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

interface Alarmed {
  alarm(): Promise<void>
  mailroom: { runAlarm: () => Promise<unknown> }
  jmapRoom: { runAlarm: () => Promise<unknown> }
  wanted: { gmail: number | null; jmap: number | null }
  scheduled: { runDue: () => Promise<unknown> }
  inbox: {
    summaryBuilding: () => boolean
    nextBridgeTimerAt: () => number | null
    expireBridgeTimers: () => void
    scheduleSend: (...a: unknown[]) => unknown
    nextScheduledSendAt: () => string | null
    sql: { exec: (query: string, ...bindings: unknown[]) => unknown }
  }
  call(method: string, args: unknown[]): Promise<unknown>
  stepSummary: () => void
}
let InboxDO: new (ctx: unknown, env: unknown) => Alarmed

beforeAll(async () => {
  InboxDO = ((await import('../src/durable')) as unknown as { InboxDO: typeof InboxDO }).InboxDO
})

async function made(standing: number | null = null) {
  const start = deferredStart()
  const db = new Database(':memory:')
  db.run('PRAGMA foreign_keys = ON')
  const alarms: (number | null)[] = []
  const ctx = {
    storage: {
      sql: sqlOver(db),
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => standing,
      setAlarm: async (at: number) => void alarms.push(at),
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
    waitUntil: () => {},
  }
  const told: number[] = []
  const live = {
    idFromName: (n: string) => n,
    get: () => ({ tell: () => void told.push(Date.now()), openPeople: () => [] }),
  }
  const object = new InboxDO(ctx, { LIVE: live }) as Alarmed
  await start.started()
  const order: string[] = []
  return { object, order, alarms, told }
}

describe('the alarm', () => {
  test('runs Gmail first and then the mail server’s mailboxes, once each', async () => {
    const { object, order } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => void order.push('gmail'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    await object.alarm()
    expect(order).toEqual(['gmail', 'jmap'])
  })

  test('tells the space that mail may have moved only when the alarm stored something: an alarm that found nothing owed tells nobody', async () => {
    const { object, told } = await made()
    // Gmail's side stores a row, as a sync does.
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {
      object.inbox.sql.exec(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES ('probe', 'x', '2026-12-05T00:00:00.000Z', 'test')`,
      )
    })
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    await object.alarm()
    expect(told.length).toBe(1)
    // The next alarm finds nothing: it tells nobody.
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
    await object.alarm()
    expect(told.length).toBe(1)
  })

  test('an alarm that failed after storing something still tells', async () => {
    const { object, told } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {
      object.inbox.sql.exec(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES ('probe', 'x', '2026-12-05T00:00:00.000Z', 'test')`,
      )
      throw new Error('gmail went away after the sync stored its rows')
    })
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    await expect(object.alarm()).rejects.toThrow('gmail went away')
    expect(told.length).toBe(1)
  })

  test('Gmail failing still fails the alarm, as it always did, but only AFTER the mail server’s pass has run, ', async () => {
    const { object, order } = await made()
    const boom = new Error('gmail is down')
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {
      order.push('gmail')
      throw boom
    })
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    await expect(object.alarm()).rejects.toBe(boom)
    expect(order).toEqual(['gmail', 'jmap'])
  })

  test('the mail server failing never fails Gmail’s alarm and never reaches it: the alarm completes', async () => {
    const { object, order } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => void order.push('gmail'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {
      order.push('jmap')
      throw new Error('the mail server is down')
    })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    await object.alarm()
    expect(order).toEqual(['gmail', 'jmap'])
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })

  test('an alarm that is only the mail server’s (Gmail asked for a later time) leaves Gmail’s run to wait, as before, and runs the mail server’s', async () => {
    const { object, order } = await made()
    object.wanted.gmail = Date.now() + 60 * 60 * 1000
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => void order.push('gmail'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    await object.alarm()
    expect(order).toEqual(['jmap'])
  })
})

describe('the sends held for a time', () => {
  test('are made last, after Gmail and the mail server, so each is judged against what has arrived and been filed; the alarm still completes', async () => {
    const { object } = await made()
    const order: string[] = []
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => void order.push('gmail'))
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    spyOn(object.scheduled, 'runDue').mockImplementation(async () => void order.push('scheduled'))
    await object.alarm()
    expect(order).toEqual(['gmail', 'jmap', 'scheduled'])
  })

  test('are made even when Gmail failed (a business mailbox’s or Telegram’s send does not wait on Gmail), and Gmail’s failure still fails the alarm', async () => {
    const { object, order } = await made()
    const boom = new Error('gmail is down')
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {
      throw boom
    })
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => void order.push('jmap'))
    spyOn(object.scheduled, 'runDue').mockImplementation(async () => void order.push('scheduled'))
    await expect(object.alarm()).rejects.toBe(boom)
    expect(order).toEqual(['jmap', 'scheduled'])
  })

  test('scheduling one asks for the alarm at its time when none is set; the one alarm is shared, so it only ever moves EARLIER: a sooner alarm already set is left alone, and a refused schedule asks for nothing', async () => {
    const at = Date.now() + 3_600_000
    const ok = { ok: true, value: {} }
    for (const [standing, expected] of [
      [null, [at]],
      [at + 1_000, [at]],
      [at - 1_000, []],
    ] as const) {
      const { object, alarms } = await made(standing)
      spyOn(object.inbox, 'scheduleSend').mockImplementation(() => ok)
      spyOn(object.inbox, 'nextScheduledSendAt').mockImplementation(() => new Date(at).toISOString())
      alarms.length = 0
      await object.call('scheduleSend', [
        'd1',
        { rev: 1, through: null },
        'tessa@northfield.example',
        new Date(at).toISOString(),
      ])
      expect(alarms, `with ${standing === null ? 'no alarm' : `an alarm at ${standing - at}`}`).toEqual([...expected])
    }
    const { object, alarms } = await made(null)
    spyOn(object.inbox, 'scheduleSend').mockImplementation(() => ({ ok: false, status: 409, error: 'no' }))
    alarms.length = 0
    await object.call('scheduleSend', ['d1', {}, 'x', 'y'])
    expect(alarms).toEqual([])
  })

  test('after a run, a schedule still due is asked for again in a minute and not at once (a send that cannot be made must not make the alarm spin), and one in the future at its own time', async () => {
    for (const [offset, expected] of [
      [-5_000, 60_000],
      [3_600_000, 3_600_000],
    ] as const) {
      const { object, alarms } = await made()
      spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
      spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
      spyOn(object.scheduled, 'runDue').mockImplementation(async () => {})
      const before = Date.now()
      spyOn(object.inbox, 'nextScheduledSendAt').mockImplementation(() => new Date(before + offset).toISOString())
      alarms.length = 0
      await object.alarm()
      expect(alarms).toHaveLength(1)
      const asked = (alarms[0] as number) - before
      expect(Math.abs(asked - expected)).toBeLessThan(2_000)
    }
  })

  test('a schedule that came due while the alarm was busy is not pushed back a minute: it was never read by that run, so it is asked for at its own time, which has passed', async () => {
    const { object, alarms } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    const cameDue = Date.now() + 40
    // The run reads its sends at once, and takes longer than it takes this one to come due.
    spyOn(object.scheduled, 'runDue').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120))
    })
    spyOn(object.inbox, 'nextScheduledSendAt').mockImplementation(() => new Date(cameDue).toISOString())
    alarms.length = 0
    await object.alarm()
    expect(alarms).toEqual([cameDue])
  })
})

describe('a summary build under way, with a timer that cannot be spent', () => {
  /** A build that never ends in the test, a timer the alarm cannot finish (it stays due), and every turn of the summary counted. */
  async function stuck() {
    const made_ = await made()
    const { object, alarms } = made_
    const ran = { mail: 0, turns: 0 }
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {
      ran.mail += 1
    })
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    spyOn(object.scheduled, 'runDue').mockImplementation(async () => {})
    spyOn(object.inbox, 'summaryBuilding').mockImplementation(() => true)
    spyOn(object.inbox, 'nextBridgeTimerAt').mockImplementation(() => Date.now() - 5_000)
    spyOn(object.inbox, 'expireBridgeTimers').mockImplementation(() => {})
    spyOn(object, 'stepSummary').mockImplementation(() => {
      ran.turns += 1
    })
    return { ...made_, ran, alarms }
  }

  test('the alarm for a summary turn runs the summary alone: the mail sides are not run for each turn', async () => {
    const { object, ran, alarms } = await stuck()
    // The first alarm is a whole one (the timer is due); it puts the timer off a minute and asks for the summary's turn.
    await object.alarm()
    expect(ran).toEqual({ mail: 1, turns: 1 })
    const asked = alarms.at(-1) as number
    expect(asked - Date.now()).toBeLessThan(1_000)
    // The turns after it are summary turns only, each asking for the next, until the timer's minute is over.
    for (let turn = 0; turn < 3; turn++) {
      await Bun.sleep(Math.max(0, (alarms.at(-1) as number) - Date.now()) + 5)
      await object.alarm()
    }
    expect(ran).toEqual({ mail: 1, turns: 4 })
  })

  test('a timer that came due after the last whole run is not put off with the one that was stuck: the next alarm is a whole one', async () => {
    const { object, ran, alarms } = await stuck()
    await object.alarm()
    expect(ran.mail).toBe(1)
    // A new timer, due soon (a different one: after the run that could not finish the first).
    spyOn(object.inbox, 'nextBridgeTimerAt').mockImplementation(() => Date.now() + 50)
    await Bun.sleep(Math.max(0, (alarms.at(-1) as number) - Date.now()) + 60)
    await object.alarm()
    expect(ran.mail).toBe(2)
  })
})

describe("the text index's build and daily check run in the alarm's turns (migration 27)", () => {
  const person = (object: Alarmed, n: number) => {
    object.inbox.sql.exec(
      `INSERT INTO contact (id, name, created_at, created_by) VALUES (?1, ?2, '2026-12-05T00:00:00.000Z', 'test')`,
      `c${n}`,
      `Person ${n}`,
    )
    object.inbox.sql.exec(
      `INSERT INTO identity (id, contact_id, kind, address, created_at) VALUES (?1, ?2, 'email', ?3, '2026-12-05T00:00:00.000Z')`,
      `i${n}`,
      `c${n}`,
      `person${n}@example.com`,
    )
  }
  const held = (object: Alarmed, word: string): number =>
    (
      object.inbox.sql.exec(`SELECT rowid FROM person_search WHERE person_search MATCH ?1`, `"${word}"`) as {
        toArray: () => unknown[]
      }
    ).toArray().length

  test('a build that is owed is made by the alarm, and no mail side is run for it', async () => {
    const { object, alarms } = await made()
    const gmail = spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
    const jmap = spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    for (let n = 1; n <= 5; n++) person(object, n)
    // The store as the migration finds it: the index empty, the build owed.
    object.inbox.sql.exec(`INSERT INTO person_search (person_search) VALUES ('delete-all')`)
    object.inbox.sql.exec(
      `INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('search_build', '{"messages":0,"people":0}')`,
    )
    expect(held(object, 'per')).toBe(0)
    alarms.length = 0
    // Asked for the turn: the object has no wish but the index's, so the alarm is set for it, soon.
    await (object as unknown as { armAlarm: () => Promise<void> }).armAlarm()
    expect(alarms).toHaveLength(1)
    expect((alarms[0] as number) - Date.now()).toBeLessThan(2_000)
    // The alarm that fires for it does the index's turn and nothing else.
    await new Promise((resolve) => setTimeout(resolve, 150))
    await object.alarm()
    expect(held(object, 'per')).toBe(5)
    expect(
      (
        object.inbox.sql.exec(`SELECT 1 FROM summary_meta WHERE key = 'search_build'`) as { toArray: () => unknown[] }
      ).toArray(),
    ).toHaveLength(0)
    expect(gmail).not.toHaveBeenCalled()
    expect(jmap).not.toHaveBeenCalled()
  })

  test('the daily pass begins the check, the alarm runs it, a row the index does not hold is put in and counted, and the counts are logged', async () => {
    const { object } = await made()
    spyOn(object.mailroom, 'runAlarm').mockImplementation(async () => {})
    spyOn(object.jmapRoom, 'runAlarm').mockImplementation(async () => {})
    for (let n = 1; n <= 4; n++) person(object, n)
    object.inbox.sql.exec(`DELETE FROM person_search WHERE rowid = 2`)
    expect(held(object, 'per')).toBe(3)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      ;(object as unknown as { beginSummaryCheck: () => void }).beginSummaryCheck()
      await object.alarm()
      const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('inbox: search check '))
      expect(line).toBe('inbox: search check {"messages":0,"people":4,"missing":1,"extra":0}')
    } finally {
      log.mockRestore()
    }
    expect(held(object, 'per')).toBe(4)
  })
})
