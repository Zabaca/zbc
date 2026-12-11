// A connected chat's door on the space: one path per declared chat, where a machine, and only that chat's bridge, is let in.
//
// A bridge (a program of the install's own, on a machine of its own, that holds an outside chat service's login) copies one account's rooms and messages into Meet at `space.northfield.example/agent/<path>/api/...`
// (`connectedChats[].path` in the company declaration) with a service token made for THAT chat. The path is behind an Access application of its own per chat (the `space-chat-<id>-access` instance) that admits that
// token and no person, so the assertion on these requests is for ITS audience (`CF_ACCESS_AUD_CHAT_<ID>`), not the space's, not Claude's, not another bridge's and not another chat's. The Worker answers the path
// before its person check (app.ts), and this file is the sibling of clients-door.ts: it is not forwarded to a router, it is answered over Meet's part:
//
//   - the assertion must verify for that chat's application's audience and be a SERVICE TOKEN whose client id is the one this Worker was deployed with for that chat (`CHAT_ACCESS_CLIENT_ID_<ID>`). A person's, however
//     genuine, is refused here, and a token is refused everywhere else on the host (whoIsAsking, app.ts, still admits people only). Every other door's token, and every other chat's, is for another audience and so
//     another application: an assertion minted for either does not verify here, and a verified one whose client id is not this chat's is a 403 as well;
//   - what it can do is what `ChatDoorFace` offers (packages/workspace/src/chats.ts) for the ONE chat the path names, and nothing else of Meet's: five POST calls of JSON (push, events, work, outcomes, status; the wire is
//     packages/meet/docs/chat-wire.md) and the bridge's one held socket (GET `/api/socket`, which only says "ask now"). Meet decides every rule (a wrong shape is a 422 naming the field, another account 409, a paused
//     chat 423 with nothing stored); this file carries the request in and the answer out. A body over `CHAT_BODY_MAX` is a 413, not JSON a 400.
//
// A chat the declaration does not name, or whose switch is off, has no door: its path is nobody's and falls through to the person check, which refuses a token as everywhere else.
//
// Why a machine other than Claude's and the bridges' is allowed through the space: packages/workspace/docs/adr/0002, amended for it.

import {
  CHAT_BODY_MAX,
  CHAT_CALLS,
  type ChatDoorFace,
  chatEnvNames,
  connectedChatRoute,
  type Http,
  identify,
  type Install,
  type LiveBinding,
  MACHINE_SOCKET_PATH,
  openMachineSocket,
  refusalStatus,
} from '@space/workspace'

const NO_STORE = { 'cache-control': 'no-store' }
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE })

/** The Worker's variables a chat's door reads are named from the chat's id (`chatEnvNames`), so they are read by name: `env` is the Worker's whole environment. */
const varOf = (env: object, name: string): string => {
  const v = (env as Record<string, unknown>)[name]
  return typeof v === 'string' ? v : ''
}

/**
 * The answer for a request on a connected chat's door, or null for a request that is not on one (the person check then goes on as always).
 *
 * 401 for no assertion or one that does not verify for that chat's audience; 403 for a verified one that is not a service token or is not this chat's; 404 for a path under the door that is not one of its calls;
 * 405 for a known call with another method; 413 and 400 for a body that is too large or not JSON; 426 for the socket path without an upgrade; 503 while Meet is absent or cannot be reached (the bridge repeats the call: a push
 * repeated stores nothing twice). Nothing is told that the refusals differ in why (`detail` goes to the Worker's tail only).
 */
export async function chatAnswer(
  req: Request,
  env: object,
  deps: { fetch: Http; now(): number; install: Install },
  face?: ChatDoorFace,
): Promise<Response | null> {
  const url = new URL(req.url)
  const route = connectedChatRoute(deps.install, url.pathname)
  if (!route.on) return null
  const chat = route.chat.id
  const names = chatEnvNames(chat)
  const out = await identify(deps.install, req.headers, { fetch: deps.fetch, aud: varOf(env, names.aud), now: deps.now() }, { allowServiceTokens: true })
  if (!out.ok) {
    console.warn(`chat door ${chat} refused (${out.refusal}): ${out.detail}`)
    return refusalStatus(out.refusal) === 401 ? refuse(401, 'Unauthorized') : refuse(403, 'Forbidden')
  }
  if (out.identity.kind !== 'service') {
    console.warn(`chat door ${chat} refused: a person, where only the token may come`)
    return refuse(403, 'Forbidden')
  }
  const tokenId = varOf(env, names.clientId).trim().toLowerCase()
  if (tokenId === '' || out.identity.commonName !== tokenId) {
    console.warn(`chat door ${chat} refused: a service token that is not the door’s`)
    return refuse(403, 'Forbidden')
  }
  if (route.forward === null) return refuse(404, 'Not found')
  if (!face) return refuse(503, 'Chat is not connected to the space')

  const method = req.method.toUpperCase()
  if (route.forward === MACHINE_SOCKET_PATH) {
    if (method !== 'GET') return refuse(405, 'Method not allowed')
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return refuse(426, 'A socket upgrade is needed.')
    if (!face.admits(chat)) return refuse(404, 'Not found')
    const live = (env as { LIVE?: LiveBinding }).LIVE
    if (!live) return refuse(503, 'Live updates are not connected to the space.')
    return openMachineSocket(live, `chat:${chat}`, req.url)
  }

  const call = route.forward.slice('/api/'.length)
  if (!(CHAT_CALLS as readonly string[]).includes(call)) return refuse(404, 'Not found')
  if (method !== 'POST') return refuse(405, 'Method not allowed')
  if (Number(req.headers.get('content-length') ?? 0) > CHAT_BODY_MAX) return refuse(413, 'Too large')
  const text = await req.text()
  if (text.length > CHAT_BODY_MAX) return refuse(413, 'Too large')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return refuse(400, 'Send a JSON body.')
  }
  try {
    const answered = await face.call(chat, call, body)
    return Response.json(answered.body, { status: answered.status, headers: NO_STORE })
  } catch (error) {
    // A fault on the hop to Meet's store: not an answer. The bridge repeats the call, which stores nothing twice.
    console.error(`chat door ${chat} failed`, error instanceof Error ? error.message : String(error))
    return refuse(503, 'Chat could not answer that. Try again.')
  }
}
