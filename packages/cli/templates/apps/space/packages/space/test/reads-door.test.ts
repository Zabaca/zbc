// The reads door on the space (src/reads-door.ts), driven with real requests through the real router: only the door's service token, for the door's application, on its two paths, with GET, gets through; what it
// reaches is the sent log and the Clients list and nothing else; and the token is refused everywhere else on the host. What the two reads hold is proven where they are made (packages/inbox/test/sent-log.test.ts,
// packages/clients/test/faces.test.ts); here is what travels the door and what is refused at it.
import { beforeEach, describe, expect, test } from 'bun:test'
import type { SentLogQuery } from '@space/inbox/src/store/sent-log'
import { answered, CLIENTS_FOR_WAREHOUSE_METHODS, refused } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import { parseSentLogQuery } from '../src/reads-door'
import { AGENT_AUD, CLIENTS_AUD, CLIENTS_TOKEN, LEADS_AUD, LEADS_TOKEN, NORTHFIELD_TEAM, READS_AUD, READS_TOKEN, world } from './world'

const LOG = '/agent/reads/api/sent-log'
const CLIENTS = '/agent/reads/api/clients'

const SENDS = { sends: [{ id: 7, at: '2026-12-01T17:03:11.482Z', channel: 'mail', scheduled: false, firstInChat: true }], more: false }
const CLIENT_LIST = { source: null, clients: [] }

describe('the reads door on the space', () => {
  let w: Awaited<ReturnType<typeof world>>
  let asked: SentLogQuery[]
  let readClients: number
  beforeEach(async () => {
    asked = []
    readClients = 0
    w = await world(northfield(), NORTHFIELD_TEAM, {
      parts: {
        readsDoor: {
          sentLog: async (query) => {
            asked.push(query)
            return answered(SENDS)
          },
          clients: {
            read: async () => {
              readClients += 1
              return answered(CLIENT_LIST)
            },
          },
        },
      },
    })
  })
  const get = async (path: string, jwt?: string, init: RequestInit = {}) => w.call(path, { method: 'GET', jwt: jwt ?? (await w.signInReads()), ...init })

  test('the sent log is the part’s answer under `value`, with the query it was asked with, and is not stored by anyone on the way', async () => {
    const res = await get(`${LOG}?since=2026-12-01T00:00:00Z&limit=50`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ value: SENDS })
    expect(asked).toEqual([{ since: '2026-12-01T00:00:00.000Z', limit: 50 }])
  })

  test('with no parameters the log is read from the first send, a thousand at a time', async () => {
    expect((await get(LOG)).status).toBe(200)
    expect(asked).toEqual([{ since: null, limit: 1000 }])
  })

  test('the Clients list is the part’s whole answer under `value`', async () => {
    const res = await get(CLIENTS)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ value: CLIENT_LIST })
    expect(readClients).toBe(1)
  })

  test('a parameter that is not one, or one given twice, is a 400 and reads nothing', async () => {
    for (const bad of ['?since=yesterday', '?since=2026-12-01', '?limit=0', '?limit=5001', '?limit=ten', '?limit=1&limit=2', '?conversation=1', '?since=2026-13-45T00:00:00Z']) {
      const res = await get(`${LOG}${bad}`)
      expect([bad, res.status]).toEqual([bad, 400])
    }
    expect((await get(`${CLIENTS}?number=1`)).status).toBe(400)
    expect(asked).toEqual([])
    expect(readClients).toBe(0)
  })

  test('the door has two calls: another path under it is a 404 (a draft, a message, one Client, the Clients’ write paths included), another method a 405', async () => {
    for (const path of ['/agent/reads', '/agent/reads/', '/agent/reads/api', '/agent/reads/api/drafts', '/agent/reads/api/messages', '/agent/reads/api/clients/1001', '/agent/reads/api/clients/1001/gone', '/agent/reads/api/sent-log/1', '/agent/reads/index.html']) {
      const res = await get(path)
      expect([path, res.status]).toEqual([path, 404])
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of [LOG, CLIENTS]) {
        const res = await w.call(path, { method, jwt: await w.signInReads(), body: '{"clients":[]}' })
        expect([method, path, res.status]).toEqual([method, path, 405])
        expect(res.headers.get('allow')).toBe('GET')
      }
    }
    expect(asked).toEqual([])
    expect(readClients).toBe(0)
  })

  test('no assertion, another door’s token, a person, or a token that is not the door’s is refused before anything is read', async () => {
    expect((await w.call(LOG, { method: 'GET' })).status).toBe(401)
    expect((await get(LOG, await w.signInClients({ common_name: CLIENTS_TOKEN }, CLIENTS_AUD))).status).toBe(401)
    expect((await get(LOG, await w.signInLeads({ common_name: LEADS_TOKEN }, LEADS_AUD))).status).toBe(401)
    expect((await get(LOG, await w.signInAgent())).status).toBe(401)
    expect((await get(LOG, await w.signInReads({ email: 'tessa@northfield.example' }))).status).toBe(403)
    expect((await get(LOG, await w.signIn('tessa@northfield.example'))).status).toBe(401)
    expect((await get(CLIENTS, await w.signInReads({ common_name: 'someone-else.access' }))).status).toBe(403)
    expect(asked).toEqual([])
    expect(readClients).toBe(0)
  })

  test('where the door’s token id is not set no token is let in', async () => {
    const bare = await world(northfield(), NORTHFIELD_TEAM, { READS_ACCESS_CLIENT_ID: '', parts: { readsDoor: { sentLog: async () => answered(SENDS) } } })
    expect((await bare.call(LOG, { method: 'GET', jwt: await bare.signInReads() })).status).toBe(403)
  })

  test('a part that refuses is the door’s answer with its reason, and a part that is not bound is a 503', async () => {
    const refusing = await world(northfield(), NORTHFIELD_TEAM, { parts: { readsDoor: { sentLog: async () => refused('limit', 'Not now.') } } })
    const res = await refusing.call(`${LOG}`, { method: 'GET', jwt: await refusing.signInReads() })
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ reason: 'limit' })
    // The Clients are not bound in this world: the log answers and the Clients say so.
    expect((await refusing.call(CLIENTS, { method: 'GET', jwt: await refusing.signInReads() })).status).toBe(503)
    const none = await world(northfield(), NORTHFIELD_TEAM, {})
    expect((await none.call(LOG, { method: 'GET', jwt: await none.signInReads() })).status).toBe(503)
  })

  test('a part that fails is a 500 with its sentence and nothing of the fault', async () => {
    const broken = await world(northfield(), NORTHFIELD_TEAM, { parts: { readsDoor: { sentLog: async () => ({ ok: false, kind: 'failed', reason: 'broken', message: 'The sent log could not be read.' }) } } })
    const res = await broken.call(LOG, { method: 'GET', jwt: await broken.signInReads() })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'The sent log could not be read.', reason: 'broken' })
  })
})

describe('the reads token is refused everywhere else on the host', () => {
  test('on every other door and on the space’s own paths: the page, its API, the mail, the drafts, the Clients’ API', async () => {
    const w = await world(northfield(), NORTHFIELD_TEAM, { parts: { readsDoor: { sentLog: async () => answered(SENDS) } } })
    const jwt = await w.signInReads()
    const paths = [
      ['GET', '/agent/clients/api/clients'],
      ['PUT', '/agent/clients/api/clients'],
      ['POST', '/agent/leads/api/leads'],
      ['GET', '/agent/inbox/api/drafts'],
      ['GET', '/agent/telegram/api/work'],
      ['GET', '/agent/texts/api/work'],
      ['GET', '/'],
      ['GET', '/api/me'],
      ['GET', '/api/inbox/conversations'],
      ['GET', '/api/drafts'],
      ['GET', '/api/clients'],
      ['POST', '/api/clients'],
    ] as const
    for (const [method, path] of paths) {
      const res = await w.call(path, { method, jwt, ...(method === 'GET' ? {} : { body: '{}', headers: { 'content-type': 'application/json' } }) })
      expect([method, path, res.status >= 401 && res.status <= 403]).toEqual([method, path, true])
    }
    expect(w.handedToClaude).toEqual([])
    expect(w.handedToBridge).toEqual([])
    expect(w.handedToTexts).toEqual([])
    expect(w.forwarded).toEqual([])
    void AGENT_AUD
  })

  test('and the other doors’ tokens are refused on the reads door’s paths, and the Clients door’s own list stays the source’s', async () => {
    const w = await world(northfield(), NORTHFIELD_TEAM, { parts: { readsDoor: { sentLog: async () => answered(SENDS), clients: { read: async () => answered(CLIENT_LIST) } } } })
    for (const jwt of [await w.signInClients(), await w.signInLeads(), await w.signInAgent(), await w.signInBridge(), await w.signInTexts()]) {
      for (const path of [LOG, CLIENTS]) expect((await w.call(path, { method: 'GET', jwt })).status).toBeGreaterThanOrEqual(401)
    }
  })
})

describe('the Clients face the door reaches', () => {
  test('is the contract’s one method', () => {
    expect(CLIENTS_FOR_WAREHOUSE_METHODS).toEqual(['read'])
  })
})

describe('a sent log query’s shape', () => {
  test('is a moment in UTC written back the way the store writes its own times, and a count from 1 to 5000', () => {
    expect(parseSentLogQuery(new URLSearchParams('since=2026-12-01T00:00:00Z&limit=5000'))).toEqual({ ok: true, value: { since: '2026-12-01T00:00:00.000Z', limit: 5000 } })
    expect(parseSentLogQuery(new URLSearchParams('since=2026-12-01T00:00:00.5Z'))).toEqual({ ok: true, value: { since: '2026-12-01T00:00:00.500Z', limit: 1000 } })
    expect(parseSentLogQuery(new URLSearchParams(''))).toEqual({ ok: true, value: { since: null, limit: 1000 } })
    expect(parseSentLogQuery(new URLSearchParams('since=2026-12-01T00:00:00%2B02:00')).ok).toBe(false)
  })
})
