import { describe, expect, test } from 'bun:test'
import { sendLive } from '@space/workspace'
import { RESTORE_PREFIX, Restores } from '../src/restore'
import { FakeBucket } from '../test-support/fake-bucket'

/**
 * `Restores.announce`, which runs at every start of the object: it tells the open pages that mail moved only where a restore took effect, and keeps the key of the restore it has told in the object's key-value storage.
 * The key is kept AFTER the tell has been delivered, so a tell the live object did not take is made again at the next start and not lost. The tell here is the real `sendLive` over a live object that answers or refuses,
 * because the real `tellLive` never throws and a test tell that throws would prove nothing about it.
 */

const message = { part: 'mail', people: ['tessa@northfield.example'] } as const
const takes = (events: string[], ms = 0) => ({
  idFromName: (n: string) => n,
  get: () => ({
    tell: async () => {
      events.push('tell:asked')
      await new Promise((r) => setTimeout(r, ms))
      events.push('tell:answered')
    },
    openPeople: () => [],
  }),
})
const refuses = (events: string[]) => ({
  idFromName: (n: string) => n,
  get: () => ({
    tell: async () => {
      events.push('tell:asked')
      throw new Error('the live object is down')
    },
    openPeople: () => [],
  }),
})

function rig(over: { bucket?: FakeBucket | null; listFails?: boolean } = {}) {
  const bucket = over.bucket === undefined ? new FakeBucket() : over.bucket
  if (bucket && over.listFails) bucket.failList = true
  const kv = new Map<string, unknown>()
  const events: string[] = []
  const restores = new Restores({
    storage: {
      currentBookmark: async () => 'b',
      bookmarkForTime: async () => 'b',
      armRestore: async () => 'b',
      get: async (key) => kv.get(key),
      put: async (key, value) => {
        events.push(`put:${key}`)
        kv.set(key, value)
      },
      delete: async (key) => {
        events.push(`delete:${key}`)
        return kv.delete(key)
      },
      restart: () => {},
    },
    exclusive: (fn) => fn(),
    bucket,
    now: () => new Date('2026-12-05T12:00:00.000Z'),
    newToken: () => 'token',
    owner: { email: 'tessa@northfield.example', name: 'Tessa' } as never,
  })
  const record = (at: string) =>
    void bucket?.objects.set(`${RESTORE_PREFIX}${at}-restored-abc.json`, {
      bytes: new TextEncoder().encode('{}').buffer as ArrayBuffer,
      metadata: {},
    })
  /** A tell that is taken at once. */
  const told = async (): Promise<boolean> => {
    events.push('tell')
    return true
  }
  return { restores, kv, events, record, told }
}

describe('a restore is told, then remembered', () => {
  test('the key is kept only once the live object has answered', async () => {
    const r = rig()
    r.record('2026-12-05T10:00:00.000Z')
    await r.restores.announce(() => sendLive(takes(r.events, 20), message))
    expect(r.events).toEqual(['tell:asked', 'tell:answered', 'put:restore:told'])
  })

  test('a live object that refuses is not remembered, so the next start tells again; once it takes it, it is kept and not told twice', async () => {
    const quiet = console.warn
    console.warn = () => {}
    const r = rig()
    r.record('2026-12-05T10:00:00.000Z')
    try {
      await r.restores.announce(() => sendLive(refuses(r.events), message))
    } finally {
      console.warn = quiet
    }
    expect(r.kv.has('restore:told')).toBe(false)
    expect(r.events).toEqual(['tell:asked'])
    r.events.length = 0
    await r.restores.announce(() => sendLive(takes(r.events), message))
    expect(r.events).toEqual(['tell:asked', 'tell:answered', 'put:restore:told'])
    r.events.length = 0
    await r.restores.announce(() => sendLive(takes(r.events), message))
    expect(r.events).toEqual([])
  })

  test('nothing to tell: no record, no bucket, or the record already told', async () => {
    const none = rig()
    await none.restores.announce(none.told)
    const noBucket = rig({ bucket: null })
    await noBucket.restores.announce(noBucket.told)
    const told = rig()
    told.record('2026-12-05T10:00:00.000Z')
    await told.restores.announce(async () => true)
    told.events.length = 0
    await told.restores.announce(told.told)
    expect([none.events, noBucket.events, told.events]).toEqual([[], [], []])
  })

  test('a bucket that cannot be listed tells, and keeps nothing', async () => {
    const r = rig({ listFails: true })
    await r.restores.announce(r.told)
    expect(r.events).toEqual(['tell'])
  })
})
