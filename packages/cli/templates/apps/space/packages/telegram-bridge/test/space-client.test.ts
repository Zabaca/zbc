import { describe, expect, test } from 'bun:test'
import { readConfig } from '../src/config'
import { Permanent, Retryable, spaceClient } from '../src/space'

/** The real space client over a fake `fetch`: the door's two headers on every call, the four paths, and which failures are worth waiting out. */

const BASE = 'https://space.northfield.example/agent/telegram'
const ID = 'bridge-id.access'
const SECRET = 'bridge-secret-value'

function client(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const seen: { url: string; init: RequestInit }[] = []
  const c = spaceClient({
    base: `${BASE}/`,
    clientId: ID,
    clientSecret: SECRET,
    fetch: async (url, init) => {
      seen.push({ url, init })
      return answer(url, init)
    },
  })
  return { c, seen }
}

const push = { account: { id: '7000000001' }, chats: [], messages: [] }

describe('the calls', () => {
  test('each goes to its own path of the bridge’s door, by POST, with the token in Access’s two headers and the body as JSON', async () => {
    const { c, seen } = client(() => Response.json({ stored: 0, repeated: 0, skipped: 0, edited: 0, deleted: 0, unknown: 0, position: null, owed: [] }))
    await c.push(push)
    await c.events({ account: { id: '7000000001' }, edits: [], deletions: [] })
    await c.work('7000000001')
    await c.work('7000000001', true)
    await c.status('7000000001', 'signed-out', 'AUTH_KEY_UNREGISTERED')
    await c.outcomes('7000000001', [{ kind: 'read', chatId: '2001', upTo: 3, ok: true }])
    expect(seen.map((s) => s.url)).toEqual([`${BASE}/api/push`, `${BASE}/api/events`, `${BASE}/api/work`, `${BASE}/api/work`, `${BASE}/api/status`, `${BASE}/api/outcomes`])
    for (const { init } of seen) {
      expect(init.method).toBe('POST')
      expect(init.headers).toMatchObject({ 'cf-access-client-id': ID, 'cf-access-client-secret': SECRET, 'content-type': 'application/json' })
    }
    expect(JSON.parse(seen[3]?.init.body as string)).toEqual({ account: { id: '7000000001' }, media: true, videoMax: 50 * 1024 * 1024, pictures: true, newest: true })
    expect(JSON.parse(seen[2]?.init.body as string)).toEqual({ account: { id: '7000000001' }, media: true, videoMax: 50 * 1024 * 1024, pictures: true })
    expect(JSON.parse(seen[4]?.init.body as string)).toEqual({ account: { id: '7000000001' }, state: 'signed-out', reason: 'AUTH_KEY_UNREGISTERED' })
    expect(JSON.parse(seen[5]?.init.body as string)).toEqual({ account: { id: '7000000001' }, outcomes: [{ kind: 'read', chatId: '2001', upTo: 3, ok: true }] })
  })

  test('the media call is a POST of the file’s bytes, with the account, chat and message in the query and the same two headers', async () => {
    const { c, seen } = client(() => Response.json({ kept: true, size: 3 }))
    const bytes = new Uint8Array([7, 8, 9])
    expect(await c.media('7000000001', '-1001234567', 42, bytes)).toEqual({ kept: true, size: 3 })
    expect(seen[0]?.url).toBe(`${BASE}/api/media?account=7000000001&chat=-1001234567&id=42`)
    expect(seen[0]?.init.method).toBe('POST')
    expect(seen[0]?.init.headers).toMatchObject({ 'cf-access-client-id': ID, 'cf-access-client-secret': SECRET, 'content-type': 'application/octet-stream' })
    expect(seen[0]?.init.body).toBe(bytes)
  })

  test('the picture call is a POST with the account, the send and its random id in the query and the two headers; the answer is the picture’s bytes', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const { c, seen } = client(() => new Response(bytes as unknown as ConstructorParameters<typeof Response>[0], { headers: { 'content-type': 'image/png' } }))
    expect(await c.picture('7000000001', 'm-1', '4611686018427387000')).toEqual({ ok: true, bytes })
    expect(seen[0]?.url).toBe(`${BASE}/api/picture?account=7000000001&message=m-1&random=4611686018427387000`)
    expect(seen[0]?.init.method).toBe('POST')
    expect(seen[0]?.init.headers).toMatchObject({ 'cf-access-client-id': ID, 'cf-access-client-secret': SECRET })
  })

  test('a send the space no longer offers (404 or 409) is "not offered", not an error; a space that does not answer is worth waiting out; a refusal that is the bridge’s own bug is permanent', async () => {
    for (const status of [404, 409]) {
      const { c } = client(() => new Response('{"error":"not offering"}', { status }))
      expect(await c.picture('7000000001', 'm-1', '5')).toEqual({ ok: false })
    }
    for (const status of [500, 503, 408, 429, 401, 403]) {
      const { c } = client(() => new Response('x', { status }))
      await expect(c.picture('7000000001', 'm-1', '5'), String(status)).rejects.toBeInstanceOf(Retryable)
    }
    const { c: dropped } = client(() => Promise.reject(new TypeError('fetch failed')))
    await expect(dropped.picture('7000000001', 'm-1', '5')).rejects.toBeInstanceOf(Retryable)
    const { c: bug } = client(() => new Response('bad query', { status: 422 }))
    await expect(bug.picture('7000000001', 'm-1', '5')).rejects.toBeInstanceOf(Permanent)
  })

  test('the answer is what the space said', async () => {
    const { c } = client(() => Response.json({ stored: 3, repeated: 1, skipped: 0 }))
    expect(await c.push(push)).toEqual({ stored: 3, repeated: 1, skipped: 0 })
  })
})

describe('what a failure is', () => {
  const fails = async (answer: () => Response | Promise<Response>, run: (c: ReturnType<typeof spaceClient>) => Promise<unknown> = (c) => c.push(push)) => {
    const { c } = client(answer)
    return run(c).then(
      () => null,
      (e: Error) => e,
    )
  }

  test('no answer, a timeout, a 5xx, a 429 and a 408 are worth waiting out', async () => {
    expect(await fails(() => Promise.reject(new TypeError('fetch failed')))).toBeInstanceOf(Retryable)
    expect(await fails(() => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })))).toMatchObject({ message: expect.stringContaining('no answer in time') })
    for (const status of [500, 502, 503, 429, 408]) expect(await fails(() => new Response('x', { status })), String(status)).toBeInstanceOf(Retryable)
  })

  test('a 401 or 403 (the token or Access) is worth waiting out too: fixing the other side clears it', async () => {
    for (const status of [401, 403]) expect(await fails(() => new Response('Forbidden', { status })), String(status)).toBeInstanceOf(Retryable)
  })

  test('an answer that is not JSON is waited out', async () => {
    expect(await fails(() => new Response('<html>', { status: 200 }))).toBeInstanceOf(Retryable)
  })

  test('a refusal the bridge cannot mend by asking again is permanent, with the status and the space’s words', async () => {
    for (const status of [400, 404, 409, 422]) {
      const e = await fails(() => Response.json({ error: 'chats[0].kind: "user" or "bot"' }, { status }))
      expect(e, String(status)).toBeInstanceOf(Permanent)
      expect((e as Permanent).status).toBe(status)
    }
  })

  test('an error names the call and the status, and never the token', async () => {
    const e = (await fails(() => new Response(`denied for ${ID}`, { status: 422 }))) as Error
    expect(e.message).toContain('push')
    expect(e.message).not.toContain(SECRET)
    const down = (await fails(() => Promise.reject(new Error(`connect failed ${SECRET}`)))) as Error
    expect(down.message).not.toContain(SECRET)
  })
})

describe('the door in the environment', () => {
  const env = { TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'h', TELEGRAM_SESSION: 's' }

  test('all three blank is no door: the bridge connects and pushes nothing', () => {
    expect(readConfig(env).door).toBeUndefined()
    expect(readConfig({ ...env, TELEGRAM_DOOR_URL: '', TELEGRAM_DOOR_CLIENT_ID: '', TELEGRAM_DOOR_CLIENT_SECRET: '' }).door).toBeUndefined()
  })

  test('all three set is a door', () => {
    expect(readConfig({ ...env, TELEGRAM_DOOR_URL: BASE, TELEGRAM_DOOR_CLIENT_ID: ID, TELEGRAM_DOOR_CLIENT_SECRET: SECRET }).door).toEqual({ base: BASE, clientId: ID, clientSecret: SECRET })
  })

  test('some set and some blank is refused by name, never by value', () => {
    expect(() => readConfig({ ...env, TELEGRAM_DOOR_URL: BASE })).toThrow('TELEGRAM_DOOR_CLIENT_ID is not set')
    expect(() => readConfig({ ...env, TELEGRAM_DOOR_URL: BASE, TELEGRAM_DOOR_CLIENT_ID: ID })).toThrow('TELEGRAM_DOOR_CLIENT_SECRET is not set')
    try {
      readConfig({ ...env, TELEGRAM_DOOR_URL: 'http://space.example', TELEGRAM_DOOR_CLIENT_ID: ID, TELEGRAM_DOOR_CLIENT_SECRET: SECRET })
    } catch (e) {
      expect((e as Error).message).toContain('https')
      expect((e as Error).message).not.toContain(SECRET)
    }
  })

  test('the work interval is whole milliseconds, at least a second', () => {
    expect(readConfig({ ...env, BRIDGE_WORK_MS: '5000' }).workEveryMs).toBe(5000)
    expect(() => readConfig({ ...env, BRIDGE_WORK_MS: '10' })).toThrow('BRIDGE_WORK_MS')
  })
})
