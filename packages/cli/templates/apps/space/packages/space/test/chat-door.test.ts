// A connected chat's door on the space (src/chat-door.ts; packages/workspace/docs/adr/0002, amended), driven with real requests through the real router and the REAL meet part over a real SQLite: only the chat's own
// token, for the chat's own application, on its own path, gets through; what it can do is what a bridge may do for its chat, and nothing else. Meet's own rules (who is on a room, history read, pausing) are
// proven in packages/meet/test/chats.test.ts; here is what travels the door and what is refused at it.
import { beforeEach, describe, expect, test } from 'bun:test'
import { type ChatDoorFace, createInstall, resetJwksCache } from '@space/workspace'
import { ChatsCore, invokeChats } from '@space/meet/src/chats'
import { invokePhone } from '@space/meet/src/phone'
import { invokeWorkspace } from '@space/meet/src/workspace'
import { harness as meetHarness } from '@space/meet/test/helpers'
import declaration from '../../workspace/northfield/workspace.json'
import { AUD, T0, team } from '../../workspace/test/helpers'
import { northfield } from '../../workspace/test/helpers'
import { createApp } from '../src/app'
import { createParts } from '../src/parts'
import { AGENT_AUD, CHAT_AUD, CHAT_TOKEN, CLIENTS_AUD, CLIENTS_TOKEN, FORMS_AUD, NORTHFIELD_TEAM, TEXTS_AUD, world } from './world'

const TEAM = 'northfield.cloudflareaccess.com'
const ORIGIN = 'https://space.northfield.example'
const DOOR = '/agent/chat-harbor'
const API = `${DOOR}/api`
const JSON_HEADERS = { 'content-type': 'application/json' }
const OWNER = 'tessa@northfield.example'
const DOCK_AUD = '6'.repeat(64)
const DOCK_TOKEN = 'dockchat456.access'

/** Two chats on one install: the door under test and a second, so a token of one is tried at the other. */
const TWO_CHATS = createInstall({
  ...declaration,
  connectedChats: [...declaration.connectedChats, { id: 'dock-chat', name: 'Dock Chat', person: OWNER, path: '/agent/chat-dock' }],
})

const rooms = [{ id: 'C1', kind: 'channel', name: 'general' }]
const message = (id: string, text = 'hello') => ({ roomId: 'C1', id, at: new Date().toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text })
const push = (over: Record<string, unknown> = {}) => ({ account: { id: 'A1' }, history: false, rooms, messages: [message('m1')], ...over })

beforeEach(() => resetJwksCache())

/** The Worker with meet's namespaces bound over the real cores, and the connected-chat door's variables set for two chats. */
async function inTheWorker(opts: { install?: ReturnType<typeof createInstall>; bound?: boolean; env?: Record<string, unknown>; live?: boolean } = {}) {
  const install = opts.install ?? TWO_CHATS
  const access = await team(TEAM)
  const m = await meetHarness({ devBypass: false, install })
  const nudged: string[] = []
  const chats = new ChatsCore(m.workspaceSql, () => install, m.workspaceCore.chatsDesk((c) => nudged.push(c)))
  const WORKSPACE = {
    idFromName: (n: string) => n,
    get: () => ({
      invoke: (method: string, args: unknown[]) => invokeWorkspace(m.workspaceCore, method, structuredClone(args)),
      invokePhone: (method: string, args: unknown[]) => invokePhone(m.phoneCore, method, structuredClone(args)),
      invokeChats: (method: string, args: unknown[]) => invokeChats(chats, method, structuredClone(args)),
    }),
  }
  const ROOMS = { idFromName: (n: string) => n, get: () => ({ invoke: () => ({ ok: false, status: 500, message: 'not used' }) }) }
  const sockets: Array<{ machine: string | null; upgrade: string | null; url: string }> = []
  const LIVE = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (r: Request) => {
        sockets.push({ machine: r.headers.get('x-live-machine'), upgrade: r.headers.get('upgrade'), url: r.url })
        return new Response('socket', { status: 200 })
      },
    }),
  }
  const deps = { fetch: access.fetch as never, now: () => T0, install }
  const app = createApp({ ...deps, parts: createParts(deps) })
  const env = {
    ASSETS: { fetch: async () => new Response('page', { headers: { 'content-type': 'text/html' } }) } as unknown as Fetcher,
    CF_ACCESS_AUD: AUD,
    EMAIL: { send: async () => ({}) },
    CF_ACCESS_AUD_CHAT_HARBOR_CHAT: CHAT_AUD,
    CHAT_ACCESS_CLIENT_ID_HARBOR_CHAT: CHAT_TOKEN,
    CF_ACCESS_AUD_CHAT_DOCK_CHAT: DOCK_AUD,
    CHAT_ACCESS_CLIENT_ID_DOCK_CHAT: DOCK_TOKEN,
    ...(opts.bound === false ? {} : { WORKSPACE, ROOMS }),
    ...(opts.live === false ? {} : { LIVE }),
    ...opts.env,
  }
  const call = (path: string, init: RequestInit & { jwt?: string; cookieJwt?: string } = {}) => {
    const headers = new Headers(init.headers)
    if (init.jwt) headers.set('cf-access-jwt-assertion', init.jwt)
    if (init.cookieJwt) headers.set('cookie', `CF_Authorization=${init.cookieJwt}`)
    return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), env as never)
  }
  const harborToken = () => access.sign({ common_name: CHAT_TOKEN, aud: [CHAT_AUD] })
  const dockToken = () => access.sign({ common_name: DOCK_TOKEN, aud: [DOCK_AUD] })
  const post = async (call_: string, body: unknown, jwt?: string, path = API) =>
    call(`${path}/${call_}`, { method: 'POST', jwt: jwt ?? (await harborToken()), headers: JSON_HEADERS, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const exp = () => Math.floor(Date.now() / 1000) + 3600
  const asPerson = (email: string) => access.sign({ email }, { exp: exp() })
  const count = (q: string) => (m.workspaceSql.all<{ n: number }>(q)[0] as { n: number }).n
  const messages = () => count('SELECT COUNT(*) AS n FROM messages WHERE ext_id IS NOT NULL')
  return { call, post, harborToken, dockToken, asPerson, access, env, m, chats, nudged, sockets, messages, count }
}

describe('the chat’s door on the space', () => {
  test('a push with the chat’s own token stores in the space, and the same push again stores nothing more', async () => {
    const w = await inTheWorker()
    const first = await w.post('push', push())
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(await first.json()).toEqual({ stored: 1, repeated: 0, skipped: 0 })
    expect(w.messages()).toBe(1)
    expect(await (await w.post('push', push())).json()).toEqual({ stored: 0, repeated: 1, skipped: 0 })
    expect(w.messages()).toBe(1)
  })

  test('work, events, outcomes and status answer too, and the heartbeat shows on the person’s card', async () => {
    const w = await inTheWorker()
    expect(await (await w.post('work', { account: { id: 'A1' }, sends: true })).json()).toEqual({ paused: false, owed: [] })
    await w.post('push', push())
    expect(await (await w.post('events', { account: { id: 'A1' }, edits: [{ roomId: 'C1', id: 'm1', text: 'fixed', at: new Date().toISOString() }], deletions: [] })).json()).toEqual({ edited: 1, deleted: 0, unknown: 0 })
    expect(await (await w.post('status', { account: { id: 'A1' }, state: 'live' })).json()).toEqual({ state: 'live' })
    expect(await (await w.post('outcomes', { account: { id: 'A1' }, outcomes: [] })).json()).toEqual({ settled: 0, unknown: 0 })
    const card = await w.call('/api/meet/chats', { jwt: await w.asPerson(OWNER) })
    const cards = ((await card.json()) as { value: Array<{ id: string }> }).value
    expect(cards.map((c) => c.id)).toEqual(['harbor-chat', 'dock-chat'])
    expect(cards[0]).toMatchObject({ name: 'Harbor Chat', state: 'live', rooms: 1, messages: 1, paused: false, mayPause: true })
    expect(cards[1]).toMatchObject({ state: 'waiting', rooms: 0, messages: 0 })
  })

  test('a body of the wrong shape is a 422 naming the field; one that is not JSON is a 400; one over the limit is a 413; nothing is stored', async () => {
    const w = await inTheWorker()
    const bad = await w.post('push', push({ messages: [{ ...message('m1'), at: 'soon' }] }))
    expect(bad.status).toBe(422)
    expect(((await bad.json()) as { error: string }).error).toContain('messages[0].at')
    expect((await w.post('push', '{not json')).status).toBe(400)
    const big = await w.call(`${API}/push`, { method: 'POST', jwt: await w.harborToken(), headers: { ...JSON_HEADERS, 'content-length': '5000000' }, body: '{}' })
    expect(big.status).toBe(413)
    expect(w.messages()).toBe(0)
  })

  test('a call that names another account than the chat listens as is a 409 and stores nothing', async () => {
    const w = await inTheWorker()
    await w.post('push', push())
    const other = await w.post('push', push({ account: { id: 'A2' }, messages: [message('m2')] }))
    expect(other.status).toBe(409)
    expect(w.messages()).toBe(1)
  })

  test('paused from Settings: the bridge is told 423 and nothing is stored, until it is turned back on, and only the listening person can press it', async () => {
    const w = await inTheWorker()
    await w.post('push', push())
    const press = (jwt: string, paused: boolean) => w.call('/api/meet/chat-pause', { method: 'POST', jwt, headers: { origin: ORIGIN, ...JSON_HEADERS }, body: JSON.stringify({ chat: 'harbor-chat', paused }) })
    const done = await press(await w.asPerson(OWNER), true)
    expect(await done.json()).toMatchObject({ result: 'ok', value: { paused: true, state: 'paused' } })
    expect(w.nudged).toEqual(['harbor-chat'])
    const held = await w.post('push', push({ messages: [message('m2')] }))
    expect(held.status).toBe(423)
    expect(w.messages()).toBe(1)
    expect(await (await w.post('work', { account: { id: 'A1' } })).json()).toMatchObject({ paused: true })
    await press(await w.asPerson(OWNER), false)
    expect((await w.post('push', push({ messages: [message('m2')] }))).status).toBe(200)
    expect(w.messages()).toBe(2)
  })

  test('what was pushed is nowhere in Meet for anyone: no conversation, no message, no change of it', async () => {
    const w = await inTheWorker()
    await w.post('push', push())
    const list = await (await w.call('/api/meet/conversations', { jwt: await w.asPerson(OWNER) })).text()
    expect(list).not.toContain('general')
    expect(list).not.toContain('hello')
  })

  test('only the paths and methods of the door: anything else under it is a 404 or a 405 and goes nowhere', async () => {
    const w = await inTheWorker()
    const jwt = await w.harborToken()
    for (const [method, path, status] of [
      ['GET', DOOR, 404],
      ['GET', `${DOOR}/`, 404],
      ['GET', `${DOOR}/index.html`, 404],
      ['GET', `${API}`, 404],
      ['POST', `${API}/other`, 404],
      ['POST', `${API}/push/extra`, 404],
      ['GET', `${API}/push`, 405],
      ['PUT', `${API}/push`, 405],
      ['DELETE', `${API}/work`, 405],
      ['POST', `${API}/socket`, 405],
    ] as const) {
      const res = await w.call(path, { method, jwt, headers: JSON_HEADERS, body: method === 'GET' ? undefined : '{}' })
      expect([method, path, res.status]).toEqual([method, path, status])
    }
    expect(w.messages()).toBe(0)
  })

  test('the door is case-blind as Access is, and a path that climbs out of it by dot segments or encoding is not the door', async () => {
    const w = await inTheWorker()
    const jwt = await w.harborToken()
    expect((await w.call('/AGENT/Chat-Harbor/api/work', { method: 'POST', jwt, headers: JSON_HEADERS, body: JSON.stringify({ account: { id: 'A1' } }) })).status).toBe(200)
    for (const path of [`${DOOR}/../../api/me`, `${DOOR}/%2e%2e/%2e%2e/api/me`, '/agent%2Fchat-harbor/api/work']) {
      const res = await w.call(path, { method: 'POST', jwt, headers: JSON_HEADERS, body: '{}' })
      expect([path, [401, 403, 404].includes(res.status)]).toEqual([path, true])
    }
  })
})

describe('whose token gets through', () => {
  test('a person’s sign-in is refused on the door, whatever application it was minted for, and so are no assertion, a forged one and the cookie alone', async () => {
    const w = await inTheWorker()
    for (const jwt of [await w.asPerson(OWNER), await w.access.sign({ email: OWNER, aud: [CHAT_AUD] }), await w.access.sign({ email: OWNER, aud: [FORMS_AUD] })]) {
      const res = await w.post('push', push(), jwt)
      expect([401, 403]).toContain(res.status)
    }
    // A token and a person at once.
    expect((await w.post('push', push(), await w.access.sign({ email: OWNER, common_name: CHAT_TOKEN, aud: [CHAT_AUD] }))).status).toBe(403)
    expect((await w.call(`${API}/push`, { method: 'POST', body: JSON.stringify(push()) })).status).toBe(401)
    expect((await w.call(`${API}/push`, { method: 'POST', jwt: 'not-a-jwt', body: JSON.stringify(push()) })).status).toBe(401)
    expect((await w.call(`${API}/push`, { method: 'POST', cookieJwt: await w.harborToken(), body: JSON.stringify(push()) })).status).toBe(401)
    expect(w.messages()).toBe(0)
  })

  test('another chat’s token is not this chat’s: for its own application it is a stranger here (401), and with this chat’s audience it is a 403', async () => {
    const w = await inTheWorker()
    expect((await w.post('push', push(), await w.dockToken())).status).toBe(401)
    expect((await w.post('push', push(), await w.access.sign({ common_name: DOCK_TOKEN, aud: [CHAT_AUD] }))).status).toBe(403)
    // And this chat's token on the other chat's door.
    expect((await w.post('push', push(), await w.harborToken(), '/agent/chat-dock/api')).status).toBe(401)
    expect((await w.post('push', push(), await w.access.sign({ common_name: CHAT_TOKEN, aud: [DOCK_AUD] }), '/agent/chat-dock/api')).status).toBe(403)
    // Its own door works for its own token, into its own chat.
    expect((await w.post('work', { account: { id: 'D1' } }, await w.dockToken(), '/agent/chat-dock/api')).status).toBe(200)
    expect(w.count(`SELECT COUNT(*) AS n FROM chat_state`)).toBe(1)
    expect(w.count(`SELECT COUNT(*) AS n FROM chat_state WHERE chat_id = 'dock-chat'`)).toBe(1)
    expect(w.messages()).toBe(0)
  })

  test('a token that verifies for the door’s application but is not the door’s token is refused, and so is every token while the door’s token id is not set', async () => {
    const w = await inTheWorker()
    expect((await w.post('push', push(), await w.access.sign({ common_name: 'someone-else.access', aud: [CHAT_AUD] }))).status).toBe(403)
    for (const id of [undefined, '']) {
      const own = await inTheWorker({ env: { CHAT_ACCESS_CLIENT_ID_HARBOR_CHAT: id } })
      expect([String(id), (await own.post('push', push())).status]).toEqual([String(id), 403])
    }
  })

  test('the door’s token id is compared trimmed and lowercased, as the other machine doors compare theirs', async () => {
    const w = await inTheWorker({ env: { CHAT_ACCESS_CLIENT_ID_HARBOR_CHAT: `  ${CHAT_TOKEN.toUpperCase()}\n` } })
    expect((await w.post('push', push())).status).toBe(200)
    expect((await w.post('push', push(), await w.access.sign({ common_name: 'someone-else.access', aud: [CHAT_AUD] }))).status).toBe(403)
  })

  test('an unset or malformed audience refuses the token itself', async () => {
    for (const aud of [undefined, '', 'placeholder', CHAT_AUD.slice(1)]) {
      const own = await inTheWorker({ env: { CF_ACCESS_AUD_CHAT_HARBOR_CHAT: aud } })
      expect([String(aud), (await own.post('push', push())).status]).toEqual([String(aud), 401])
    }
  })

  test('the chat’s token is refused everywhere else on the host, however genuine its assertion', async () => {
    const w = await inTheWorker()
    const jwt = await w.harborToken()
    const spaceJwt = await w.access.sign({ common_name: CHAT_TOKEN })
    for (const path of ['/', '/today', '/api/me', '/api/meet/chats', '/api/meet/conversations', '/forms/api/clients', '/agent', '/agent/', '/agent/inbox/api/queue', '/agent/clients/api/clients', '/agent/other/api/push', '/agent/chat-harborx/api/push', '/x/agent/chat-harbor/api/push']) {
      for (const assertion of [jwt, spaceJwt]) {
        const res = await w.call(path, { jwt: assertion })
        expect([path, res.status === 401 || res.status === 403 || res.status === 404]).toEqual([path, true])
        expect(res.status === 200).toBe(false)
      }
    }
    expect(w.messages()).toBe(0)
  })
})

describe('the other machines against this door', () => {
  const z = northfield()
  test('Claude’s, the bridges’ and the Clients door’s tokens are for other applications: an assertion minted for any of them does not verify on a chat’s door', async () => {
    const w = await world(z, NORTHFIELD_TEAM, {})
    const seen: Array<[string, string]> = []
    for (const [name, jwt] of [
      ['claude', await w.signInAgent()],
      ['telegram', await w.signInBridge()],
      ['texts', await w.signInTexts()],
      ['clients', await w.signInClients()],
      ['leads', await w.signInLeads()],
      ['reads', await w.signInReads()],
    ] as const) {
      const res = await w.call(`${API}/push`, { method: 'POST', jwt, headers: JSON_HEADERS, body: '{}' })
      seen.push([name, String(res.status)])
    }
    expect(seen).toEqual([['claude', '401'], ['telegram', '401'], ['texts', '401'], ['clients', '401'], ['leads', '401'], ['reads', '401']])
    // The chat's token on each of the others' doors.
    for (const path of ['/agent/inbox/api/queue', '/agent/telegram/api/push', '/agent/texts/api/work', '/agent/clients/api/clients', '/agent/leads/api/lead', '/agent/reads/api/clients']) {
      const res = await w.call(path, { method: 'POST', jwt: await w.signInChat(), headers: JSON_HEADERS, body: '{}' })
      expect([path, [401, 403, 404].includes(res.status)]).toEqual([path, true])
    }
    expect(w.handedToClaude).toEqual([])
    expect(w.handedToBridge).toEqual([])
    expect(w.handedToTexts).toEqual([])
    // The audiences of the other doors are not this one's, and neither are the space's own.
    for (const aud of [AGENT_AUD, TEXTS_AUD, CLIENTS_AUD, FORMS_AUD, AUD]) {
      const res = await w.call(`${API}/push`, { method: 'POST', jwt: await w.signInChat({ common_name: CHAT_TOKEN }, aud), headers: JSON_HEADERS, body: '{}' })
      expect([aud.slice(0, 2), res.status]).toEqual([aud.slice(0, 2), 401])
    }
    expect(CLIENTS_TOKEN).not.toBe(CHAT_TOKEN)
  })
})

describe('a door that is not there', () => {
  test('a chat the install does not declare, and an install whose switch is off, have no such path: the token is a stranger to the host', async () => {
    const lane = (await import('../../workspace/test/helpers')).lane()
    const own = await world(lane, 'brightwater.cloudflareaccess.com', {})
    const res = await own.call(`${API}/push`, { method: 'POST', jwt: await own.signInChat(), headers: JSON_HEADERS, body: '{}' })
    expect([401, 403]).toContain(res.status)
    const off = await inTheWorker({ install: createInstall({ ...declaration, connectedChats: undefined, switches: { ...declaration.switches, connectedChats: false } }) })
    const gone = await off.post('push', push())
    expect([401, 403]).toContain(gone.status)
    expect(off.messages()).toBe(0)
  })

  test('where meet’s stores are not bound the token gets a 503 and nothing else', async () => {
    const w = await inTheWorker({ bound: false })
    expect((await w.post('push', push())).status).toBe(503)
  })

  test('a fault on the hop to meet’s store is a 503 the bridge repeats, never an answer', async () => {
    const face: ChatDoorFace = {
      admits: () => true,
      call: async () => {
        throw new Error('the object was reset')
      },
    }
    const w = await world(northfield(), NORTHFIELD_TEAM, { parts: { chatDoor: face } })
    const res = await w.call(`${API}/push`, { method: 'POST', jwt: await w.signInChat(), headers: JSON_HEADERS, body: JSON.stringify(push()) })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Chat could not answer that. Try again.' })
  })
})

describe('the bridge’s held socket', () => {
  test('is handed to the live object as that chat’s machine, only with the chat’s token and an upgrade', async () => {
    const w = await inTheWorker()
    const get = async (jwt: string | undefined, upgrade = true) =>
      w.call(`${API}/socket`, { jwt, headers: upgrade ? { upgrade: 'websocket' } : {} })
    expect((await get(await w.harborToken(), false)).status).toBe(426)
    expect((await get(undefined)).status).toBe(401)
    expect((await get(await w.dockToken())).status).toBe(401)
    expect((await get(await w.asPerson(OWNER))).status).toBe(401)
    expect(w.sockets).toEqual([])
    expect((await get(await w.harborToken())).status).toBe(200)
    expect(w.sockets).toEqual([{ machine: 'chat:harbor-chat', upgrade: 'websocket', url: `${ORIGIN}${API}/socket` }])
    // The other chat's socket is its own machine.
    const dock = await w.call('/agent/chat-dock/api/socket', { jwt: await w.dockToken(), headers: { upgrade: 'websocket' } })
    expect(dock.status).toBe(200)
    expect(w.sockets[1]?.machine).toBe('chat:dock-chat')
  })

  test('with no live object bound the bridge is told 503 and asks on its own', async () => {
    const w = await inTheWorker({ live: false })
    expect((await w.call(`${API}/socket`, { jwt: await w.harborToken(), headers: { upgrade: 'websocket' } })).status).toBe(503)
  })
})
