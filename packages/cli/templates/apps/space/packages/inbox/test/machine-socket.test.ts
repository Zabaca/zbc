import { describe, expect, test } from 'bun:test'
import { LIVE_NAME, MACHINE_TOPICS_HEADER, MEET_TOPIC } from '@space/workspace'
import { AGENT, BRIDGE, harness, TEXTS_BRIDGE } from '../test-support/harness'

/**
 * A bridge's socket (the space's ADR 0019, amended): each bridge opens ONE WebSocket on its own door at `/api/socket`, behind the same Access application and the same token as its calls. The space checked the token
 * once; the inbox's router admits the bridge's token by its id as for every call, and hands the upgrade to the company's live object with the bridge's name, which is all the object trusts it for (when the socket ends
 * is the object's own: a fixed hour, not the token's assertion, which for a service token is minted per request and ends seconds later). Driven through the real routers; the live object is a recorder (a real socket pair exists only in the Workers runtime, and that a bridge's real socket gets through the real gate is the hand test).
 */

/** A live namespace that records what the router hands it, and answers as the runtime answers a socket it has accepted would, with a plain 200 (a Response cannot be made with status 101 outside the runtime). */
function liveRecorder() {
  const names: string[] = []
  const handed: { url: string; headers: Record<string, string> }[] = []
  const ns = {
    idFromName: (name: string) => {
      names.push(name)
      return name
    },
    get: () => ({
      fetch: async (request: Request) => {
        handed.push({ url: request.url, headers: Object.fromEntries(request.headers) })
        return new Response('accepted', { status: 200 })
      },
    }),
  }
  return { ns, names, handed }
}

const UPGRADE = { upgrade: 'websocket' }
const DOORS = [
  { name: 'telegram', token: BRIDGE, call: (h: ReturnType<typeof harness>) => h.bridge.bind(h) },
  { name: 'texts', token: TEXTS_BRIDGE, call: (h: ReturnType<typeof harness>) => h.texts.bind(h) },
] as const

for (const door of DOORS) {
  describe(`the ${door.name} bridge's socket`, () => {
    test('the bridge’s token, asking for an upgrade, is handed to the one live object as that bridge, whether its assertion ends in an hour or in 5 seconds, and no end is handed with it', async () => {
      for (const expiresIn of [3600, 5]) {
        const h = harness()
        const live = liveRecorder()
        h.env.LIVE = live.ns
        const res = await door.call(h)(door.token, '/api/socket', undefined, {
          method: 'GET',
          headers: UPGRADE,
          expiresIn,
        })
        expect(res.status, `exp in ${expiresIn} s`).toBe(200)
        expect(live.names).toEqual([LIVE_NAME])
        expect(live.handed).toHaveLength(1)
        const handed = live.handed[0] as { url: string; headers: Record<string, string> }
        expect(handed.headers['x-live-machine']).toBe(door.name)
        expect(handed.headers.upgrade).toBe('websocket')
        // When the socket ends is the object's to say (a fixed hour from opening), never the token's assertion's: nothing about an end is sent.
        expect(handed.headers['x-live-ends']).toBeUndefined()
      }
    })

    test('what a caller sends cannot name the bridge or an end: the headers are the door’s alone, and a page’s header is not carried', async () => {
      const h = harness()
      const live = liveRecorder()
      h.env.LIVE = live.ns
      await door.call(h)(door.token, '/api/socket', undefined, {
        method: 'GET',
        headers: {
          ...UPGRADE,
          'x-live-machine': door.name === 'telegram' ? 'texts' : 'telegram',
          'x-live-ends': '99999999999999',
          'x-live-person': 'tessa@northfield.example',
          cookie: 'a=b',
        },
      })
      const handed = live.handed[0] as { headers: Record<string, string> }
      expect(handed.headers['x-live-machine']).toBe(door.name)
      expect(handed.headers['x-live-person']).toBeUndefined()
      expect(handed.headers['x-live-ends']).toBeUndefined()
      expect(handed.headers.cookie).toBeUndefined()
    })

    test('a request that is not an upgrade is a 426 and a write to the path is not served', async () => {
      const h = harness()
      const live = liveRecorder()
      h.env.LIVE = live.ns
      expect((await door.call(h)(door.token, '/api/socket', undefined, { method: 'GET' })).status).toBe(426)
      for (const method of ['POST', 'PUT', 'DELETE'])
        expect((await door.call(h)(door.token, '/api/socket', {}, { method, headers: UPGRADE })).status, method).toBe(
          404,
        )
      expect(live.handed).toEqual([])
    })

    test('with no live object bound the socket is a 503, and the bridge falls back to asking', async () => {
      const h = harness()
      h.env.LIVE = undefined
      expect(
        (await door.call(h)(door.token, '/api/socket', undefined, { method: 'GET', headers: UPGRADE })).status,
      ).toBe(503)
    })

    test('the other bridge’s token, Claude’s, a person and no token are refused, and nothing reaches the object', async () => {
      const h = harness()
      const live = liveRecorder()
      h.env.LIVE = live.ns
      const other = door.name === 'telegram' ? TEXTS_BRIDGE : BRIDGE
      expect((await door.call(h)(AGENT, '/api/socket', undefined, { method: 'GET', headers: UPGRADE })).status).toBe(
        403,
      )
      expect((await door.call(h)(other, '/api/socket', undefined, { method: 'GET', headers: UPGRADE })).status).toBe(
        403,
      )
      expect(
        (
          await door.call(h)({ email: 'tessa@northfield.example' }, '/api/socket', undefined, {
            method: 'GET',
            headers: UPGRADE,
          })
        ).status,
      ).toBe(403)
      expect((await door.call(h)(null, '/api/socket', undefined, { method: 'GET', headers: UPGRADE })).status).toBe(401)
      expect(live.handed).toEqual([])
    })

    test('a socket path is nothing else: the same checks as every call, no cross-site request, and the seven calls are unchanged', async () => {
      const h = harness()
      const live = liveRecorder()
      h.env.LIVE = live.ns
      const cross = await door.call(h)(door.token, '/api/socket', undefined, {
        method: 'GET',
        headers: { ...UPGRADE, origin: 'https://evil.example' },
      })
      expect(cross.status).toBe(403)
      expect(
        (await door.call(h)(door.token, '/api/sockets', undefined, { method: 'GET', headers: UPGRADE })).status,
      ).toBe(404)
      expect(live.handed).toEqual([])
    })
  })
}

describe('Claude’s watcher socket (Claude’s door, `/api/socket`)', () => {
  const via = (h: ReturnType<typeof harness>) => h.request.bind(h)

  test('Claude’s token, asking for an upgrade, is handed to the one live object as Claude’s watcher, and no end, person or cookie is carried', async () => {
    const h = harness()
    const live = liveRecorder()
    h.env.LIVE = live.ns
    const res = await via(h)(AGENT, 'GET', '/api/socket', undefined, {
      ...UPGRADE,
      'x-live-machine': 'telegram',
      'x-live-ends': '99999999999999',
      'x-live-person': 'tessa@northfield.example',
      cookie: 'a=b',
    })
    expect(res.status).toBe(200)
    expect(live.names).toEqual([LIVE_NAME])
    expect(live.handed).toHaveLength(1)
    const handed = live.handed[0] as { headers: Record<string, string> }
    // What the caller sent cannot name another machine, a person or an end: the door's one header is the machine, and it is Claude's.
    expect(handed.headers['x-live-machine']).toBe('claude')
    expect(handed.headers.upgrade).toBe('websocket')
    expect(handed.headers['x-live-person']).toBeUndefined()
    expect(handed.headers['x-live-ends']).toBeUndefined()
    expect(handed.headers.cookie).toBeUndefined()
  })

  test('a watcher that asks for Meet (`?meet=1`) is handed on with the one topic, set by the door; one that does not, or asks for anything else, carries none', async () => {
    const h = harness()
    const live = liveRecorder()
    h.env.LIVE = live.ns
    // Nothing the caller sends can name a topic: only the query the door reads, and only the one value.
    expect((await via(h)(AGENT, 'GET', '/api/socket?meet=1', undefined, { ...UPGRADE, [MACHINE_TOPICS_HEADER]: 'mail' })).status).toBe(200)
    expect((await via(h)(AGENT, 'GET', '/api/socket', undefined, { ...UPGRADE, [MACHINE_TOPICS_HEADER]: MEET_TOPIC })).status).toBe(200)
    expect((await via(h)(AGENT, 'GET', '/api/socket?meet=yes', undefined, UPGRADE)).status).toBe(200)
    expect((await via(h)(AGENT, 'GET', '/api/socket?other=1', undefined, UPGRADE)).status).toBe(200)
    expect(live.handed.map((x) => x.headers[MACHINE_TOPICS_HEADER])).toEqual([MEET_TOPIC, undefined, undefined, undefined])
    for (const x of live.handed) expect(x.headers['x-live-machine']).toBe('claude')
  })

  test('a request that is not an upgrade is a 426, a write to the path is not served, and with no live object bound it is a 503 (the watcher asks on its own timer)', async () => {
    const h = harness()
    const live = liveRecorder()
    h.env.LIVE = live.ns
    expect((await via(h)(AGENT, 'GET', '/api/socket')).status).toBe(426)
    for (const method of ['POST', 'PUT', 'DELETE'])
      expect((await via(h)(AGENT, method, '/api/socket', {}, UPGRADE)).status, method).toBe(404)
    expect(live.handed).toEqual([])
    h.env.LIVE = undefined
    expect((await via(h)(AGENT, 'GET', '/api/socket', undefined, UPGRADE)).status).toBe(503)
  })

  test('only Claude’s token: a bridge’s token, a person and no token are refused, and nothing reaches the object', async () => {
    const h = harness()
    const live = liveRecorder()
    h.env.LIVE = live.ns
    expect((await via(h)(BRIDGE, 'GET', '/api/socket', undefined, UPGRADE)).status).toBe(403)
    expect((await via(h)(TEXTS_BRIDGE, 'GET', '/api/socket', undefined, UPGRADE)).status).toBe(403)
    expect((await via(h)({ email: 'tessa@northfield.example' }, 'GET', '/api/socket', undefined, UPGRADE)).status).toBe(403)
    expect((await via(h)(null, 'GET', '/api/socket', undefined, UPGRADE)).status).toBe(401)
    expect(live.handed).toEqual([])
  })

  test('the bridges’ doors do not serve Claude’s read, and Claude’s door does not serve the bridges’ calls', async () => {
    const h = harness()
    h.env.LIVE = liveRecorder().ns
    expect((await h.bridge(BRIDGE, '/api/changes', undefined, { method: 'GET' })).status).toBe(404)
    expect((await h.texts(TEXTS_BRIDGE, '/api/changes', undefined, { method: 'GET' })).status).toBe(404)
    for (const path of ['/api/push', '/api/work', '/api/outcomes']) expect((await via(h)(AGENT, 'POST', path, {})).status, path).toBe(404)
  })
})
