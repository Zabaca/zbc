/**
 * What a connected chat's bridge and meet say to each other: the one contract, owned by meet. A bridge (a program of the install's own, on a machine of its own, that holds an outside chat service's login) restates
 * it in its own language, and a test of the install's holds the two to one parser. Zero dependencies and no I/O, so a Worker bundles it and a bridge's tests drive it. The prose version, with an example of every call, is
 * `docs/chat-wire.md`; this file is the source of truth where they differ.
 *
 * Nothing here names a service. A service's rooms are `channel`, `group` or `direct`; its people are `person`, `bot` or `service`; a message may answer another (a thread, one level) and may have been edited or deleted. A second
 * service is a second declared chat and a second bridge speaking this wire, with no change to the space.
 *
 * ── THE CALLS ─────────────────────────────────────────────────────────────
 * A chat's door serves five calls of JSON, each a POST to `<door>/api/<name>`, and one held socket (`GET <door>/api/socket`, which only ever says "ask now"):
 *
 *   push      rooms and messages the bridge read (a first copy, a catch-up) or heard live. `history: true` marks a copy of the past: stored read, and it writes one change per room, none per message
 *   events    edits and deletions the service reported, and rooms that changed
 *   work      the heartbeat: whether the chat is paused, the newest message held per room (for a catch-up) and the sends the space owes the bridge
 *   outcomes  what became of a send it was offered
 *   status    what the bridge says of itself: live, catching up, signed out, the service unreachable
 *
 * ── A MESSAGE IS UNTRUSTED INPUT ──────────────────────────────────────────
 * Every string is something a stranger wrote. The parser bounds every size, checks every shape and keeps only the fields below (a field it does not know is dropped, not refused, so a newer bridge may send more than meet reads yet;
 * a wrong shape is refused whole with the field named). A name is a label and never an identity, so a bad one is mended and cut, not refused.
 */

/**
 * The most one call may carry. THE BYTE CAP IS THE BOUND a body must be under, `body`: the door reads at most that many bytes (413 beyond), and the counts below are each call's maxima on top of it, not promises that a body
 * of that many full-sized items fits (500 messages of 40,000 characters is about 20 MB). A bridge sends a first copy and a catch-up in many pushes, oldest first, each cut so its JSON is under `body`; the packages/workspace
 * `CHAT_BODY_MAX` is the same number and a test holds the two equal.
 */
export const CHAT_LIMITS = {
  roomsPerPush: 200,
  messagesPerPush: 500,
  /** A message's words, in characters. A send is shorter (`CHAT_SEND_MAX`). */
  text: 40_000,
  name: 200,
  members: 256,
  link: 500,
  eventsPerCall: 500,
  idsPerDeletion: 100,
  /** Sends offered by one work request. */
  sendsPerWork: 5,
  outcomesPerCall: 100,
  /** The rooms a work request may answer `newest` for: every room held, up to this many. */
  newestRooms: 5_000,
  reason: 120,
  body: 2_000_000,
} as const

/** The most a send may carry, in characters. */
export const CHAT_SEND_MAX = 4_000

/** A send's repeat key: a UUID, lower case. Made once with the claim. */
export const CHAT_SEND_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** How long a bridge may go without a work request before the card shows it silent: five minutes. */
export const CHAT_SILENT_AFTER_MS = 5 * 60_000
/** The heartbeat is recorded at most this often, so a work request every few seconds is not a write each. */
export const CHAT_CHECKIN_EVERY_MS = 60_000

export const CHAT_ROOM_KINDS = ['channel', 'group', 'direct'] as const
export type ChatRoomKind = (typeof CHAT_ROOM_KINDS)[number]

export const CHAT_AUTHOR_KINDS = ['person', 'bot', 'service'] as const
export type ChatAuthorKind = (typeof CHAT_AUTHOR_KINDS)[number]

/** What the bridge says of itself. `service-unreachable` is the outside service not answering the bridge, with `since`. */
export const CHAT_STATES = ['live', 'catching-up', 'signed-out', 'service-unreachable'] as const
export type ChatState = (typeof CHAT_STATES)[number]

export interface ChatMember {
  id: string
  name: string
}

/**
 * A room at the service. `private` is the service's own word and is shown, never used for who sees the room in the space (Meet's Private and Open decide that). `left` says the bridge's person left it (ISO). `link` is where it
 * opens at the service, https only. `members` are the others in it, as the service lists them.
 */
export interface ChatRoom {
  id: string
  kind: ChatRoomKind
  name: string
  private?: boolean
  link?: string
  members?: ChatMember[]
  left?: string
}

export interface ChatAuthor {
  id: string
  name: string
  kind: ChatAuthorKind
  /** From another organisation than the account's. */
  external?: boolean
}

/** A file, carried as a label only in this build: its kind and, when the service gives one, its name. */
export interface ChatFile {
  kind: string
  name?: string
}

export interface ChatMessage {
  roomId: string
  id: string
  /** When it was sent (ISO). */
  at: string
  author: ChatAuthor
  /** Plain text, mentions written by the bridge as @Name. */
  text: string
  /** The first message of the thread this one answers; a reply to a reply names the thread's first. */
  threadOf?: string
  /** A reply the service also shows in the room. */
  alsoInRoom?: boolean
  /** When it was last edited (ISO). */
  editedAt?: string
  file?: ChatFile
  /** Only on the account's own message that was a send the space offered: the send's key. */
  key?: string
}

export interface ChatPush {
  account: { id: string }
  /** A copy of the past: stored read and writing one change per room. Anything that may be news is pushed without it. */
  history: boolean
  rooms: ChatRoom[]
  messages: ChatMessage[]
}

export interface ChatEdit {
  roomId: string
  id: string
  text: string
  at: string
}

export interface ChatDeletion {
  roomId: string
  ids: string[]
  at: string
}

export interface ChatEvents {
  account: { id: string }
  edits: ChatEdit[]
  deletions: ChatDeletion[]
  rooms?: ChatRoom[]
}

export interface ChatWorkRequest {
  account: { id: string }
  /** The bridge makes the sends it is offered. Without it none is ever offered. */
  sends?: boolean
  /** Also answer the newest message held per room: what a reconnect's catch-up starts from. */
  newest?: boolean
}

export interface ChatNewest {
  id: string
  at: string
}

/** A send the space owes the bridge: offered once, never again. */
export interface ChatOwedSend {
  kind: 'send'
  /** The space's own id for the send, which the outcome names. */
  id: string
  key: string
  roomId: string
  threadOf?: string
  text: string
}

export interface ChatWork {
  paused: boolean
  newest?: Record<string, ChatNewest>
  owed: ChatOwedSend[]
}

export type ChatOutcome =
  | { kind: 'send'; id: string; key: string; ok: true; messageId: string; at: string }
  | { kind: 'send'; id: string; key: string; ok: false; reason: string }

export interface ChatOutcomes {
  account: { id: string }
  outcomes: ChatOutcome[]
}

export interface ChatStatusReport {
  account: { id: string }
  state: ChatState
  /** When the state began (ISO); required for `service-unreachable`. */
  since?: string
  /** A short code for why, never a message's words. */
  reason?: string
}

export interface ChatPushResult {
  stored: number
  /** Messages the space already held (a push repeated after a timeout). */
  repeated: number
  /** Messages whose room the push did not describe, or that named a room that was left. */
  skipped: number
}

export interface ChatEventsResult {
  edited: number
  deleted: number
  /** Edits and deletions that named a message or room the space does not hold. */
  unknown: number
}

export interface ChatOutcomesResult {
  settled: number
  unknown: number
}

// ─── the parser ────────────────────────────────────────────────────────

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const bad = <T>(error: string): Parsed<T> => ({ ok: false, error })

/** An id of the bridge's own (the account, a room, a message, a person): letters, digits and `. _ = ~ -`, never a colon, so a key made of two is one unambiguous key. */
export const CHAT_ID = /^[A-Za-z0-9._=~-]{1,100}$/
const isId = (v: unknown): v is string => typeof v === 'string' && CHAT_ID.test(v)

const isIso = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(v) && !Number.isNaN(Date.parse(v))

/** An ISO time as milliseconds since the epoch, the one spelling the store keeps. */
export const ms = (v: string): number => Date.parse(v)

// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the mending of them.
const CONTROL_RUN = /[\u0000-\u001f\u007f‪-‮⁦-⁩]+/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the check that refuses them.
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/

/** A name as the service gives it: control characters become spaces, the white space is collapsed, the name is cut. Only something that is not text at all is refused. */
function nameOf(v: unknown, where: string): Parsed<string> {
  if (typeof v !== 'string') return bad(`${where}: text`)
  return { ok: true, value: v.replace(CONTROL_RUN, ' ').replace(/ {2,}/g, ' ').trim().slice(0, CHAT_LIMITS.name) }
}

function account(v: unknown): Parsed<{ id: string }> {
  if (!isObj(v) || !isId(v.id)) return bad('account.id: the bridge’s own id for the account it listens as (letters, digits and . _ = ~ -)')
  return { ok: true, value: { id: v.id } }
}

function room(v: unknown, where: string): Parsed<ChatRoom> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (!isId(v.id)) return bad(`${where}.id: the bridge’s room id`)
  if (typeof v.kind !== 'string' || !(CHAT_ROOM_KINDS as readonly string[]).includes(v.kind)) return bad(`${where}.kind: ${CHAT_ROOM_KINDS.map((k) => `"${k}"`).join(', ')}`)
  const name = nameOf(v.name ?? '', `${where}.name`)
  if (!name.ok) return name
  if (v.private !== undefined && typeof v.private !== 'boolean') return bad(`${where}.private: true or false`)
  let link: string | undefined
  if (v.link !== undefined) {
    if (typeof v.link !== 'string' || v.link.length > CHAT_LIMITS.link || !/^https:\/\/[^\s]+$/.test(v.link) || !NO_CONTROL.test(v.link)) return bad(`${where}.link: an https address, at most ${CHAT_LIMITS.link} characters`)
    link = v.link
  }
  let members: ChatMember[] | undefined
  if (v.members !== undefined) {
    if (!Array.isArray(v.members) || v.members.length > CHAT_LIMITS.members) return bad(`${where}.members: a list of at most ${CHAT_LIMITS.members}`)
    members = []
    for (const [i, m] of v.members.entries()) {
      if (!isObj(m) || !isId(m.id)) return bad(`${where}.members[${i}].id: the bridge’s id for the person`)
      const n = nameOf(m.name ?? '', `${where}.members[${i}].name`)
      if (!n.ok) return n
      members.push({ id: m.id, name: n.value })
    }
  }
  if (v.left !== undefined && !isIso(v.left)) return bad(`${where}.left: an ISO time with a zone`)
  return {
    ok: true,
    value: {
      id: v.id,
      kind: v.kind as ChatRoomKind,
      name: name.value,
      ...(v.private !== undefined && { private: v.private as boolean }),
      ...(link !== undefined && { link }),
      ...(members !== undefined && { members }),
      ...(v.left !== undefined && { left: v.left as string }),
    },
  }
}

function author(v: unknown, where: string): Parsed<ChatAuthor> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (!isId(v.id)) return bad(`${where}.id: the bridge’s id for the author`)
  if (typeof v.kind !== 'string' || !(CHAT_AUTHOR_KINDS as readonly string[]).includes(v.kind)) return bad(`${where}.kind: ${CHAT_AUTHOR_KINDS.map((k) => `"${k}"`).join(', ')}`)
  const name = nameOf(v.name ?? '', `${where}.name`)
  if (!name.ok) return name
  if (v.external !== undefined && typeof v.external !== 'boolean') return bad(`${where}.external: true or false`)
  return { ok: true, value: { id: v.id, name: name.value, kind: v.kind as ChatAuthorKind, ...(v.external !== undefined && { external: v.external as boolean }) } }
}

/** The words of a message: text, at most `CHAT_LIMITS.text` characters, and the characters a person typed kept (newlines and tabs), with the others that break a line or reverse a reader's text removed. */
function wordsOf(v: unknown, where: string, max: number): Parsed<string> {
  if (typeof v !== 'string') return bad(`${where}: text`)
  if (v.length > max) return bad(`${where}: at most ${max.toLocaleString('en-US')} characters`)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters themselves are what is being removed
  return { ok: true, value: v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '') }
}

function message(v: unknown, where: string): Parsed<ChatMessage> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (!isId(v.roomId)) return bad(`${where}.roomId: the bridge’s room id`)
  if (!isId(v.id)) return bad(`${where}.id: the bridge’s message id`)
  if (!isIso(v.at)) return bad(`${where}.at: an ISO time with a zone, such as 2026-01-05T17:03:09Z`)
  const who = author(v.author, `${where}.author`)
  if (!who.ok) return who
  const text = wordsOf(v.text ?? '', `${where}.text`, CHAT_LIMITS.text)
  if (!text.ok) return text
  if (v.threadOf !== undefined && !isId(v.threadOf)) return bad(`${where}.threadOf: the id of the first message of the thread`)
  if (v.alsoInRoom !== undefined && typeof v.alsoInRoom !== 'boolean') return bad(`${where}.alsoInRoom: true or false`)
  if (v.editedAt !== undefined && !isIso(v.editedAt)) return bad(`${where}.editedAt: an ISO time with a zone`)
  let file: ChatFile | undefined
  if (v.file !== undefined) {
    if (!isObj(v.file) || typeof v.file.kind !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(v.file.kind)) return bad(`${where}.file.kind: a short word such as "photo"`)
    const n = v.file.name === undefined ? undefined : nameOf(v.file.name, `${where}.file.name`)
    if (n && !n.ok) return n
    file = { kind: v.file.kind, ...(n && n.value !== '' && { name: n.value }) }
  }
  // A key is the repeat key of a send the space offered; a value that is not that shape is dropped, not refused.
  const key = typeof v.key === 'string' && CHAT_SEND_KEY.test(v.key) ? v.key : undefined
  return {
    ok: true,
    value: {
      roomId: v.roomId,
      id: v.id,
      at: v.at,
      author: who.value,
      text: text.value,
      ...(v.threadOf !== undefined && { threadOf: v.threadOf as string }),
      ...(v.alsoInRoom !== undefined && { alsoInRoom: v.alsoInRoom as boolean }),
      ...(v.editedAt !== undefined && { editedAt: v.editedAt as string }),
      ...(file && { file }),
      ...(key !== undefined && { key }),
    },
  }
}

const list = <T>(v: unknown, where: string, max: number, one: (x: unknown, w: string) => Parsed<T>): Parsed<T[]> => {
  if (!Array.isArray(v)) return bad(`${where}: a list`)
  if (v.length > max) return bad(`${where}: at most ${max}`)
  const out: T[] = []
  for (const [i, x] of v.entries()) {
    const p = one(x, `${where}[${i}]`)
    if (!p.ok) return p
    out.push(p.value)
  }
  return { ok: true, value: out }
}

/** `push`: at most 200 rooms and 500 messages, every message's room described in the same push. */
export function parsePush(v: unknown): Parsed<ChatPush> {
  if (!isObj(v)) return bad('the body: a JSON object')
  const a = account(v.account)
  if (!a.ok) return a
  if (typeof v.history !== 'boolean') return bad('history: true for a copy of the past, false for anything that may be news')
  const rooms = list(v.rooms, 'rooms', CHAT_LIMITS.roomsPerPush, room)
  if (!rooms.ok) return rooms
  const messages = list(v.messages, 'messages', CHAT_LIMITS.messagesPerPush, message)
  if (!messages.ok) return messages
  const described = new Set(rooms.value.map((r) => r.id))
  for (const [i, m] of messages.value.entries()) if (!described.has(m.roomId)) return bad(`messages[${i}].roomId: ${m.roomId} is not described in this push's rooms`)
  return { ok: true, value: { account: a.value, history: v.history, rooms: rooms.value, messages: messages.value } }
}

export function parseEvents(v: unknown): Parsed<ChatEvents> {
  if (!isObj(v)) return bad('the body: a JSON object')
  const a = account(v.account)
  if (!a.ok) return a
  const edits = list(v.edits, 'edits', CHAT_LIMITS.eventsPerCall, (x, w): Parsed<ChatEdit> => {
    if (!isObj(x) || !isId(x.roomId)) return bad(`${w}.roomId: the bridge’s room id`)
    if (!isId(x.id)) return bad(`${w}.id: the bridge’s message id`)
    const text = wordsOf(x.text, `${w}.text`, CHAT_LIMITS.text)
    if (!text.ok) return text
    if (!isIso(x.at)) return bad(`${w}.at: an ISO time with a zone`)
    return { ok: true, value: { roomId: x.roomId, id: x.id, text: text.value, at: x.at } }
  })
  if (!edits.ok) return edits
  const deletions = list(v.deletions, 'deletions', CHAT_LIMITS.eventsPerCall, (x, w): Parsed<ChatDeletion> => {
    if (!isObj(x) || !isId(x.roomId)) return bad(`${w}.roomId: the bridge’s room id`)
    if (!Array.isArray(x.ids) || x.ids.length < 1 || x.ids.length > CHAT_LIMITS.idsPerDeletion || !x.ids.every(isId)) return bad(`${w}.ids: 1 to ${CHAT_LIMITS.idsPerDeletion} message ids`)
    if (!isIso(x.at)) return bad(`${w}.at: an ISO time with a zone`)
    return { ok: true, value: { roomId: x.roomId, ids: x.ids as string[], at: x.at } }
  })
  if (!deletions.ok) return deletions
  let rooms: ChatRoom[] | undefined
  if (v.rooms !== undefined) {
    const r = list(v.rooms, 'rooms', CHAT_LIMITS.roomsPerPush, room)
    if (!r.ok) return r
    rooms = r.value
  }
  return { ok: true, value: { account: a.value, edits: edits.value, deletions: deletions.value, ...(rooms && { rooms }) } }
}

export function parseWorkRequest(v: unknown): Parsed<ChatWorkRequest> {
  if (!isObj(v)) return bad('the body: a JSON object')
  const a = account(v.account)
  if (!a.ok) return a
  for (const flag of ['sends', 'newest'] as const) if (v[flag] !== undefined && typeof v[flag] !== 'boolean') return bad(`${flag}: true or false`)
  return { ok: true, value: { account: a.value, ...(v.sends !== undefined && { sends: v.sends as boolean }), ...(v.newest !== undefined && { newest: v.newest as boolean }) } }
}

export function parseOutcomes(v: unknown): Parsed<ChatOutcomes> {
  if (!isObj(v)) return bad('the body: a JSON object')
  const a = account(v.account)
  if (!a.ok) return a
  const outcomes = list(v.outcomes, 'outcomes', CHAT_LIMITS.outcomesPerCall, (x, w): Parsed<ChatOutcome> => {
    if (!isObj(x) || x.kind !== 'send') return bad(`${w}.kind: "send"`)
    if (typeof x.id !== 'string' || x.id.length < 1 || x.id.length > 100) return bad(`${w}.id: the id the send was offered under`)
    if (typeof x.key !== 'string' || !CHAT_SEND_KEY.test(x.key)) return bad(`${w}.key: the repeat key the send was offered under`)
    if (typeof x.ok !== 'boolean') return bad(`${w}.ok: true or false`)
    if (x.ok) {
      if (!isId(x.messageId)) return bad(`${w}.messageId: the service’s id for the message that went`)
      if (!isIso(x.at)) return bad(`${w}.at: an ISO time with a zone`)
      return { ok: true, value: { kind: 'send', id: x.id, key: x.key, ok: true, messageId: x.messageId, at: x.at } }
    }
    if (typeof x.reason !== 'string' || !/^[A-Za-z0-9_ ().:-]{1,120}$/.test(x.reason)) return bad(`${w}.reason: a short code of 1 to ${CHAT_LIMITS.reason} plain characters, never a message’s words`)
    return { ok: true, value: { kind: 'send', id: x.id, key: x.key, ok: false, reason: x.reason } }
  })
  if (!outcomes.ok) return outcomes
  return { ok: true, value: { account: a.value, outcomes: outcomes.value } }
}

export function parseStatus(v: unknown): Parsed<ChatStatusReport> {
  if (!isObj(v)) return bad('the body: a JSON object')
  const a = account(v.account)
  if (!a.ok) return a
  if (typeof v.state !== 'string' || !(CHAT_STATES as readonly string[]).includes(v.state)) return bad(`state: ${CHAT_STATES.map((s) => `"${s}"`).join(', ')}`)
  if (v.since !== undefined && !isIso(v.since)) return bad('since: an ISO time with a zone')
  if (v.state === 'service-unreachable' && v.since === undefined) return bad('since: required for "service-unreachable"')
  if (v.reason !== undefined && (typeof v.reason !== 'string' || !/^[A-Za-z0-9_ ().:-]{1,120}$/.test(v.reason))) return bad(`reason: a short code of 1 to ${CHAT_LIMITS.reason} plain characters`)
  return {
    ok: true,
    value: { account: a.value, state: v.state as ChatState, ...(v.since !== undefined && { since: v.since as string }), ...(v.reason !== undefined && { reason: v.reason as string }) },
  }
}
