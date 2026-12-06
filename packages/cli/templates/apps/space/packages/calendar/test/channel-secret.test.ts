import { describe, expect, test } from 'bun:test'
import { assertNoCredential } from '@space/workspace/credential-guard'
import { channelSecretHash } from '../src/sync'
import { harness, T0 } from '../test-support/harness'

/**
 * A PUSH CHANNEL'S SECRET IS KEPT AS ITS HASH, never as itself (a trace may keep what a statement binds: docs/install.md "What traces keep"). Google gets the secret when the channel is made and sends it back with every
 * notification; the store only has to recognise it. The calendar's fake Google WATCHES each secret it is given (@space/workspace/credential-guard), so every statement of every test of this package already fails if it
 * binds one; these tests say what is kept instead, that a notification is still recognised, and that a channel kept before the hash (the secret itself) is recognised and converted by binding only the hash.
 */

const Z = 'tessa@northfield.example'
const ZONE_EVENT = { id: 'z1', summary: 'Standup', start: new Date(T0 + 3_600_000).toISOString(), end: new Date(T0 + 7_200_000).toISOString() }

async function world() {
  const h = harness()
  h.connect(Z)
  h.google.addCalendar(Z, { id: Z, summary: 'Tessa', primary: true })
  h.google.setEvent(Z, Z, ZONE_EVENT)
  await h.work()
  return h
}

const kept = (h: Awaited<ReturnType<typeof world>>) => h.rows<{ id: string; token: string }>(`SELECT id, token FROM channel ORDER BY id`)

describe('a push channel’s secret', () => {
  test('is kept as its hash, and Google is given the secret itself', async () => {
    const h = await world()
    expect(h.google.channels.length).toBeGreaterThan(0)
    for (const channel of h.google.channels) {
      const row = kept(h).find((r) => r.id === channel.id)
      expect(row?.token).toBe(await channelSecretHash(channel.token))
      expect(row?.token.startsWith('h1:')).toBe(true)
      expect(row?.token).not.toContain(channel.token)
    }
  })

  test('is still recognised when Google sends it back, and only then', async () => {
    const h = await world()
    const n = h.google.notification(Z, Z) as Record<string, string>
    const ok = { channelId: n['x-goog-channel-id'] as string, token: n['x-goog-channel-token'] as string, resourceId: n['x-goog-resource-id'] as string, state: 'exists' }
    expect(await h.engine.receivePush(ok)).toBe(true)
    expect(await h.engine.receivePush({ ...ok, token: 'wrong-secret' })).toBe(false)
    // The hash itself is not the secret: sending what is kept is refused.
    const row = kept(h).find((r) => r.id === ok.channelId)
    expect(await h.engine.receivePush({ ...ok, token: row?.token ?? '' })).toBe(false)
  })

  test('is renewed by a new channel that is kept as a hash too', async () => {
    const h = await world()
    const before = h.google.channels.length
    h.clock.t += 6.5 * 24 * 3_600_000
    await h.work()
    expect(h.google.channels.length).toBeGreaterThan(before)
    for (const row of kept(h)) expect(row.token.startsWith('h1:')).toBe(true)
  })

  test('kept as itself before the hash is recognised, and converted by a write that binds only the hash and the id', async () => {
    const h = await world()
    const n = h.google.notification(Z, Z) as Record<string, string>
    const id = n['x-goog-channel-id'] as string
    const secret = n['x-goog-channel-token'] as string
    // The row as an install that has not yet taken this version has it (written straight to the database: the guard would refuse this statement, as it should).
    h.rows(`UPDATE channel SET token = '${secret}' WHERE id = '${id}'`)
    expect(kept(h).find((r) => r.id === id)?.token).toBe(secret)
    const ok = { channelId: id, token: secret, resourceId: n['x-goog-resource-id'] as string, state: 'exists' }
    expect(await h.engine.receivePush({ ...ok, token: 'wrong-secret' })).toBe(false)
    expect(kept(h).find((r) => r.id === id)?.token).toBe(secret)
    // The notification is accepted, and from then on the row holds the hash (the guard sees the conversion's statement: it binds no secret).
    expect(await h.engine.receivePush(ok)).toBe(true)
    expect(kept(h).find((r) => r.id === id)?.token).toBe(await channelSecretHash(secret))
    expect(await h.engine.receivePush(ok)).toBe(true)
    expect(kept(h).find((r) => r.id === id)?.token).toBe(await channelSecretHash(secret))
  })

  test('the guard is live: a statement that binds a secret fails', async () => {
    const h = await world()
    const channel = h.google.channels[0]
    expect(() => assertNoCredential('UPDATE channel SET token = ?2 WHERE id = ?1', ['c', channel?.token ?? ''])).toThrow('a push channel secret')
  })
})
