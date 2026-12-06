import type { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { CALENDAR_EVENTS_SCOPE, CALENDAR_READONLY_SCOPE } from '@space/workspace'
import { GMAIL_SCOPE } from '../src/gmail/google'
import { Mailroom } from '../src/gmail/mailroom'
import { harness, TEST_CREDENTIAL_KEY } from '../test-support/harness'
import { objectOver, telegramAsk, textsAsk } from '../test-support/quiet-world'
import { sqlOver } from '../test-support/sql-over-sqlite'
import { newDevice } from '../test-support/push-device'

/**
 * WHAT SEALING COSTS: NOTHING WHERE NOTHING USES A CREDENTIAL. Cryptography is async and the store's transactions are not, so a credential is sealed before its write and opened after its read, and what that does to
 * the places the object is asked most is held here by counting the calls the object makes to WebCrypto (`crypto.subtle`), over a store that holds a connected account (its token sealed) and a device (its keys sealed),
 * the object made as the runtime makes it, with the key in its environment:
 *
 *   - its start, and a bridge's ask (both bridges', the work every few seconds before the held sockets and every minute after), do no cryptography at all: the key is not even derived until a credential is used;
 *   - a call that needs the Gmail token opens it once, and the next call in the object's life opens nothing (the object keeps what it opened, in memory, as the Google port keeps the token it is given);
 *   - the rows read are not touched by this: a token is one more column of a row the call read already (the row-count tests of this package hold the quiet floor's reads, and they pass unchanged).
 */

const calls = { encrypt: 0, decrypt: 0, sign: 0, derive: 0, importKey: 0 }
const real: Record<string, unknown> = {}
const names = ['encrypt', 'decrypt', 'sign', 'deriveBits', 'importKey'] as const

beforeAll(() => {
  for (const name of names) {
    real[name] = (crypto.subtle as unknown as Record<string, unknown>)[name]
    ;(crypto.subtle as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const key = name === 'deriveBits' ? 'derive' : name
      calls[key] += 1
      return (real[name] as (...a: unknown[]) => unknown).apply(crypto.subtle, args)
    }
  }
})
afterAll(() => {
  for (const name of names) (crypto.subtle as unknown as Record<string, unknown>)[name] = real[name]
})
const reset = () => {
  for (const key of Object.keys(calls) as (keyof typeof calls)[]) calls[key] = 0
}
const total = () => Object.values(calls).reduce((a, b) => a + b, 0)

async function store() {
  const h = harness()
  h.google.grant = {
    refreshToken: 'refresh-token-1',
    scopes: [GMAIL_SCOPE, 'openid', 'email', CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE],
  }
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
  const device = await newDevice()
  const added = (await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, h.owner.email)) as { ok: boolean }
  expect(added.ok).toBe(true)
  return h
}

describe('what sealing costs the object', () => {
  test('its start and both bridges’ asks do no cryptography at all', async () => {
    const h = await store()
    const db = h.db as unknown as Database
    reset()
    const object = await objectOver(sqlOver(db), db, { SPACE_CREDENTIAL_KEY: TEST_CREDENTIAL_KEY })
    expect(total()).toBe(0)
    for (let i = 0; i < 3; i += 1) {
      expect(((await object.call('telegramWork', [telegramAsk])) as { ok: boolean }).ok).toBe(true)
      expect(((await object.call('textsWork', [textsAsk])) as { ok: boolean }).ok).toBe(true)
    }
    expect(total()).toBe(0)
  })

  test('a call that needs the token opens it once, and the next call in the object’s life opens nothing', async () => {
    const h = await store()
    // A Mailroom as the runtime makes one for an object that has just started: nothing opened yet.
    const room = new Mailroom({
      store: h.inbox,
      vault: h.vault,
      google: h.google,
      now: () => new Date(h.now()),
      scheduleAlarm: () => {},
      topicName: 'projects/p/topics/t',
    })
    reset()
    for (let i = 0; i < 4; i += 1) expect(await room.calendarAccess('tessa@northfield.example')).toMatchObject({ ok: true })
    expect(calls.decrypt).toBe(1)
    expect(calls.encrypt).toBe(0)
    expect(calls.sign).toBe(0)
  })

  test('a token kept before sealing costs one seal, once, and nothing after', async () => {
    const h = await store()
    h.db.run(`UPDATE mailbox SET refresh_token = 'refresh-token-1'`)
    const room = new Mailroom({
      store: h.inbox,
      vault: h.vault,
      google: h.google,
      now: () => new Date(h.now()),
      scheduleAlarm: () => {},
      topicName: 'projects/p/topics/t',
    })
    reset()
    for (let i = 0; i < 4; i += 1) expect(await room.calendarAccess('tessa@northfield.example')).toMatchObject({ ok: true })
    expect(calls.encrypt).toBe(1)
    // The first call used the token as it was (nothing to open); the next three open the sealed one once.
    expect(calls.decrypt).toBe(1)
  })
})
