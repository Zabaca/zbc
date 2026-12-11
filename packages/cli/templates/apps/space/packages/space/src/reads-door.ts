// The reads door on the space: a machine path where a company's own warehouse, and only it, READS two things and nothing else.
//
// The same shape as the Clients door (clients-door.ts) and the leads door (leads-door.ts), held apart from both and from every other door: its own path (`readsDoor.path` in the company declaration), its own Access application
// (`space-reads-access`) that admits one service token and no person, so the assertion is for ITS audience (`CF_ACCESS_AUD_READS`) and the token is the one this Worker was deployed with (`READS_ACCESS_CLIENT_ID`). The Worker
// answers the path before its person check (app.ts). Two calls, both GET, and every other path or method is refused:
//
//   GET {door}/api/sent-log?since=<ISO UTC>&limit=<1..5000>   one entry per message the space sent: when, the channel, whether it went at a set time, whether it opened its chat. Never the words, an address, a name or an id of
//                                                              a person or a conversation (the inbox's `sentLog`: packages/inbox/src/store/sent-log.ts, merged with the connected chats' sends from meet's, channel `chat`: parts.ts `mergedSentLog`). Oldest first; `since` is inclusive, `more` says to read again.
//   GET {door}/api/clients                                     the whole Clients list: each Client's number, names, whether archived, its source and the source's id, when the source last spoke, and every field the source
//                                                              sends, by the name the source gave it (the Clients part's `ClientsForWarehouse`: packages/clients/src/warehouse.ts).
//
// What the token cannot do is not a rule of this file but of what it is handed: `ReadsDoorFace` has the sent log's one function and the Clients' one `read`, so there is nothing else to reach (no draft, no message, no write, no
// single Client, no operator method). The parts decide every rule; this file carries the request in and the answer out. Nothing is retried.

import type { SentLogPage, SentLogQuery } from '@space/inbox/src/store/sent-log'
import { type ClientsForWarehouse, type Http, identify, type Install, type RefusalReason, readsRoute, refusalStatus, type SpaceReply } from '@space/workspace'

/**
 * What the door reaches, in this Worker (`Parts.readsDoor`): the sent log (the inbox part's `sentLog`) and the Clients part's warehouse face. Each is absent where its part's store is not bound, and its call then says it is
 * not connected.
 */
export interface ReadsDoorFace {
  sentLog?: (query: SentLogQuery) => Promise<SpaceReply<SentLogPage>>
  clients?: ClientsForWarehouse
}

export interface ReadsDoorEnv {
  /** The audience of the Access application on the reads door's path (`space-reads-access`). Unset or malformed refuses everyone there. */
  CF_ACCESS_AUD_READS?: string
  /** The client id of the token the door admits (`space-reads-access`). Unset refuses everyone there. */
  READS_ACCESS_CLIENT_ID?: string
}

const NO_STORE = { 'cache-control': 'no-store' }
const refuse = (status: number, error: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => Response.json({ error, ...extra }, { status, headers: { ...NO_STORE, ...headers } })

const STATUS: Record<RefusalReason, number> = { 'not-signed-in': 401, 'not-admitted': 403, 'not-found': 404, 'bad-request': 400, conflict: 409, limit: 429 }

/** What a `since` looks like: a UTC moment, which is written back the way the store writes its own times so that the two compare as text. */
const SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const LIMIT = /^\d{1,4}$/

function answer<T>(r: SpaceReply<T>): Response {
  if (r.ok) return Response.json({ value: r.value }, { headers: NO_STORE })
  return r.kind === 'refused' ? refuse(STATUS[r.reason], r.message, { reason: r.reason }) : refuse(500, r.message, { reason: r.reason })
}

/** The sent log's query from the address's, or the sentence that refuses it. Only `since` and `limit` are asked, each once. */
export function parseSentLogQuery(params: URLSearchParams): { ok: true; value: SentLogQuery } | { ok: false; message: string } {
  for (const key of new Set(params.keys())) {
    if (key !== 'since' && key !== 'limit') return { ok: false, message: 'Ask with since and limit only.' }
    if (params.getAll(key).length > 1) return { ok: false, message: `Give ${key} once.` }
  }
  const since = params.get('since')
  if (since !== null && !(SINCE.test(since) && !Number.isNaN(Date.parse(since)))) return { ok: false, message: 'since is a UTC moment such as 2026-01-31T09:30:00Z.' }
  const limit = params.get('limit')
  if (limit !== null && !(LIMIT.test(limit) && Number(limit) >= 1 && Number(limit) <= 5000)) return { ok: false, message: 'limit is a whole number from 1 to 5000.' }
  return { ok: true, value: { since: since === null ? null : new Date(since).toISOString(), limit: limit === null ? 1000 : Number(limit) } }
}

async function dispatch(req: Request, forward: string, face: ReadsDoorFace): Promise<Response> {
  const url = new URL(req.url)
  if (forward !== '/api/sent-log' && forward !== '/api/clients') return refuse(404, 'Not found')
  if (req.method.toUpperCase() !== 'GET') return refuse(405, 'Method not allowed', {}, { allow: 'GET' })
  if (forward === '/api/clients') {
    if (url.search !== '') return refuse(400, 'The Clients list takes no parameters.', { reason: 'bad-request' })
    if (!face.clients) return refuse(503, 'The Clients are not connected to the space')
    return answer(await face.clients.read())
  }
  const query = parseSentLogQuery(url.searchParams)
  if (!query.ok) return refuse(400, query.message, { reason: 'bad-request' })
  if (!face.sentLog) return refuse(503, 'The inbox is not connected to the space')
  return answer(await face.sentLog(query.value))
}

/**
 * The answer for a request on the reads door, or null for a request that is not on it (the person check then goes on as always).
 *
 * 401 for no assertion or one that does not verify for the reads audience; 403 for a verified one that is not a service token (a person, a token and a person at once) or is not the door's token; 404 for a path under the
 * door that is not one of its two; 405 for another method on one; 400 for a parameter that is not one; 503 while the part behind the call is absent. Nothing is told that the refusals differ in why (`detail` goes to the
 * Worker's tail only).
 */
export async function readsAnswer(req: Request, env: ReadsDoorEnv, deps: { fetch: Http; now(): number; install: Install }, face?: ReadsDoorFace): Promise<Response | null> {
  const route = readsRoute(deps.install, new URL(req.url).pathname)
  if (!route.on) return null
  const out = await identify(deps.install, req.headers, { fetch: deps.fetch, aud: env.CF_ACCESS_AUD_READS ?? '', now: deps.now() }, { allowServiceTokens: true })
  if (!out.ok) {
    console.warn(`reads door refused (${out.refusal}): ${out.detail}`)
    return refusalStatus(out.refusal) === 401 ? refuse(401, 'Unauthorized') : refuse(403, 'Forbidden')
  }
  if (out.identity.kind !== 'service') {
    console.warn('reads door refused: a person, where only the token may come')
    return refuse(403, 'Forbidden')
  }
  if (env.READS_ACCESS_CLIENT_ID === undefined || env.READS_ACCESS_CLIENT_ID === '' || out.identity.commonName !== env.READS_ACCESS_CLIENT_ID) {
    console.warn('reads door refused: a service token that is not the door’s')
    return refuse(403, 'Forbidden')
  }
  if (route.forward === null) return refuse(404, 'Not found')
  if (!face) return refuse(503, 'The space is not connected to what this reads')
  try {
    return await dispatch(req, route.forward, face)
  } catch (error) {
    // The parts answer faults as data; this is a fault of the door itself. Nothing of it is shown.
    console.error('reads door failed', error)
    return refuse(500, 'That could not be read.')
  }
}
