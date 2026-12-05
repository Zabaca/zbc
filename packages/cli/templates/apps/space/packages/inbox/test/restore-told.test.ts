import { describe, expect, test } from 'bun:test'
import { RESTORE_PREFIX, Restores } from '../src/restore'
import { FakeBucket } from '../test-support/fake-bucket'

/**
 * `Restores.announce`, which runs at every start of the object: it tells the open pages that mail moved only where a restore took effect, and keeps the key of the restore it has told in the object's key-value storage.
 * The key is kept AFTER the tell, so a tell that could not be sent is made again at the next start and not lost.
 */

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
  const tell = () => void events.push('tell')
  return { restores, kv, events, record, tell }
}

describe('a restore is told, then remembered', () => {
  test('the tell is made first and the key kept after it', async () => {
    const r = rig()
    r.record('2026-12-05T10:00:00.000Z')
    await r.restores.announce(r.tell)
    expect(r.events).toEqual(['tell', 'put:restore:told'])
  })

  test('a tell that fails is not remembered, so the next start makes it again', async () => {
    const r = rig()
    r.record('2026-12-05T10:00:00.000Z')
    await r.restores.announce(() => {
      throw new Error('the live object could not be reached')
    })
    expect(r.kv.has('restore:told')).toBe(false)
    await r.restores.announce(r.tell)
    expect(r.events).toEqual(['tell', 'put:restore:told'])
    await r.restores.announce(r.tell)
    expect(r.events).toEqual(['tell', 'put:restore:told'])
  })

  test('nothing to tell: no record, no bucket, or the record already told', async () => {
    const none = rig()
    await none.restores.announce(none.tell)
    const noBucket = rig({ bucket: null })
    await noBucket.restores.announce(noBucket.tell)
    const told = rig()
    told.record('2026-12-05T10:00:00.000Z')
    await told.restores.announce(told.tell)
    told.events.length = 0
    await told.restores.announce(told.tell)
    expect([none.events, noBucket.events, told.events]).toEqual([[], [], []])
  })

  test('a bucket that cannot be listed tells, and keeps nothing', async () => {
    const r = rig({ listFails: true })
    await r.restores.announce(r.tell)
    expect(r.events).toEqual(['tell'])
  })
})
