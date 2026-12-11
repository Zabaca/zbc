// The workspace: every rule about who may see, say and change what in channels and direct messages.
//
// WorkspaceCore runs INSIDE the Workspace Durable Object, over the object's synchronous SQLite, and never calls
// the network, exactly as RoomCore does (docs/adr/0001, section 2; docs/adr/0003). Nothing here awaits, so every
// method is one step: it checks all of its rules first, then writes. The Worker's router does everything external
// (the doors, the email, the clock) and hands this core a credential's meaning, never the credential:
//
//   { via: 'access',  email }  a teammate: the router has verified the Access assertion
//   { via: 'session', hash  }  a guest: the hash of the cookie's token, looked up here
//   { via: 'socket',  person } the object's own sockets: the ticket was spent when the socket opened
//
// The router builds the Actor from the PATH's door, so a guest cookie can never become an `access` Actor and an
// assertion header can never become a `session` one. This core then checks the kind again where it matters.
//
// What a change tells whom is not done here either: each accepted change is recorded in the change feed and
// pushed onto `outbox` as an Effect (who to tell, which sockets to close); the object's adapter drains the
// outbox after every call and does the sending. Tests drain it into a recorder.
//
// Hashes (a token's, a code's) are made by the router, because WebCrypto's digest is asynchronous and this core
// is not. Every method that needs the time takes `now`.

import { CHAT_MAX, CHAT_RATE, normalizeRoomName } from './model'
import type { ChatsDesk } from './chats'
import { CLAUDE_ACTOR, CLAUDE_DRAFTS_MAX, NOT_PENDING_FOR, SEND_MAX, SENDS_FRESH_MS, type SendRow, type SendsHooks, reasonWords, removeLine, sweepSends } from './chat-sends'
import type { PhoneDesk } from './phone'
import type { PhoneMessage } from './phone-model'
import { SEARCH_PAGE, SEARCH_TABLES, fillIndex, indexing, searchWords, startIndex } from './search'
import { RoomError, type Sql, cleanMessage, cleanName } from './room'
import { CALL_KINDS, COMPOSE_KEY, COMPOSE_KEY_KEPT_MS, type ConnectedChat, type Install } from '@space/workspace'
import {
  type Bootstrap,
  type SiteView,
  type CallBeginRaw,
  type CallRecordRaw,
  CHANGES_KEEP_MS,
  CHANGES_MAX,
  CHANNELS_MAX,
  CODES_PER_ADDRESS_PER_DAY,
  CODES_PER_ADDRESS_PER_HOUR,
  CODE_TRIES,
  CODE_TTL_MS,
  DAY,
  type CatchUp,
  type Change,
  type ConversationView,
  GUEST_SESSION_MS,
  HISTORY_PAGE,
  THREAD_MAX,
  HOUR,
  type MeView,
  NUDGE_AFTER_MS,
  NUDGE_EVERY_MS,
  NUDGE_RESERVE,
  type PersonKind,
  type PersonStatus,
  PHONE_NAME,
  PHONE_SENDER,
  type PersonView,
  type Privacy,
  type SpaceCallRaw,
  type SpaceCallWhy,
  type SpaceBrowsableRaw,
  type SpaceChangeRaw,
  type SpaceChannelDetailRaw,
  type SpaceConnectedDetailRaw,
  type SpaceChatDraftRaw,
  type SpaceConnectedRaw,
  type SpaceSendRaw,
  type SpaceChannelRaw,
  type SpaceDirectRaw,
  type SpaceHistoryRaw,
  type SpaceSearchRaw,
  type SpaceInvitedRaw,
  type SpaceEditedRaw,
  type SpaceMadeRaw,
  type SpaceMeRaw,
  type SpaceMemberRaw,
  type SpaceOverviewRaw,
  type SpacePerson,
  type SpacePhoneRaw,
  type SpacePostRaw,
  type SpaceReachableRaw,
  SENDS_PER_HOUR,
  SESSION_RENEW_AFTER_MS,
  type StructureWhy,
  TICKET_TTL_MS,
  WRONG_CODES_LOCK,
  type WMessage,
  cleanChannelName,
  cleanLine,
  nameFromEmail,
  normalizeEmail,
} from './workspace-model'

/** What the operator's counts read of the Workspace object (WorkspaceDO.counts): its tables and the phone's, and the three told apart by a column. Constants, never a caller's. */
export const WORKSPACE_COUNTED = {
  tables: ['people', 'conversations', 'conv_members', 'messages', 'changes', 'guest_sessions', 'compose_keys', 'space_calls', 'phone_profiles', 'phone_calls', 'phone_voicemails', 'phone_legs', 'chat_state', 'chat_members', 'chat_drafts', 'chat_sends', 'chat_audit'],
  grouped: [
    { table: 'people', by: 'kind' },
    { table: 'people', by: 'status' },
    { table: 'conversations', by: 'kind' },
  ],
} as const

/** The tables as first written. Every later table is appended to ADDED_TABLES and every later column to ADDITIONS (docs/adr/0001, section 2: storage is migrated forward, never rebuilt). Never edit a statement here. */
export const WS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    invited_by TEXT,
    created_at INTEGER NOT NULL,
    signed_in_at INTEGER,
    nudges_off INTEGER NOT NULL DEFAULT 0,
    last_nudge_at INTEGER NOT NULL DEFAULT 0,
    acked_privacy_at INTEGER,
    rate_window_at INTEGER NOT NULL DEFAULT 0,
    rate_count INTEGER NOT NULL DEFAULT 0
  )`,
  // A channel or a direct message. A direct message is named by its two people, smaller id first.
  `CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    name TEXT,
    privacy TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    dm_a TEXT,
    dm_b TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS conversations_dm ON conversations (dm_a, dm_b) WHERE kind = 'dm'`,
  // Who is in a conversation, and how far each has read.
  `CREATE TABLE IF NOT EXISTS conv_members (
    conv_id INTEGER NOT NULL,
    person_id TEXT NOT NULL,
    added_by TEXT,
    added_at INTEGER NOT NULL,
    last_read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conv_id, person_id)
  )`,
  // One rising id for the whole workspace. AUTOINCREMENT, so an id is never reused after a delete.
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id INTEGER NOT NULL,
    person_id TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    edited_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS messages_conv ON messages (conv_id, id)`,
  // The change feed. `person_id` limits a change to one person (their read mark); `subject` lets the person a
  // structure change is about see it after they are no longer in the conversation; `ref` is a message id.
  `CREATE TABLE IF NOT EXISTS changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    conv_id INTEGER,
    person_id TEXT,
    subject TEXT,
    ref INTEGER,
    data TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS changes_ref ON changes (ref)`,
  // Guest sign-in. A code is kept hashed, one per address.
  `CREATE TABLE IF NOT EXISTS codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  )`,
  // Every email meet sent (kind 'code', 'invite' or 'nudge') and every wrong code entered against a live one
  // (kind 'wrong'), for the limits. A request for a code that sends nothing writes nothing here: only an address
  // that is really invited costs a row, so a flood of made-up addresses cannot grow it or slow the object.
  `CREATE TABLE IF NOT EXISTS mail_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    email TEXT NOT NULL,
    kind TEXT NOT NULL
  )`,
  // Both limits read it by time, and by address and kind and time: neither may scan the table.
  `CREATE INDEX IF NOT EXISTS mail_log_at ON mail_log (at)`,
  `CREATE INDEX IF NOT EXISTS mail_log_email ON mail_log (email, kind, at)`,
  `CREATE TABLE IF NOT EXISTS guest_sessions (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS tickets (
    hash TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    session_id TEXT,
    ends_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
]

/**
 * Whole tables added after WS_SCHEMA. EXCEPTION, RECORDED: while connected chats were unreleased (0.4.24 was never applied anywhere), the statements of the chat tables and their columns and indexes were edited in place. From the next release on this list is append only for real: a change is a new statement, never an edit. Append only; every one is `CREATE TABLE IF NOT EXISTS`, run on every boot. The phone's
 * tables live in this object's storage too but are PhoneCore's (phone.ts, docs/adr/0004): it makes them, not this list.
 */
export const WS_ADDED_TABLES: string[] = [
  // The compose keys the space sends with a post (packages/workspace/src/asking.ts, "WHEN A KEY IS USED UP"). A row means the
  // key's first use POSTED, so the key is held; a refused or failed use writes none, which is what releases it. `result` is the
  // first post as JSON, so a repeat can say how the first went. Kept COMPOSE_KEY_KEPT_MS, then dropped.
  `CREATE TABLE IF NOT EXISTS compose_keys (
    person_id TEXT NOT NULL,
    key TEXT NOT NULL,
    at INTEGER NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (person_id, key)
  )`,
  // The calls the workspace knows a place for: a huddle (its conversation), a call link or a meeting (its home, the space's conversation key), a New call (none).
  // The call itself is a Room, and the ledger instance indexes every call; this says whose it is, what it is for, and for a meeting when and who is invited.
  // `invitees` is JSON: [{ name, address }]. A call made before this table existed has no row and is the ledger's alone.
  `CREATE TABLE IF NOT EXISTS space_calls (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    person_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    conv_id INTEGER,
    home TEXT,
    title TEXT,
    starts_at INTEGER,
    invitees TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE INDEX IF NOT EXISTS space_calls_conv ON space_calls (conv_id, at)`,
  `CREATE INDEX IF NOT EXISTS space_calls_home ON space_calls (home, at)`,
  `CREATE INDEX IF NOT EXISTS space_calls_person ON space_calls (person_id, at)`,
  // CONNECTED CHATS (docs/adr/0010). One row per declared chat once a bridge has spoken for it: the account it listens as (held for the life of its rows), the heartbeat, what the bridge says of itself and whether the
  // chat is paused. `people_key` is the declared listening person and people the rooms were last brought in step with.
  `CREATE TABLE IF NOT EXISTS chat_state (
    chat_id TEXT PRIMARY KEY,
    account_id TEXT,
    checked_in_at INTEGER,
    state TEXT NOT NULL DEFAULT 'live',
    since INTEGER,
    reason TEXT,
    paused_at INTEGER,
    paused_by TEXT,
    people_key TEXT,
    created_at INTEGER NOT NULL
  )`,
  // Who is in a connected conversation, and how far each has read. It is NOT conv_members: a version of the space that does not know the kind then finds no member in a connected conversation and shows nothing of it.
  `CREATE TABLE IF NOT EXISTS chat_members (
    conv_id INTEGER NOT NULL,
    person_id TEXT NOT NULL,
    added_by TEXT,
    added_at INTEGER NOT NULL,
    last_read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conv_id, person_id)
  )`,
  // Claude's drafts in a connected conversation (and optionally one thread of it), shown above the composer for the listening person to send, change or discard. `revision` rises at every change, and `changed_by` is
  // who made the last one, so a send of a stored draft can refuse one another actor changed after the instruction. Claude writes them (`made_by` and `changed_by` are `claude`; docs/adr/0013).
  `CREATE TABLE IF NOT EXISTS chat_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id INTEGER NOT NULL,
    thread_id INTEGER,
    text TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    made_by TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  )`,
  // The sends owed to a bridge: one row per press of Send in a connected conversation, its message stored in place as "Sending" (`messages.send_state`). `send_key` is made once with the claim and names the send to the bridge;
  // `offered_at` is when the bridge was told (once, never again); `outcome` is how it ended: sent, refused (back to a draft, with `reason`) or unknown ("check the service", settled by the person). Nothing writes them in this version.
  `CREATE TABLE IF NOT EXISTS chat_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    conv_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    room_id TEXT NOT NULL,
    thread_ext TEXT,
    text TEXT NOT NULL,
    send_key TEXT NOT NULL UNIQUE,
    pressed_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    offered_at INTEGER,
    settled_at INTEGER,
    outcome TEXT,
    reason TEXT
  )`,
  // What was done to a chat or a channel by a person: pausing a chat, resuming it, opening a channel, making it private. Never a message's words. `chat_id` is the connected chat's, `conv_id` the conversation's.
  `CREATE TABLE IF NOT EXISTS chat_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    chat_id TEXT,
    conv_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT
  )`,
]

/** Who is in every conversation, whichever table holds them: the team's in `conv_members`, a connected chat's in `chat_members`. Used where a read of people or read marks is of conversations of any kind. */
const ALL_MEMBERS = `(SELECT conv_id, person_id, added_by, added_at, last_read FROM conv_members UNION ALL SELECT conv_id, person_id, added_by, added_at, last_read FROM chat_members)`

/** A conversation the people of the install can find in Browse and join: a channel that is Open, the team's or a connected chat's (a direct message or a group chat is never Open). */
const OPEN_CHANNEL = `((c.kind = 'channel' OR (c.kind = 'connected' AND c.room_kind = 'channel')) AND c.privacy = 'open')`

/** Columns added to WS_SCHEMA's tables. EXCEPTION, RECORDED: while connected chats were unreleased (0.4.24 was never applied anywhere), the statements of the chat tables and their columns and indexes were edited in place. From the next release on this list is append only for real: a change is a new statement, never an edit. Append only; a column is added on the next boot of an instance that lacks it. */
export const WS_ADDITIONS: ReadonlyArray<{ table: string; column: string; definition: string }> = [
  // What a message from the phone carries beside its text, as JSON (a voicemail's id and length, a missed call's number). Null for every message a person wrote.
  { table: 'messages', column: 'extra', definition: 'TEXT' },
  // A call made for a booking link (the space's ADR 0026): `booking` marks its record (a meeting with neither a conversation nor a home, kept out of the Calendar's and Today's lists, where its Google event is), and `cancelled_at` is when its
  // booking was cancelled. Both are null or 0 for every other call.
  { table: 'space_calls', column: 'booking', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'space_calls', column: 'cancelled_at', definition: 'INTEGER' },
  // CONNECTED CHATS (docs/adr/0010): a connected conversation is a row of kind 'connected' made for one room of a declared chat (`source`, the chat's id, and `room_id`, the bridge's id for the room), and a message that came
  // from the service carries the service's id for it, its author (a name and a kind, since the author is often not a person of the space), the first message of its thread, and whether it is a copy of the past (`history`).
  { table: 'conversations', column: 'source', definition: 'TEXT' },
  { table: 'conversations', column: 'room_id', definition: 'TEXT' },
  { table: 'conversations', column: 'room_kind', definition: 'TEXT' },
  { table: 'conversations', column: 'link', definition: 'TEXT' },
  { table: 'conversations', column: 'left_at', definition: 'INTEGER' },
  { table: 'conversations', column: 'service_private', definition: 'INTEGER' },
  { table: 'messages', column: 'ext_id', definition: 'TEXT' },
  { table: 'messages', column: 'author_id', definition: 'TEXT' },
  { table: 'messages', column: 'author_name', definition: 'TEXT' },
  { table: 'messages', column: 'author_kind', definition: 'TEXT' },
  { table: 'messages', column: 'author_external', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'messages', column: 'reply_to', definition: 'INTEGER' },
  { table: 'messages', column: 'thread_ext', definition: 'TEXT' },
  { table: 'messages', column: 'also_in_room', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'messages', column: 'deleted_at', definition: 'INTEGER' },
  { table: 'messages', column: 'history', definition: 'INTEGER NOT NULL DEFAULT 0' },
  // A message the person sent from the space into a connected conversation: the send's key (the same as `chat_sends.send_key`, so the copy that comes back is this message), its state (`sending`, `check`) and who pressed.
  { table: 'messages', column: 'send_key', definition: 'TEXT' },
  { table: 'messages', column: 'send_state', definition: 'TEXT' },
  { table: 'messages', column: 'pressed_by', definition: 'TEXT' },
  // SENDING (docs/adr/0012). The last time the chat's bridge said, in a work request, that it makes the sends it is offered. A chat whose bridge has not said so lately has no composer: nothing owed could be taken.
  { table: 'chat_state', column: 'sends_at', definition: 'INTEGER' },
]

/** Indexes on the columns WS_ADDITIONS adds, made after them on every boot (an index cannot be made on a column that is not there yet). EXCEPTION, RECORDED: while connected chats were unreleased (0.4.24 was never applied anywhere), the statements of the chat tables and their columns and indexes were edited in place. From the next release on this list is append only for real: a change is a new statement, never an edit. Append only. */
export const WS_ADDED_INDEXES: string[] = [
  // A message of a connected chat is found by the service's id for it, and a room by its chat and the bridge's id for it. Unique, so a push repeated after a timeout can never store a message twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS messages_ext ON messages (conv_id, ext_id) WHERE ext_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS conversations_room ON conversations (source, room_id) WHERE source IS NOT NULL`,
  // A connected conversation's messages in the service's order (time, then id), the newest of a room, and a thread's replies.
  `CREATE INDEX IF NOT EXISTS messages_service_order ON messages (conv_id, at, ext_id) WHERE ext_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS messages_thread ON messages (conv_id, reply_to) WHERE reply_to IS NOT NULL`,
  // The sends owed to a bridge, by chat: the ones not yet settled.
  `CREATE INDEX IF NOT EXISTS chat_sends_owed ON chat_sends (chat_id, settled_at, offered_at)`,
  // A send is found by the message that stands for it (the person's settling, a discard, the copy that comes back).
  `CREATE INDEX IF NOT EXISTS chat_sends_message ON chat_sends (message_id)`,
]

/**
 * The name of the one Workspace instance, the same in every install. It is the code's author's name because the first workspace was made under it, and it stays: a store is found by its Worker, its class and
 * this name, so another name here would leave every existing install with a new, empty workspace beside its conversations.
 */
export const WORKSPACE_NAME = 'zabaca'

/** Calls: how many New calls the overview lists, how many cards one question returns, and how far from now a meeting may be booked. */
export const NEW_CALLS_LISTED = 10
export const CARDS_ASKED = 20
export const CARDS_LISTED = 40
export const MEETINGS_LISTED = 100
export const MEETING_INVITEES_MAX = 20
/** A meeting booked for a time a little past is accepted (a clock a minute out); one further back is a mistake. */
export const MEETING_PAST_MS = 5 * 60_000
export const MEETING_AHEAD_MS = 366 * 24 * 60 * 60_000

export type Actor = { via: 'access'; email: string } | { via: 'session'; hash: string } | { via: 'socket'; person: string }

/** What a call asks the adapter to do once it has returned. */
export type Effect =
  | { t: 'deliver'; people: string[]; change: Change }
  | { t: 'close'; person: string; code: number; reason: string; session?: string }

interface PersonRow {
  id: string
  email: string
  name: string
  kind: PersonKind
  status: PersonStatus
  invited_by: string | null
  created_at: number
  signed_in_at: number | null
  nudges_off: number
  last_nudge_at: number
  acked_privacy_at: number | null
  rate_window_at: number
  rate_count: number
}

interface ConvRow {
  id: number
  kind: 'channel' | 'dm' | 'phone' | 'connected'
  name: string | null
  privacy: Privacy | null
  created_by: string | null
  created_at: number
  archived_at: number | null
  dm_a: string | null
  dm_b: string | null
  /** A connected conversation's only (null for every other): its chat, the room at the service, its kind, its link there, when the account left it, and whether the room is private at the service. */
  source?: string | null
  room_id?: string | null
  room_kind?: 'channel' | 'group' | 'direct' | null
  link?: string | null
  left_at?: number | null
}

interface MessageRow {
  id: number
  conv_id: number
  person_id: string
  text: string
  at: number
  edited_at: number | null
  extra: string | null
  /** A connected chat's message only (the columns are null or 0 for every other). */
  ext_id?: string | null
  author_name?: string | null
  author_kind?: 'person' | 'bot' | 'service' | null
  author_external?: number
  reply_to?: number | null
  also_in_room?: number
  deleted_at?: number | null
  thread_ext?: string | null
  /** A message the person sent from the space into a connected chat: the send's key, its state while the service has not confirmed it, and who pressed (docs/adr/0012). */
  send_key?: string | null
  send_state?: 'sending' | 'check' | 'failed' | null
  pressed_by?: string | null
}

interface SpaceDraftRow {
  id: number
  conv_id: number
  thread_id: number | null
  text: string
  revision: number
  made_by: string
  changed_by: string
  created_at: number
  changed_at: number
}

interface CallRow {
  name: string
  kind: SpaceCallRaw['kind']
  person_id: string
  at: number
  conv_id: number | null
  home: string | null
  title: string | null
  starts_at: number | null
  invitees: string
  booking: number
  cancelled_at: number | null
}

interface ChangeRow {
  seq: number
  at: number
  kind: Change['kind']
  conv_id: number | null
  person_id: string | null
  subject: string | null
  ref: number | null
  data: string
}

/** One item of Claude's watch as the core says it (docs/adr/0013): `space-meet.ts` turns it into the contract's. */
export interface WatchItemRaw {
  n: number
  kind: 'message' | 'mention' | 'reply' | 'send-failed' | 'send-check'
  conv: number
  message: number
  at: number
  mention: boolean
  thread: number | null
  /** The connected chat the room is in, or null for Meet's own. */
  source: string | null
  roomKind: 'channel' | 'group' | 'direct'
}

/** The most items one answer of Claude's watch holds. */
const WATCH_PAGE = 100

/**
 * The words that mention a person: an @ and then their name as the space has it, its first word, or the start of their address, and nothing joined to its end (so `@Tessa` is a mention of Tessa Field and `@Tessara` is not, and an
 * address that merely contains the name is not). The bridge writes a mention as @Name (chat-wire.ts).
 */
function mentionOf(p: PersonRow): RegExp {
  const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const name = p.name.trim()
  const alternatives = [name, name.split(/\s+/)[0] ?? '', p.email.split('@')[0] ?? ''].filter((w) => w.length >= 2).map((w) => escape(w).replace(/\s+/g, '\\s+'))
  return new RegExp(`(^|[^\\p{L}\\p{N}_.@])@(?:${[...new Set(alternatives)].join('|')})(?![\\p{L}\\p{N}_])`, 'iu')
}

export interface NudgeDue {
  person: string
  email: string
  name: string
  kind: PersonKind
  senders: Array<{ name: string; count: number }>
  total: number
}

/** What an invitation needs the router to send: the router builds the email, the core decides who gets one. */
export interface InviteMail {
  to: string
  inviter: string
  channel: string
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
const newId = () => hex(crypto.getRandomValues(new Uint8Array(8)))

export class WorkspaceCore {
  /** What the last call decided: drained by the adapter after every call. */
  outbox: Effect[] = []
  /** Asks a chat's bridge, on its held socket, to ask now (set when the chats' desk is made): a press of Send tells the bridge there is something to take. */
  private nudgeBridge: (chat: string) => void = () => {}

  constructor(
    private readonly sql: Sql,
    /** The company's install (packages/workspace): who is a teammate and who owns it. Read at every use so a test can change who is on it. */
    private readonly install: () => Install,
  ) {
    for (const stmt of WS_SCHEMA) this.sql.run(stmt)
    for (const stmt of WS_ADDED_TABLES) this.sql.run(stmt)
    const have = new Map<string, Set<string>>()
    for (const { table, column, definition } of WS_ADDITIONS) {
      if (!have.has(table)) have.set(table, new Set(this.sql.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name)))
      if (!have.get(table)?.has(column)) this.sql.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
    for (const stmt of WS_ADDED_INDEXES) this.sql.run(stmt)
    for (const stmt of SEARCH_TABLES) this.sql.run(stmt)
    startIndex(this.sql)
  }

  takeOutbox(): Effect[] {
    const out = this.outbox
    this.outbox = []
    return out
  }

  /**
   * Who the space's live object is told about a delivered change: the TEAMMATES among `people`, by the address that names them,
   * each with the key the space's page opens that conversation by (`chat:channel:<n>`, `chat:<the other person's id>` for a direct message, `phone`), or none when the change is not one conversation's. Guests are
   * not here: they keep their own sockets on this object. A direct message's key differs for each of its two people, which is why this answers per person. Reads only.
   */
  liveTargets(people: string[], conv: number | null): { email: string; key?: string }[] {
    const c = conv === null ? null : this.conv(conv)
    const out: { email: string; key?: string }[] = []
    for (const id of people) {
      const p = this.personById(id)
      if (!p || p.kind !== 'teammate' || p.status !== 'active') continue
      const other = c?.kind === 'dm' ? (c.dm_a === id ? c.dm_b : c.dm_a) : null
      const key = c === null ? undefined : c.kind === 'channel' ? `chat:channel:${c.id}` : c.kind === 'phone' ? 'phone' : other ? `chat:${other}` : undefined
      out.push({ email: p.email, ...(key !== undefined && { key }) })
    }
    return out
  }

  // --- Who is asking ---------------------------------------------------------

  /** Whether an address is one of the company's people, by the address that names them or the one they sign in with. */
  private onList(email: string): boolean {
    const install = this.install()
    return install.person(email) !== null || install.personBySignIn(email) !== null
  }

  private personById(id: string): PersonRow | null {
    return this.sql.all<PersonRow>('SELECT * FROM people WHERE id = ?', id)[0] ?? null
  }

  private personByEmail(email: string): PersonRow | null {
    return this.sql.all<PersonRow>('SELECT * FROM people WHERE email = ?', email)[0] ?? null
  }

  /** The company and its owner, as the page words them to a signed-in person (`Bootstrap.site`). */
  private siteView(): SiteView {
    const install = this.install()
    const owner = install.owner()
    return { company: install.company.name, owner: { name: owner.name, address: owner.address } }
  }

  /** The install's owner's name, for the refusals that say who can do the thing. */
  private ownerName(): string {
    return this.install().owner().name
  }

  private isOwner(p: PersonRow): boolean {
    if (p.kind !== 'teammate') return false
    const install = this.install()
    const person = install.person(p.email)
    return person !== null && install.isOwner(person)
  }

  /**
   * Who this call is for. A teammate arrives by an Access assertion the router verified: their address must be on
   * the list (the Worker's own check, so a widened Access application still lets nobody in), and their first
   * arrival makes them a person, or turns a guest with that address into the teammate they now are, keeping
   * their channels and history and ending their guest sessions. A guest arrives by a session cookie's hash.
   */
  private resolve(actor: Actor, now: number): PersonRow {
    if (actor.via === 'socket') {
      const p = this.personById(actor.person)
      if (!p || p.status !== 'active') throw new RoomError(401, 'You are signed out.')
      return p
    }
    if (actor.via === 'access') {
      const email = normalizeEmail(actor.email)
      if (!email || !this.onList(email)) throw new RoomError(403, `This address is not on the ${this.install().company.name} list.`)
      let p = this.personByEmail(email)
      if (!p) {
        const id = newId()
        this.sql.run(
          `INSERT INTO people (id, email, name, kind, status, created_at, signed_in_at) VALUES (?, ?, ?, 'teammate', 'active', ?, ?)`,
          id,
          email,
          this.install().person(email)?.name ?? nameFromEmail(email),
          now,
          now,
        )
        const first = this.personById(id) as PersonRow
        this.joinPhone(first, now)
        return first
      }
      if (p.kind === 'guest') {
        // One address, one person: the guest becomes the teammate, and the guest door stops serving the address.
        this.sql.run(`UPDATE people SET kind = 'teammate', status = 'active' WHERE id = ?`, p.id)
        this.sql.run('DELETE FROM guest_sessions WHERE person_id = ?', p.id)
        this.sql.run('DELETE FROM tickets WHERE person_id = ?', p.id)
        this.sql.run('DELETE FROM codes WHERE email = ?', email)
        this.outbox.push({ t: 'close', person: p.id, code: 4401, reason: `Sign in through ${this.install().company.name}.`, session: undefined })
        this.change('structure', now, { data: { conv: null, why: 'person', person: p.id }, subject: p.id })
        p = this.personById(p.id) as PersonRow
      } else if (p.status === 'former') {
        this.sql.run(`UPDATE people SET status = 'active' WHERE id = ?`, p.id)
        p = this.personById(p.id) as PersonRow
      }
      if (p.status !== 'active') throw new RoomError(403, 'You are not in this workspace.')
      if (p.signed_in_at === null) this.sql.run('UPDATE people SET signed_in_at = ? WHERE id = ?', now, p.id)
      // Every person of the company is in the Phone conversation from the moment they are on the list, and no one else ever is.
      this.joinPhone(p, now)
      return p
    }
    const s = this.sql.all<{ id: string; person_id: string; expires_at: number; last_used_at: number }>(
      'SELECT id, person_id, expires_at, last_used_at FROM guest_sessions WHERE token_hash = ?',
      actor.hash,
    )[0]
    if (!s || s.expires_at <= now) throw new RoomError(401, 'You are signed out.')
    const p = this.personById(s.person_id)
    // The guest door no longer serves an address that has joined the teammate list.
    if (!p || p.kind !== 'guest' || p.status !== 'active' || this.onList(p.email)) throw new RoomError(401, 'You are signed out.')
    if (now - s.last_used_at >= SESSION_RENEW_AFTER_MS) {
      this.sql.run('UPDATE guest_sessions SET last_used_at = ?, expires_at = ? WHERE id = ?', now, now + GUEST_SESSION_MS, s.id)
    }
    return p
  }

  private requireTeammate(p: PersonRow): void {
    if (p.kind !== 'teammate') throw new RoomError(403, `Only ${this.install().company.name} people can do that.`)
  }

  // --- The Phone conversation ----------------------------------------------------

  private phoneConv(): ConvRow | null {
    return this.sql.all<ConvRow>(`SELECT * FROM conversations WHERE kind = 'phone' ORDER BY id LIMIT 1`)[0] ?? null
  }

  /** The Phone conversation, made the first time it is needed. There is one, and it is private by kind: nothing adds a person to it but `joinPhone`. */
  private ensurePhoneConv(now: number): ConvRow {
    const held = this.phoneConv()
    if (held) return held
    const row = this.sql.all<{ id: number }>(
      `INSERT INTO conversations (kind, name, privacy, created_by, created_at) VALUES ('phone', ?, 'private', NULL, ?) RETURNING id`,
      PHONE_NAME,
      now,
    )[0] as { id: number }
    return this.conv(row.id) as ConvRow
  }

  /** A teammate on the list is a member of the Phone conversation; this is the only way anyone becomes one. Guests never reach it. */
  private joinPhone(p: PersonRow, now: number): void {
    if (p.kind !== 'teammate' || p.status !== 'active' || !this.onList(p.email)) return
    const c = this.ensurePhoneConv(now)
    if (!this.isMember(c.id, p.id)) this.addToConversation(c.id, p.id, null, now)
  }

  /**
   * What the phone core may do here, and nothing else: post as "Phone", remove what it posted, and ask who is owed an email. It is
   * handed to the phone core by whoever builds both (the Workspace object, or a test), and is deliberately not among the methods
   * the router can call by name (WS_METHODS): the router has no way to post as the phone.
   */
  phoneDesk(): PhoneDesk {
    return {
      post: (text, phone, now) => {
        const c = this.ensurePhoneConv(now)
        // Everyone on the list is in it before the message goes, so a person who has not opened meet yet is told of it too.
        for (const r of this.sql.all<PersonRow>(`SELECT * FROM people WHERE kind = 'teammate' AND status = 'active'`)) this.joinPhone(r, now)
        const row = this.sql.all<{ id: number }>('INSERT INTO messages (conv_id, person_id, text, at, extra) VALUES (?, ?, ?, ?, ?) RETURNING id', c.id, PHONE_SENDER, text, now, JSON.stringify(phone))[0] as { id: number }
        const message: WMessage = { id: row.id, conv: c.id, person: PHONE_SENDER, name: PHONE_NAME, text, at: now, editedAt: null, phone }
        this.change('message', now, { conv: c.id, ref: row.id, data: { conv: c.id, message } })
        return row.id
      },
      phoneMessage: (messageId) => {
        const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ? AND person_id = ?', messageId, PHONE_SENDER)[0]
        return row?.extra ? (JSON.parse(row.extra) as PhoneMessage) : null
      },
      remove: (messageId, now) => {
        const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ? AND person_id = ?', messageId, PHONE_SENDER)[0]
        if (!row) return
        this.sql.run('DELETE FROM messages WHERE id = ?', row.id)
        this.sql.run('DELETE FROM changes WHERE ref = ?', row.id)
        this.change('delete', now, { conv: row.conv_id, data: { conv: row.conv_id, id: row.id, author: PHONE_SENDER } })
      },
      audience: (now) => {
        const budget = SENDS_PER_HOUR - this.sendsInLastHour(now)
        if (budget <= 0) return []
        const rows = this.sql.all<PersonRow>(`SELECT * FROM people WHERE kind = 'teammate' AND status = 'active' AND nudges_off = 0 ORDER BY created_at, id`).filter((r) => this.onList(r.email))
        const chosen = rows.slice(0, budget)
        for (const r of chosen) this.sql.run(`INSERT INTO mail_log (at, email, kind) VALUES (?, ?, 'voicemail')`, now, r.email)
        return chosen.map((r) => r.email)
      },
    }
  }

  /**
   * What the connected chats' rules may do here, and nothing else: find or make the person of an address on the list, record a change, show a message and nudge a bridge. Handed to the chats core by whoever builds both (the
   * Workspace object, or a test), and deliberately not among the methods the router can call by name (WS_METHODS).
   */
  chatsDesk(nudge: (chat: string) => void = () => {}, stateMoved: () => void = () => {}): ChatsDesk {
    this.nudgeBridge = nudge
    return {
      teammate: (address, now) => {
        const email = normalizeEmail(address)
        const known = email ? this.install().person(email) : null
        if (!email || !known) return null
        let row = this.personByEmail(email)
        if (!row) {
          const id = newId()
          this.sql.run(`INSERT INTO people (id, email, name, kind, status, created_at) VALUES (?, ?, ?, 'teammate', 'active', ?)`, id, email, known.name, now)
          row = this.personById(id) as PersonRow
        }
        // A guest, a person who left or a removed one is not a teammate: nothing is filed under them.
        return row.kind === 'teammate' && row.status === 'active' ? { id: row.id, name: row.name, email: row.email } : null
      },
      change: (kind, now, o) => this.change(kind, now, o),
      messageView: (row) => this.message(row),
      nudge,
      stateMoved,
    }
  }

  // --- Conversations: reading what exists -------------------------------------

  private conv(id: number): ConvRow | null {
    return Number.isInteger(id) ? (this.sql.all<ConvRow>('SELECT * FROM conversations WHERE id = ?', id)[0] ?? null) : null
  }

  // A conversation's people are in `conv_members`, and a connected chat's in `chat_members` (so a version that does not know the kind finds no member in it, chats.ts): every read of who is in a conversation, and of how
  // far each has read, asks both, and a conversation is in one only.
  private isMember(convId: number, personId: string): boolean {
    return this.sql.all(`SELECT 1 FROM ${ALL_MEMBERS} WHERE conv_id = ? AND person_id = ? LIMIT 1`, convId, personId).length > 0
  }

  private memberIds(convId: number): string[] {
    return this.sql.all<{ person_id: string }>(`SELECT person_id FROM ${ALL_MEMBERS} WHERE conv_id = ? ORDER BY added_at, person_id`, convId).map((r) => r.person_id)
  }

  /** How far this person has read a conversation they are in: the id of the last message read, or null where they are not in it. */
  private readMark(convId: number, personId: string): number | null {
    return this.sql.all<{ last_read: number }>(`SELECT last_read FROM ${ALL_MEMBERS} WHERE conv_id = ? AND person_id = ? LIMIT 1`, convId, personId)[0]?.last_read ?? null
  }

  private moveReadMark(convId: number, personId: string, to: number): void {
    this.sql.run('UPDATE conv_members SET last_read = ? WHERE conv_id = ? AND person_id = ?', to, convId, personId)
    this.sql.run('UPDATE chat_members SET last_read = ? WHERE conv_id = ? AND person_id = ?', to, convId, personId)
  }

  /** A conversation this person is in and that is not archived, or a refusal that says nothing about one they may not see. */
  private mine(p: PersonRow, convId: number): ConvRow {
    const c = this.conv(convId)
    if (!c || c.archived_at !== null || !this.isMember(c.id, p.id)) throw new RoomError(404, 'There is no such conversation.')
    return c
  }

  private maxMessageId(convId: number): number {
    return this.sql.all<{ m: number | null }>('SELECT MAX(id) AS m FROM messages WHERE conv_id = ? AND send_state IS NULL', convId)[0]?.m ?? 0
  }

  /** Whether two people are both in the same channel that is still open to talk in. */
  private sharesChannel(a: string, b: string): boolean {
    return (
      this.sql.all(
        `SELECT 1 FROM conv_members x JOIN conv_members y ON x.conv_id = y.conv_id JOIN conversations c ON c.id = x.conv_id
         WHERE x.person_id = ? AND y.person_id = ? AND c.kind = 'channel' AND c.archived_at IS NULL LIMIT 1`,
        a,
        b,
      ).length > 0
    )
  }

  /** Whether `p` may see `other` at all: teammates see every teammate, everyone sees who shares a channel or a direct message with them. */
  private canSee(p: PersonRow, other: PersonRow): boolean {
    if (p.id === other.id) return true
    if (other.status !== 'active') return false
    if (p.kind === 'teammate' && other.kind === 'teammate') return true
    if (this.sharesChannel(p.id, other.id)) return true
    return (
      this.sql.all(
        `SELECT 1 FROM conv_members x JOIN conv_members y ON x.conv_id = y.conv_id JOIN conversations c ON c.id = x.conv_id
         WHERE x.person_id = ? AND y.person_id = ? AND c.kind = 'dm' AND c.archived_at IS NULL LIMIT 1`,
        p.id,
        other.id,
      ).length > 0
    )
  }

  private unreadFor(convId: number, personId: string, lastRead: number): number {
    return (
      this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conv_id = ? AND id > ? AND person_id != ? AND send_state IS NULL', convId, lastRead, personId)[0]?.n ?? 0
    )
  }

  private view(c: ConvRow, personId: string): ConversationView {
    const lastRead = this.readMark(c.id, personId) ?? 0
    const last = this.sql.all<{ id: number; at: number }>('SELECT id, at FROM messages WHERE conv_id = ? AND send_state IS NULL ORDER BY id DESC LIMIT 1', c.id)[0] ?? null
    return {
      id: c.id,
      kind: c.kind,
      name: c.kind === 'dm' ? null : c.name,
      privacy: c.privacy,
      createdBy: c.created_by,
      members: this.memberIds(c.id),
      unread: this.unreadFor(c.id, personId, lastRead),
      lastRead,
      last,
    }
  }

  private personView(row: PersonRow, forTeammate: boolean): PersonView {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      status: row.status,
      ...(forTeammate ? { email: row.email, invitedBy: row.kind === 'guest' ? row.invited_by : null } : {}),
      invited: row.kind === 'guest' && row.signed_in_at === null,
    }
  }

  private meView(p: PersonRow): MeView {
    return { id: p.id, name: p.name, email: p.email, kind: p.kind, owner: this.isOwner(p), nudgesOff: p.nudges_off === 1, privacyAcked: p.acked_privacy_at !== null }
  }

  /** Everything the page needs to draw itself, and `seq`: where the socket's catch-up starts. */
  bootstrap(actor: Actor, now: number): Bootstrap {
    const p = this.resolve(actor, now)
    const convs = this.sql.all<ConvRow>(
      `SELECT c.* FROM conversations c JOIN ${ALL_MEMBERS} m ON m.conv_id = c.id
       WHERE m.person_id = ? AND c.archived_at IS NULL ORDER BY c.id`,
      p.id,
    )
    const conversations = convs.map((c) => this.view(c, p.id))
    // The people this person can name: every teammate (to a teammate), and everyone in their conversations, whatever
    // their status now, so a message's author is always a known name.
    const ids = new Set<string>([p.id])
    for (const c of conversations) for (const m of c.members) ids.add(m)
    if (p.kind === 'teammate') {
      for (const r of this.sql.all<{ id: string }>(`SELECT id FROM people WHERE kind = 'teammate' AND status = 'active'`)) ids.add(r.id)
    }
    const people: PersonView[] = []
    for (const id of ids) {
      const row = this.personById(id)
      if (!row) continue
      if (row.id !== p.id && row.status === 'active' && !this.canSee(p, row)) continue
      people.push(this.personView(row, p.kind === 'teammate'))
    }
    const browse =
      p.kind === 'teammate'
        ? this.sql
            .all<{ id: number; name: string; n: number }>(
              `SELECT c.id, c.name, (SELECT COUNT(*) FROM ${ALL_MEMBERS} WHERE conv_id = c.id) AS n FROM conversations c
               WHERE ${OPEN_CHANNEL} AND c.archived_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM ${ALL_MEMBERS} m WHERE m.conv_id = c.id AND m.person_id = ?)
               ORDER BY c.name COLLATE NOCASE`,
              p.id,
            )
            .map((r) => ({ id: r.id, name: r.name, memberCount: r.n }))
        : []
    return { me: this.meView(p), people, conversations, browse, seq: this.headSeq(), site: this.siteView() }
  }

  private message(row: MessageRow): WMessage {
    if (row.person_id === PHONE_SENDER) {
      const phone = row.extra ? (JSON.parse(row.extra) as PhoneMessage) : undefined
      return { id: row.id, conv: row.conv_id, person: PHONE_SENDER, name: PHONE_NAME, text: row.text, at: row.at, editedAt: row.edited_at, ...(phone ? { phone } : {}) }
    }
    const who = this.personById(row.person_id)
    const huddle = row.extra ? (JSON.parse(row.extra) as { huddle?: unknown }).huddle : undefined
    // A message of a connected chat: from someone outside the space's people it is the chat's own sender, named as the service names the author.
    const outside = row.person_id.startsWith('chat:')
    return {
      id: row.id,
      conv: row.conv_id,
      person: row.person_id,
      name: outside ? (row.author_name ?? 'Someone') : (who?.name ?? 'Deleted person'),
      text: row.text,
      at: row.at,
      editedAt: row.edited_at,
      ...(typeof huddle === 'string' ? { huddle } : {}),
      ...(outside && row.author_kind ? { from: { kind: row.author_kind, external: row.author_external === 1 } } : {}),
      ...(row.deleted_at ? { deleted: true as const } : {}),
      // The service's own, and a send the person said went with no copy back yet: nothing is done to either here.
      ...(row.ext_id || (row.send_key && !row.send_state) ? { readOnly: true as const } : {}),
      ...(row.send_state ? { send: row.send_state, ...(row.send_state === 'failed' ? { sendNote: this.sql.all<{ reason: string | null }>('SELECT reason FROM chat_sends WHERE message_id = ?', row.id)[0]?.reason ?? '' } : {}) } : {}),
      ...(row.reply_to ? { replyTo: row.reply_to } : {}),
      ...(row.also_in_room === 1 ? { alsoInRoom: true as const } : {}),
    }
  }

  /** The replies each of these messages holds, as a count on the message that holds them. */
  private withReplyCounts(msgs: WMessage[]): WMessage[] {
    const roots = msgs.filter((m) => m.replyTo === undefined).map((m) => m.id)
    if (roots.length === 0) return msgs
    const counts = new Map<number, number>()
    // Cloudflare's SQLite takes at most 100 bound parameters in one statement.
    for (let i = 0; i < roots.length; i += 50) {
      const part = roots.slice(i, i + 50)
      for (const r of this.sql.all<{ reply_to: number; n: number }>(`SELECT reply_to, COUNT(*) AS n FROM messages WHERE send_state IS NULL AND reply_to IN (${part.map(() => '?').join(',')}) GROUP BY reply_to`, ...part)) counts.set(r.reply_to, r.n)
    }
    return msgs.map((m) => (counts.has(m.id) ? { ...m, replyCount: counts.get(m.id) as number } : m))
  }

  /** A page of a conversation's history, oldest first: the newest HISTORY_PAGE, or the page before `before`. */
  history(actor: Actor, convId: number, before: number | null, now: number): { messages: WMessage[]; more: boolean } {
    const p = this.resolve(actor, now)
    const c = this.mine(p, convId)
    this.sweepSendsOf(c, now)
    // A send the service has not confirmed is the person who pressed's alone to see.
    const rows = this.sql.all<MessageRow>(
      `SELECT * FROM messages WHERE conv_id = ? AND (? IS NULL OR id < ?) AND ${NOT_PENDING_FOR('')} ORDER BY id DESC LIMIT ?`,
      c.id,
      before,
      before,
      p.id,
      HISTORY_PAGE + 1,
    )
    const more = rows.length > HISTORY_PAGE
    return { messages: this.withReplyCounts(rows.slice(0, HISTORY_PAGE).reverse().map((r) => this.message(r))), more }
  }

  /**
   * The messages whose words hold every word asked, newest first, among the conversations this person is in (an open channel they have not joined is not theirs to read, nor is the Phone conversation), a page at a time
   * (`before` is the id of the oldest hit of the page before). The index names candidates and the same `LIKE` decides. `indexing` is true while messages from before the index was made are still being put in it.
   */
  search(actor: Actor, words: unknown, convId: number | null, before: number | null, now: number, chatId: string | null = null): { hits: WMessage[]; more: boolean; indexing: boolean } {
    const p = this.resolve(actor, now)
    const asked = searchWords(words)
    if (!asked.ok) throw new RoomError(400, asked.error)
    if (convId !== null) this.mine(p, convId)
    const rows = this.sql.all<MessageRow>(
      `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conv_id
       WHERE m.id IN (SELECT rowid FROM message_search WHERE message_search MATCH ?)
         AND c.archived_at IS NULL AND c.kind != 'phone'
         AND m.conv_id IN (SELECT conv_id FROM ${ALL_MEMBERS} WHERE person_id = ?)
         AND (? IS NULL OR m.conv_id = ?) AND (? IS NULL OR c.source = ?) AND (? IS NULL OR m.id < ?)
         AND m.deleted_at IS NULL AND ${NOT_PENDING_FOR('m')} ${asked.value.likes.map(() => `AND m.text LIKE ? ESCAPE '\\'`).join(' ')}
       ORDER BY m.id DESC LIMIT ?`,
      asked.value.match,
      p.id,
      convId,
      convId,
      chatId,
      chatId,
      before,
      before,
      p.id,
      ...asked.value.likes,
      SEARCH_PAGE + 1,
    )
    return { hits: rows.slice(0, SEARCH_PAGE).map((r) => this.message(r)), more: rows.length > SEARCH_PAGE, indexing: indexing(this.sql) }
  }

  /** One thread: its first message and every reply, oldest first, for a person who is in the conversation. A message that is itself a reply answers the thread it is in. */
  thread(actor: Actor, convId: number, messageId: number, now: number): { messages: WMessage[] } {
    const p = this.resolve(actor, now)
    const c = this.mine(p, convId)
    if (c.kind === 'phone') throw new RoomError(404, 'There is no such conversation.')
    const row = Number.isInteger(messageId) ? this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ? AND conv_id = ?', messageId, c.id)[0] : undefined
    if (!row) throw new RoomError(404, 'There is no such message.')
    const root = row.reply_to ?? row.id
    this.sweepSendsOf(c, now)
    const rows = this.sql.all<MessageRow>(`SELECT * FROM messages WHERE conv_id = ? AND (id = ? OR reply_to = ?) AND ${NOT_PENDING_FOR('')} ORDER BY id LIMIT ?`, c.id, root, root, p.id, THREAD_MAX)
    return { messages: this.withReplyCounts(rows.map((r) => this.message(r))) }
  }

  // --- The change feed --------------------------------------------------------

  private headSeq(): number {
    return this.sql.all<{ m: number | null }>('SELECT MAX(seq) AS m FROM changes')[0]?.m ?? this.meta('pruned_through')
  }

  private meta(key: string): number {
    return this.sql.all<{ value: number }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value ?? 0
  }

  private toChange(r: ChangeRow): Change {
    return { seq: r.seq, at: r.at, kind: r.kind, data: JSON.parse(r.data) } as Change
  }

  /**
   * Record a change and queue it for the people who may see it: the conversation's members, the one person a
   * change is limited to, and a structure change's subject. An open channel's structure reaches every teammate,
   * because each has it in a list of channels to join.
   */
  private change(
    kind: Change['kind'],
    now: number,
    o: { conv?: number; person?: string; subject?: string; ref?: number; data: object; to?: string[] },
  ): Change {
    const row = this.sql.all<{ seq: number }>(
      'INSERT INTO changes (at, kind, conv_id, person_id, subject, ref, data) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq',
      now,
      kind,
      o.conv ?? null,
      o.person ?? null,
      o.subject ?? null,
      o.ref ?? null,
      JSON.stringify(o.data),
    )[0] as { seq: number }
    const change = { seq: row.seq, at: now, kind, data: o.data } as Change
    const audience = new Set<string>(o.to ?? [])
    if (o.person) audience.add(o.person)
    else {
      if (o.conv !== undefined) for (const id of this.memberIds(o.conv)) audience.add(id)
      if (o.subject) audience.add(o.subject)
      if (kind === 'structure' && o.conv !== undefined && this.conv(o.conv)?.privacy === 'open') {
        for (const r of this.sql.all<{ id: string }>(`SELECT id FROM people WHERE kind = 'teammate' AND status = 'active'`)) audience.add(r.id)
      }
    }
    const active = [...audience].filter((id) => this.personById(id)?.status === 'active' || id === o.subject)
    if (active.length > 0) this.outbox.push({ t: 'deliver', people: active, change })
    return change
  }

  /** Whether this person may be sent this stored change now. Membership is read at catch-up time, so a removed person is sent nothing new. */
  private visibleTo(r: ChangeRow, p: PersonRow): boolean {
    if (r.person_id) return r.person_id === p.id
    if (r.subject === p.id) return true
    if (r.conv_id === null) return false
    if (this.isMember(r.conv_id, p.id)) return true
    return r.kind === 'structure' && p.kind === 'teammate' && this.conv(r.conv_id)?.privacy === 'open'
  }

  /**
   * Everything after `since` this person may see, or the word to reload when they are too far behind: too far is more than `max` changes THEY may see, or a window that has been pruned past them. What is read is cut to
   * what they could be sent (their own, their conversations', a structure change of an open channel) before it is counted, so a busy conversation they are not in (a connected chat's) never fills their window.
   */
  catchUp(actor: Actor, since: number, now: number, max: number = CHANGES_MAX): CatchUp {
    const p = this.resolve(actor, now)
    if (!Number.isInteger(since) || since < 0) return { reload: true }
    const head = this.headSeq()
    if (since > head || since < this.meta('pruned_through')) return { reload: true }
    const rows = this.sql.all<ChangeRow>(
      `SELECT * FROM changes WHERE seq > ?
         AND (person_id = ?
           OR (person_id IS NULL AND (subject = ? OR conv_id IN (SELECT conv_id FROM ${ALL_MEMBERS} WHERE person_id = ?)
             OR (kind = 'structure' AND ? = 1 AND conv_id IN (SELECT id FROM conversations WHERE privacy = 'open')))))
       ORDER BY seq LIMIT ?`,
      since,
      p.id,
      p.id,
      p.id,
      p.kind === 'teammate' ? 1 : 0,
      max + 1,
    )
    if (rows.length > max) return { reload: true }
    return { reload: false, changes: rows.filter((r) => this.visibleTo(r, p)).map((r) => this.toChange(r)), seq: head }
  }

  // --- Messages ----------------------------------------------------------------

  /** How many messages this person has sent in the current window (the rate limit's count). */
  private sendCount(p: PersonRow, now: number): number {
    return p.rate_window_at + CHAT_RATE.windowMs > now ? p.rate_count : 0
  }

  /** The text of a message as it will be kept, or the refusal that stops it. */
  private checkedText(rawText: unknown, max: number = CHAT_MAX): string {
    const text = cleanMessage(rawText)
    if (text === '') throw new RoomError(400, 'Write something first.')
    if (text.length > max) throw new RoomError(400, `A message is at most ${max.toLocaleString('en-US')} characters.`)
    return text
  }

  /** One message in a conversation the asker is in; `thread` names the message it answers (a reply to a reply goes under the first message of that thread) and whether it is also shown in the conversation. */
  send(actor: Actor, convId: number, rawText: unknown, now: number, thread?: { replyTo?: unknown; alsoInRoom?: unknown; retryOf?: unknown }): { message: WMessage } {
    const p = this.resolve(actor, now)
    return this.post(p, this.mine(p, convId), rawText, now, null, thread)
  }

  /** The first message of the thread a post answers, or a refusal: the message must be one of this conversation, and a reply to a reply goes under its thread's first message. Null for a post that answers nothing. */
  private threadRoot(c: ConvRow, thread: { replyTo?: unknown; alsoInRoom?: unknown } | undefined): { root: number; also: boolean } | null {
    const to = thread?.replyTo
    if (to === undefined || to === null) return null
    if (typeof to !== 'number' || !Number.isInteger(to) || to <= 0) throw new RoomError(400, 'bad request')
    if (c.kind === 'phone') throw new RoomError(403, 'Only the phone posts in the Phone conversation.')
    const row = this.sql.all<{ id: number; reply_to: number | null }>('SELECT id, reply_to FROM messages WHERE id = ? AND conv_id = ?', to, c.id)[0]
    if (!row) throw new RoomError(404, 'There is no such message to answer.')
    return { root: row.reply_to ?? row.id, also: thread?.alsoInRoom === true }
  }

  /** One message from this person in a conversation they are in; `huddle` names the call a huddle's announcement is about. */
  private post(p: PersonRow, c: ConvRow, rawText: unknown, now: number, huddle: string | null, thread?: { replyTo?: unknown; alsoInRoom?: unknown; retryOf?: unknown }): { message: WMessage } {
    // Only the phone posts in the Phone conversation.
    if (c.kind === 'phone') throw new RoomError(403, 'Only the phone posts in the Phone conversation.')
    // A connected chat: a press of Send is a send owed to its bridge, stored in place as "Sending" (docs/adr/0012).
    if (c.kind === 'connected') return this.claimSend(p, c, rawText, now, thread)
    if (thread?.retryOf !== undefined && thread.retryOf !== null) throw new RoomError(400, 'bad request')
    // A direct message whose other person has been removed has no one to hear it.
    if (c.kind === 'dm' && this.memberIds(c.id).length < 2) throw new RoomError(409, 'That person is no longer in this workspace.')
    const text = this.checkedText(rawText)
    const answers = this.threadRoot(c, thread)
    let count = this.sendCount(p, now)
    const windowAt = count === 0 ? now : p.rate_window_at
    if (count >= CHAT_RATE.max) throw new RoomError(429, 'You are sending too fast. Wait a moment.')
    count += 1
    this.sql.run('UPDATE people SET rate_window_at = ?, rate_count = ? WHERE id = ?', windowAt, count, p.id)
    const row = this.sql.all<{ id: number }>(
      'INSERT INTO messages (conv_id, person_id, text, at, extra, reply_to, also_in_room) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
      c.id,
      p.id,
      text,
      now,
      huddle === null ? null : JSON.stringify({ huddle }),
      answers?.root ?? null,
      answers?.also ? 1 : 0,
    )[0] as { id: number }
    const message: WMessage = {
      id: row.id,
      conv: c.id,
      person: p.id,
      name: p.name,
      text,
      at: now,
      editedAt: null,
      ...(huddle === null ? {} : { huddle }),
      ...(answers ? { replyTo: answers.root } : {}),
      ...(answers?.also ? { alsoInRoom: true as const } : {}),
    }
    this.change('message', now, { conv: c.id, ref: row.id, data: { conv: c.id, message } })
    // Sending reads everything before it: you are in the conversation. A read mark is only news to the person's
    // other devices when it clears something; otherwise the position moves quietly (it places the "New" line).
    const held = this.readMark(c.id, p.id) ?? 0
    if (this.unreadFor(c.id, p.id, held) === 0) this.moveReadMark(c.id, p.id, row.id)
    else this.setRead(c.id, p.id, row.id, now)
    return { message }
  }

  edit(actor: Actor, messageId: number, rawText: unknown, now: number): { message: WMessage } {
    const p = this.resolve(actor, now)
    const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId)[0]
    if (!row) throw new RoomError(404, 'There is no such message.')
    const c = this.mine(p, row.conv_id)
    // What is said in a connected chat is said at its service: nothing there is edited here.
    if (c.kind === 'connected') throw new RoomError(403, 'A message of a connected chat is changed at its service, not here.')
    if (row.person_id !== p.id) throw new RoomError(403, 'You can edit only your own messages.')
    if (row.deleted_at) throw new RoomError(404, 'There is no such message.')
    const text = cleanMessage(rawText)
    if (text === '') throw new RoomError(400, 'A message cannot be empty. Delete it instead.')
    if (text.length > CHAT_MAX) throw new RoomError(400, `A message is at most ${CHAT_MAX.toLocaleString('en-US')} characters.`)
    this.sql.run('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?', text, now, row.id)
    // The feed keeps the latest text only: an earlier edit of this message is dropped, and the message's own
    // entry (if the feed still holds it) is rewritten, so a browser catching up never sees a stale version.
    this.sql.run(`DELETE FROM changes WHERE ref = ? AND kind = 'edit'`, row.id)
    const fresh = this.message({ ...row, text, edited_at: now })
    this.sql.run(`UPDATE changes SET data = ? WHERE ref = ? AND kind = 'message'`, JSON.stringify({ conv: c.id, message: fresh }), row.id)
    // A compose key's kept first post follows the edit, so a repeat within the day answers with the words as they are now.
    this.sql.run(`UPDATE compose_keys SET result = json_set(result, '$.message.text', ?, '$.message.editedAt', ?) WHERE json_extract(result, '$.message.id') = ?`, text, now, row.id)
    this.change('edit', now, { conv: c.id, ref: row.id, data: { conv: c.id, id: row.id, text, editedAt: now } })
    return { message: fresh }
  }

  /** The author deletes their own; the Owner deletes another's in a conversation they are in. Nothing of it is kept. */
  deleteMessage(actor: Actor, messageId: number, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId)[0]
    if (!row) throw new RoomError(404, 'There is no such message.')
    const c = this.mine(p, row.conv_id)
    // A voicemail is deleted through the phone's own route, which deletes its sound at Telnyx first.
    if (c.kind === 'phone') throw new RoomError(403, 'Delete a voicemail or a missed call from the Phone.')
    if (c.kind === 'connected') {
      // The one line of a connected chat that is deleted here is the person's own send that did not go: "Discard".
      const send = row.send_state === 'failed' && row.person_id === p.id ? this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE message_id = ?', row.id)[0] : undefined
      if (!send) throw new RoomError(403, 'A message of a connected chat is deleted at its service, not here.')
      removeLine(this.sql, this.sendsHooks(), send, now)
      this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'discard', NULL)`, now, c.source ?? null, c.id, p.id)
      return { ok: true }
    }
    if (row.person_id !== p.id && !this.isOwner(p)) throw new RoomError(403, 'You can delete only your own messages.')
    // A compose key keeps the first post to answer a repeat with: the key stays held, but nothing of the words is kept.
    this.sql.run(`UPDATE compose_keys SET result = json_set(result, '$.message.text', '') WHERE json_extract(result, '$.message.id') = ?`, row.id)
    // The first message of a thread that holds replies keeps its line ("Message deleted") so the replies still have what they answer; every other message goes.
    if (this.sql.all('SELECT 1 FROM messages WHERE reply_to = ? LIMIT 1', row.id).length > 0) {
      this.sql.run('UPDATE messages SET text = ?, deleted_at = ? WHERE id = ?', '', now, row.id)
      this.sql.run('DELETE FROM changes WHERE ref = ?', row.id)
      this.change('edit', now, { conv: c.id, ref: row.id, data: { conv: c.id, id: row.id, text: '', editedAt: now, deleted: true } })
      return { ok: true }
    }
    this.sql.run('DELETE FROM messages WHERE id = ?', row.id)
    this.sql.run('DELETE FROM changes WHERE ref = ?', row.id)
    this.change('delete', now, { conv: c.id, data: { conv: c.id, id: row.id, author: row.person_id } })
    return { ok: true }
  }


  // --- Sending into a connected chat (docs/adr/0012) ------------------------------------------------------------------------------
  // The person the chat listens as presses Send: the message is stored in place as "Sending" and the bridge is owed ONE send, offered to it once through `work` (chats.ts) and answered through `outcomes`. Nothing here
  // reaches a bridge or a service; it writes and records. Who may send is checked before the first write, in the same words wherever it is asked: only the listening person, never a teammate, a guest or Claude.

  private sendsHooks(): SendsHooks {
    return { change: (kind, now, o) => this.change(kind, now, o), view: (row) => this.message(row as MessageRow) }
  }

  private serviceName(chat: string): string {
    return this.install().connectedChat(chat)?.name ?? 'the chat service'
  }

  /** Time moves a chat's sends on (never offered for five minutes: did not send; offered and unanswered for ten: check). Called wherever a person reads the chat, and by the sweep. */
  private sweepSendsOf(c: ConvRow, now: number): void {
    if (c.kind === 'connected' && c.source) sweepSends(this.sql, this.sendsHooks(), now, [c.source], (id) => this.serviceName(id))
  }

  /** Every chat's sends, by the sweep (the minute's clock), so a "check" appears with no page open. */
  sweepAllSends(now: number): number {
    return sweepSends(this.sql, this.sendsHooks(), now, this.install().connectedChats().map((c) => c.id), (id) => this.serviceName(id))
  }

  /**
   * What stands between a person and a send in a connected conversation, in the words they are told: the chat is set up, they are the person it listens as, the account is still in the room, the chat is not paused and
   * not changed to another person, and its bridge makes sends (it said so within five minutes). `account` is what the service knows the account as, for the line the person sees.
   */
  private sendGate(p: PersonRow, c: ConvRow, now: number): { chat: ConnectedChat; account: string | null } {
    const chat = this.install().connectedChat(c.source ?? '')
    if (!chat) throw new RoomError(409, 'This chat is no longer set up here, so nothing can be sent in it.')
    const listening = this.personByEmail(chat.person)
    if (!listening || listening.id !== p.id) throw new RoomError(403, `Only ${listening?.name ?? 'the person this chat listens as'} can send here.`)
    if (c.left_at !== null && c.left_at !== undefined) throw new RoomError(409, `The account has left this room, so nothing can be sent in it.`)
    const st = this.sql.all<{ account_id: string | null; paused_at: number | null; sends_at: number | null; people_key: string | null }>('SELECT account_id, paused_at, sends_at, people_key FROM chat_state WHERE chat_id = ?', chat.id)[0]
    if (!st) throw new RoomError(409, `${chat.name} has not been connected yet, so nothing can be sent in it.`)
    if (st.people_key !== null && st.people_key.split('|')[0] !== chat.person) throw new RoomError(409, 'The person this chat listens as was changed in the company list, so nothing can be sent in it.')
    if (st.paused_at !== null) throw new RoomError(409, `${chat.name} is paused: nothing goes in or out until it is turned back on.`)
    if (st.sends_at === null || now - st.sends_at > SENDS_FRESH_MS) throw new RoomError(409, `Sending from here is not switched on for ${chat.name} yet. Open it there to write.`)
    return { chat, account: st.account_id }
  }

  /** Whether this person may send in this connected conversation right now, and who may: for the page's composer and its band. Never throws. */
  private sendFacts(p: PersonRow, c: ConvRow, now: number): SpaceSendRaw {
    const chat = this.install().connectedChat(c.source ?? '')
    const listening = chat ? this.personByEmail(chat.person) : null
    const who = listening?.name ?? 'the person this chat listens as'
    const you = listening !== null && listening.id === p.id
    try {
      this.sendGate(listening ?? p, c, now)
      return { you, on: true, who }
    } catch {
      return { you, on: false, who }
    }
  }

  /** The thread a send answers: the first message of the thread, which must be a message the service knows (it has its id) and has not deleted. Null for a send that answers nothing. */
  private sendThread(c: ConvRow, service: string, thread: { replyTo?: unknown; alsoInRoom?: unknown } | undefined): { root: number; rootExt: string } | null {
    const to = thread?.replyTo
    if (to === undefined || to === null) return null
    if (typeof to !== 'number' || !Number.isInteger(to) || to <= 0) throw new RoomError(400, 'bad request')
    const row = this.sql.all<{ id: number; reply_to: number | null }>('SELECT id, reply_to FROM messages WHERE id = ? AND conv_id = ?', to, c.id)[0]
    if (!row) throw new RoomError(404, 'There is no such message to answer.')
    const root = this.sql.all<{ id: number; ext_id: string | null; deleted_at: number | null }>('SELECT id, ext_id, deleted_at FROM messages WHERE id = ?', row.reply_to ?? row.id)[0]
    if (!root || root.deleted_at) throw new RoomError(409, `That message was deleted at ${service}, so it cannot be answered.`)
    if (!root.ext_id) throw new RoomError(409, `That message has not come back from ${service} yet. Answer it in a moment.`)
    return { root: root.id, rootExt: root.ext_id }
  }

  /**
   * One press of Send. Everything that can refuse is checked before the first write (who, the chat, the words, the thread, the pace). A retry names the failed line it replaces: its words and thread are the failed line's
   * (what the person saw), and it goes in the same step the new send is made, as a NEW send with a new key. The compose key (spacePost) makes the press once.
   */
  private claimSend(p: PersonRow, c: ConvRow, rawText: unknown, now: number, thread?: { replyTo?: unknown; alsoInRoom?: unknown; retryOf?: unknown }, instructed = false): { message: WMessage } {
    const gate = this.sendGate(p, c, now)
    this.sweepSendsOf(c, now)
    let text: string
    let replyTo: unknown = thread?.replyTo
    let retried: SendRow | undefined
    if (thread?.retryOf !== undefined && thread.retryOf !== null) {
      const id = thread.retryOf
      if (typeof id !== 'number' || !Number.isInteger(id)) throw new RoomError(400, 'bad request')
      const failed = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ? AND conv_id = ?', id, c.id)[0]
      retried = failed && failed.send_state === 'failed' && failed.person_id === p.id ? this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE message_id = ?', failed.id)[0] : undefined
      if (!failed || !retried) throw new RoomError(404, 'There is no such message to send again.')
      text = failed.text
      replyTo = failed.reply_to ?? undefined
    } else {
      text = this.checkedText(rawText, SEND_MAX)
    }
    if (thread?.alsoInRoom === true) throw new RoomError(400, `${gate.chat.name} does not take "also send to the channel" from here.`)
    const answers = this.sendThread(c, gate.chat.name, { replyTo })
    let count = this.sendCount(p, now)
    const windowAt = count === 0 ? now : p.rate_window_at
    if (count >= CHAT_RATE.max) throw new RoomError(429, 'You are sending too fast. Wait a moment.')
    count += 1
    this.sql.run('UPDATE people SET rate_window_at = ?, rate_count = ? WHERE id = ?', windowAt, count, p.id)
    const key = crypto.randomUUID()
    const row = this.sql.all<MessageRow>(
      `INSERT INTO messages (conv_id, person_id, text, at, reply_to, thread_ext, author_id, author_name, author_kind, send_key, send_state, pressed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'person', ?, 'sending', ?) RETURNING *`,
      c.id,
      p.id,
      text,
      now,
      answers?.root ?? null,
      answers?.rootExt ?? null,
      gate.account,
      p.name,
      key,
      p.id,
    )[0] as MessageRow
    this.sql.run(
      `INSERT INTO chat_sends (chat_id, conv_id, message_id, room_id, thread_ext, text, send_key, pressed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      gate.chat.id,
      c.id,
      row.id,
      c.room_id ?? '',
      answers?.rootExt ?? null,
      text,
      key,
      p.id,
      now,
    )
    // Who pressed is on record, never the words. A send Claude made on the owner's instruction says so, and whose instruction it was (the instruction's own words are the inbox's record, docs/adr/0013).
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'send', ?)`, now, gate.chat.id, c.id, instructed ? CLAUDE_ACTOR : p.id, instructed ? `instructed by ${p.id}` : retried ? 'again' : null)
    if (retried) removeLine(this.sql, this.sendsHooks(), retried, now)
    const message = this.message(row)
    // The line is the person's own until the service has it: nobody else is told, and the other people of the conversation read nothing of it.
    this.change('message', now, { conv: c.id, person: p.id, ref: row.id, data: { conv: c.id, message } })
    this.moveReadMark(c.id, p.id, row.id)
    this.nudgeBridge(gate.chat.id)
    return { message }
  }

  /**
   * The person settles a send that may have gone ("check <service>"): it went, or it did not. Only the person who pressed, and only a send waiting to be settled. "It went" finds the service's own copy if it has come
   * back (one line, not two) and otherwise keeps the line as sent; "it did not" makes it a send that did not go, to retry or discard. Neither offers anything to the bridge.
   */
  spaceSettleSend(actor: Actor, messageId: unknown, went: unknown, now: number): { me: string; owner: boolean; conv: number; message: WMessage | null } {
    const p = this.asTeammate(actor, now)
    const row = this.messageInMyConversation(p, messageId)
    if (typeof went !== 'boolean') throw new RoomError(400, 'bad request')
    const c = this.conv(row.conv_id) as ConvRow
    const send = row.person_id === p.id && row.send_key ? this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE message_id = ?', row.id)[0] : undefined
    if (c.kind !== 'connected' || !send || send.pressed_by !== p.id) throw new RoomError(404, 'There is no such message.')
    this.sweepSendsOf(c, now)
    const line = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', row.id)[0] as MessageRow
    const service = this.serviceName(send.chat_id)
    if (line.send_state !== 'check') {
      // Settled already, the same way: the answer is the line as it stands. Anything else is not the person's to settle.
      if (line.send_state === null && send.outcome !== null && ((went && (send.outcome === 'went' || send.outcome === 'sent')) || (!went && send.outcome === 'did-not'))) return { me: p.id, owner: this.isOwner(p), conv: c.id, message: this.message(line) }
      if (line.send_state === 'failed' && !went && send.outcome === 'did-not') return { me: p.id, owner: this.isOwner(p), conv: c.id, message: this.message(line) }
      throw new RoomError(409, line.send_state === 'sending' ? `That message is still going out to ${service}. Wait for it to be sent or to fail.` : line.send_state === 'failed' ? `That message did not go to ${service}. Send it again, or discard it.` : 'That message is settled already.')
    }
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'settle', ?)`, now, send.chat_id, c.id, p.id, went ? 'went' : 'did-not')
    if (!went) {
      this.sql.run(`UPDATE chat_sends SET outcome = 'did-not', reason = ?, settled_at = ? WHERE id = ?`, reasonWords('DID_NOT', service), now, send.id)
      this.sql.run(`UPDATE messages SET send_state = 'failed' WHERE id = ?`, row.id)
      this.sql.run(`DELETE FROM changes WHERE ref = ? AND kind = 'message' AND person_id IS NOT NULL`, row.id)
      const fresh = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', row.id)[0] as MessageRow
      this.change('message', now, { conv: c.id, person: p.id, ref: row.id, data: { conv: c.id, message: this.message(fresh) } })
      return { me: p.id, owner: this.isOwner(p), conv: c.id, message: this.message(fresh) }
    }
    // It went: the service's own copy, if it came back without the key (the person's message, in this room and thread, with the same words, made after the press, not another send's).
    const copy = this.sql.all<MessageRow>(
      `SELECT * FROM messages m WHERE m.conv_id = ? AND m.ext_id IS NOT NULL AND m.person_id = ? AND m.thread_ext IS ? AND TRIM(m.text) = TRIM(?) AND m.at >= ? AND m.id != ? AND m.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM chat_sends x WHERE x.message_id = m.id) ORDER BY m.at LIMIT 1`,
      c.id,
      p.id,
      send.thread_ext,
      send.text,
      send.created_at - 60_000,
      row.id,
    )[0]
    if (copy) {
      removeLine(this.sql, this.sendsHooks(), send, now)
      this.sql.run(`UPDATE chat_sends SET message_id = ?, outcome = 'went', settled_at = ? WHERE id = ?`, copy.id, now, send.id)
      return { me: p.id, owner: this.isOwner(p), conv: c.id, message: null }
    }
    this.sql.run(`UPDATE chat_sends SET outcome = 'went', settled_at = ? WHERE id = ?`, now, send.id)
    this.sql.run(`UPDATE messages SET send_state = NULL WHERE id = ?`, row.id)
    this.sql.run('DELETE FROM changes WHERE ref = ?', row.id)
    const fresh = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', row.id)[0] as MessageRow
    this.change('message', now, { conv: c.id, ref: row.id, data: { conv: c.id, message: this.message(fresh) } })
    return { me: p.id, owner: this.isOwner(p), conv: c.id, message: this.message(fresh) }
  }

  // --- Drafts waiting in a connected conversation ---------------------------------------------------------------------------------
  // A draft is words Claude (or the person) left for the person the chat listens as to send, change or discard, shown above the composer. Only that person sees or touches one, and a draft is never sent by being
  // read: the person's press sends it (the same claim as a typed message, once per compose key). Claude's own writing of a draft, and its send on the owner's recorded instruction, are below (docs/adr/0013).

  /** The person this chat listens as, for a conversation they are in: the one who may see, change, send and discard its drafts. Anyone else is refused as if there were no such draft. */
  private draftOwner(p: PersonRow, c: ConvRow): void {
    const chat = this.install().connectedChat(c.source ?? '')
    const listening = chat ? this.personByEmail(chat.person) : null
    if (c.kind !== 'connected' || !listening || listening.id !== p.id) throw new RoomError(404, 'There is no such draft.')
  }

  private draftRaw(p: PersonRow, d: { id: number; conv_id: number; thread_id: number | null; text: string; revision: number; made_by: string; changed_by: string; created_at: number; changed_at: number }): SpaceChatDraftRaw {
    const by = (who: string): 'you' | 'claude' => (who === p.id ? 'you' : 'claude')
    return { id: d.id, conv: d.conv_id, thread: d.thread_id, text: d.text, revision: d.revision, madeBy: by(d.made_by), changedBy: by(d.changed_by), at: d.created_at, changedAt: d.changed_at }
  }

  private draftOf(p: PersonRow, draftId: unknown): { row: SpaceDraftRow; conv: ConvRow } {
    if (typeof draftId !== 'number' || !Number.isInteger(draftId) || draftId < 0) throw new RoomError(400, 'bad request')
    const row = this.sql.all<SpaceDraftRow>('SELECT * FROM chat_drafts WHERE id = ?', draftId)[0]
    const conv = row ? this.conv(row.conv_id) : null
    if (!row || !conv || conv.archived_at !== null || !this.isMember(conv.id, p.id)) throw new RoomError(404, 'There is no such draft.')
    this.draftOwner(p, conv)
    return { row, conv }
  }

  /** The drafts waiting in a connected conversation, oldest first: the listening person's, and nobody else's (an empty list for another member). */
  spaceChatDrafts(actor: Actor, convId: unknown, now: number): { me: string; drafts: SpaceChatDraftRaw[] } {
    const p = this.asTeammate(actor, now)
    const c = this.mineForSpace(p, convId)
    if (c.kind !== 'connected') return { me: p.id, drafts: [] }
    try {
      this.draftOwner(p, c)
    } catch {
      return { me: p.id, drafts: [] }
    }
    return { me: p.id, drafts: this.sql.all<SpaceDraftRow>('SELECT * FROM chat_drafts WHERE conv_id = ? ORDER BY id', c.id).map((d) => this.draftRaw(p, d)) }
  }

  /** The person changes a draft's words. The revision they saw is named: a draft changed since (by Claude, on another device) is refused, so what is sent is what was read. */
  spaceChatDraftChange(actor: Actor, draftId: unknown, revision: unknown, rawText: unknown, now: number): { me: string; draft: SpaceChatDraftRaw } {
    const p = this.asTeammate(actor, now)
    const { row, conv } = this.draftOf(p, draftId)
    if (typeof revision !== 'number' || !Number.isInteger(revision)) throw new RoomError(400, 'bad request')
    const text = this.checkedText(rawText, SEND_MAX)
    if (row.revision !== revision) throw new RoomError(409, 'That draft was changed since you read it. Read it again.')
    this.sql.run('UPDATE chat_drafts SET text = ?, revision = revision + 1, changed_by = ?, changed_at = ? WHERE id = ?', text, p.id, now, row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.change', ?)`, now, conv.source ?? null, conv.id, p.id, `draft ${row.id}`)
    const fresh = this.sql.all<SpaceDraftRow>('SELECT * FROM chat_drafts WHERE id = ?', row.id)[0] as SpaceDraftRow
    this.change('structure', now, { conv: conv.id, person: p.id, data: { conv: conv.id, why: 'drafts' satisfies StructureWhy } })
    return { me: p.id, draft: this.draftRaw(p, fresh) }
  }

  /** The person discards a draft. Idempotent in effect: a second press finds no draft. */
  spaceChatDraftDiscard(actor: Actor, draftId: unknown, now: number): { conv: number; id: number } {
    const p = this.asTeammate(actor, now)
    const { row, conv } = this.draftOf(p, draftId)
    this.sql.run('DELETE FROM chat_drafts WHERE id = ?', row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.discard', ?)`, now, conv.source ?? null, conv.id, p.id, `draft ${row.id}`)
    this.change('structure', now, { conv: conv.id, person: p.id, data: { conv: conv.id, why: 'drafts' satisfies StructureWhy } })
    return { conv: conv.id, id: row.id }
  }

  /**
   * The person sends a draft: the same send as a typed message (its claim, its checks, its limit), once per compose key, and the draft goes in the same step. The revision named is the one they saw: a draft changed
   * since is refused, so what goes out in their name is what they read. A send the claim refuses leaves the draft and the key as they were.
   */
  spaceChatDraftSend(actor: Actor, key: unknown, draftId: unknown, revision: unknown, now: number): SpacePostRaw {
    const p = this.asTeammate(actor, now)
    if (typeof key !== 'string' || !COMPOSE_KEY.test(key)) throw new RoomError(400, 'bad request')
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    const held = this.sql.all<{ result: string }>('SELECT result FROM compose_keys WHERE person_id = ? AND key = ?', p.id, `draft:${key}`)[0]
    if (held) return { ...(JSON.parse(held.result) as { conv: number; message: WMessage }), me: p.id, owner: this.isOwner(p), repeated: true }
    const { row, conv } = this.draftOf(p, draftId)
    if (typeof revision !== 'number' || !Number.isInteger(revision)) throw new RoomError(400, 'bad request')
    if (row.revision !== revision) throw new RoomError(409, 'That draft was changed since you read it. Read it again before you send it.')
    const { message } = this.claimSend(p, conv, row.text, now, row.thread_id === null ? undefined : { replyTo: row.thread_id })
    this.sql.run('DELETE FROM chat_drafts WHERE id = ?', row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.send', ?)`, now, conv.source ?? null, conv.id, p.id, row.made_by === p.id ? 'own' : 'claude')
    this.sql.run('INSERT INTO compose_keys (person_id, key, at, result) VALUES (?, ?, ?, ?)', p.id, `draft:${key}`, now, JSON.stringify({ conv: conv.id, message }))
    return { repeated: false, conv: conv.id, message, me: p.id, owner: this.isOwner(p) }
  }

  // --- Claude's side of the drafts (docs/adr/0013) ---------------------------------------------------------------------------------
  // Claude reaches these through the inbox's door and no other: the space's Worker names the owner as the actor, and each method here refuses anyone else again. Claude writes a draft for the person the chat listens as, who sees it
  // above the composer and sends, changes or discards it as any draft; Claude may change or discard only a draft it made itself, and a send it makes goes through the same claim as the person's press (`claimSend`: the same gate,
  // the same once-only offer), once, with the draft going in the same step. The owner's instruction is the inbox's to require and record before this is asked; here it is a time, so that a change by anyone but Claude after it voids it.

  private claudeOwner(actor: Actor, now: number): PersonRow {
    const p = this.asTeammate(actor, now)
    if (!this.isOwner(p)) throw new RoomError(403, 'Claude acts here only for the owner.')
    return p
  }

  /** A draft of Claude's own, in a conversation the owner listens in. Another person's draft, or one the owner typed, is not Claude's to change. */
  private claudeDraftOf(p: PersonRow, draftId: unknown): { row: SpaceDraftRow; conv: ConvRow } {
    const found = this.draftOf(p, draftId)
    if (found.row.made_by !== CLAUDE_ACTOR) throw new RoomError(403, 'Claude changes only a draft it wrote itself.')
    return found
  }

  /** Claude leaves a draft in a connected conversation (or one thread of it) for the person the chat listens as, who is the owner. Nothing is sent. */
  spaceClaudeDraftMake(actor: Actor, convId: unknown, threadId: unknown, rawText: unknown, now: number): { me: string; draft: SpaceChatDraftRaw } {
    const p = this.claudeOwner(actor, now)
    const c = this.mineForSpace(p, convId)
    try {
      this.draftOwner(p, c)
    } catch {
      throw new RoomError(403, 'Claude drafts only in a chat that listens as the owner.')
    }
    if (c.archived_at !== null) throw new RoomError(404, 'There is no such conversation.')
    const text = this.checkedText(rawText, SEND_MAX)
    const chat = this.install().connectedChat(c.source ?? '')
    const root = this.sendThread(c, chat?.name ?? 'the service', { replyTo: threadId })
    const waiting = this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM chat_drafts WHERE conv_id = ?', c.id)[0]?.n ?? 0
    if (waiting >= CLAUDE_DRAFTS_MAX) throw new RoomError(409, `There are ${CLAUDE_DRAFTS_MAX} drafts waiting here already. Change or discard one first.`)
    const row = this.sql.all<SpaceDraftRow>(
      'INSERT INTO chat_drafts (conv_id, thread_id, text, revision, made_by, changed_by, created_at, changed_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?) RETURNING *',
      c.id,
      root?.root ?? null,
      text,
      CLAUDE_ACTOR,
      CLAUDE_ACTOR,
      now,
      now,
    )[0] as SpaceDraftRow
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.make', ?)`, now, c.source ?? null, c.id, CLAUDE_ACTOR, `draft ${row.id}`)
    this.change('structure', now, { conv: c.id, person: p.id, data: { conv: c.id, why: 'drafts' satisfies StructureWhy } })
    return { me: p.id, draft: this.draftRaw(p, row) }
  }

  /** Claude changes the words of a draft it made, naming the revision it read. A draft the person changed since is a conflict, so Claude never writes over words it did not read. */
  spaceClaudeDraftChange(actor: Actor, draftId: unknown, revision: unknown, rawText: unknown, now: number): { me: string; draft: SpaceChatDraftRaw } {
    const p = this.claudeOwner(actor, now)
    const { row, conv } = this.claudeDraftOf(p, draftId)
    if (typeof revision !== 'number' || !Number.isInteger(revision)) throw new RoomError(400, 'bad request')
    const text = this.checkedText(rawText, SEND_MAX)
    if (row.revision !== revision) throw new RoomError(409, 'That draft was changed since you read it. Read it again.')
    this.sql.run('UPDATE chat_drafts SET text = ?, revision = revision + 1, changed_by = ?, changed_at = ? WHERE id = ?', text, CLAUDE_ACTOR, now, row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.change', ?)`, now, conv.source ?? null, conv.id, CLAUDE_ACTOR, `draft ${row.id}`)
    const fresh = this.sql.all<SpaceDraftRow>('SELECT * FROM chat_drafts WHERE id = ?', row.id)[0] as SpaceDraftRow
    this.change('structure', now, { conv: conv.id, person: p.id, data: { conv: conv.id, why: 'drafts' satisfies StructureWhy } })
    return { me: p.id, draft: this.draftRaw(p, fresh) }
  }

  /** Claude discards a draft it made. */
  spaceClaudeDraftDiscard(actor: Actor, draftId: unknown, now: number): { conv: number; id: number } {
    const p = this.claudeOwner(actor, now)
    const { row, conv } = this.claudeDraftOf(p, draftId)
    this.sql.run('DELETE FROM chat_drafts WHERE id = ?', row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.discard', ?)`, now, conv.source ?? null, conv.id, CLAUDE_ACTOR, `draft ${row.id}`)
    this.change('structure', now, { conv: conv.id, person: p.id, data: { conv: conv.id, why: 'drafts' satisfies StructureWhy } })
    return { conv: conv.id, id: row.id }
  }

  /**
   * Claude sends a draft it made, on an instruction the inbox has already required and recorded; `instructedAt` is when the owner said it. The same claim as the person's press: the gate, the pace and the once-only offer are
   * the same, and the line is the owner's own until the service has it. The draft goes in the same step, so one instruction sends once: the send is not keyed because nothing is left to press twice.
   *
   * What makes the owner's word stale, as mail's and Telegram's sends judge it (docs/adr/0013): the draft is not the revision Claude read; it was MADE after the instruction (the owner never saw those words); anyone but Claude
   * changed it after the instruction, ANY time (a later edit by Claude does not hide it: the audit is read, not the last changer); the words hold an em dash (a message goes out as the owner and must not read as machine-written);
   * Claude has not read to the newest message (`through`: the newest message id it read in the room, or in the thread the draft answers), or another has said something since it read; or anyone but the owner has said something in
   * the ROOM since the instruction, even outside the thread the draft answers (the owner spoke without knowing it).
   */
  spaceClaudeDraftSend(actor: Actor, draftId: unknown, revision: unknown, through: unknown, instructedAt: unknown, now: number): SpacePostRaw {
    const p = this.claudeOwner(actor, now)
    const { row, conv } = this.claudeDraftOf(p, draftId)
    if (typeof revision !== 'number' || !Number.isInteger(revision)) throw new RoomError(400, 'bad request')
    if (typeof through !== 'number' || !Number.isInteger(through) || through < 1) throw new RoomError(400, 'bad request')
    if (typeof instructedAt !== 'number' || !Number.isFinite(instructedAt)) throw new RoomError(400, 'bad request')
    if (row.revision !== revision) throw new RoomError(409, 'That draft was changed since you read it. Read it again, and ask the owner again before you send it.')
    if (row.created_at > instructedAt) throw new RoomError(409, 'You made that draft after the owner gave the instruction, so they have not seen these words. Show them the draft and ask again.')
    const changedByOther = this.sql.all<{ n: number }>(
      `SELECT 1 AS n FROM chat_audit WHERE conv_id = ? AND detail = ? AND actor <> ? AND action LIKE 'draft.%' AND action <> 'draft.send' AND at > ? LIMIT 1`,
      conv.id,
      `draft ${row.id}`,
      CLAUDE_ACTOR,
      instructedAt,
    )
    if (changedByOther.length > 0 || (row.changed_by !== CLAUDE_ACTOR && row.changed_at > instructedAt)) {
      throw new RoomError(409, 'The owner changed that draft after they gave the instruction, so they have not agreed to these words. Show them the draft and ask again.')
    }
    if (row.text.includes('\u2014')) throw new RoomError(400, 'Remove the em dash from the message before sending: it reads as machine-written.')
    this.checkClaudeRead(p, conv, row, through, instructedAt)
    const { message } = this.claimSend(p, conv, row.text, now, row.thread_id === null ? undefined : { replyTo: row.thread_id }, true)
    this.sql.run('DELETE FROM chat_drafts WHERE id = ?', row.id)
    this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, 'draft.send', ?)`, now, conv.source ?? null, conv.id, CLAUDE_ACTOR, `instructed by ${p.id}`)
    return { repeated: false, conv: conv.id, message, me: p.id, owner: this.isOwner(p) }
  }

  /**
   * Claude answers over what it read, and over what the owner knew. `through` is a message of this room (a number nothing can exceed would make "nothing came after it" trivially true, so one that is not a message here is refused);
   * a message from anyone but the owner after it, in the room, or in the thread the draft answers, is a 409 (read it and ask again); and so is one that arrived anywhere in the room after the owner spoke, by its time or its arrival here (not only the thread's). A history
   * push brings old messages and is no arrival. The owner's own lines, and lines not yet sent, are not "someone else".
   */
  private checkClaudeRead(p: PersonRow, conv: ConvRow, row: SpaceDraftRow, through: number, instructedAt: number): void {
    if (this.sql.all('SELECT 1 FROM messages WHERE id = ? AND conv_id = ?', through, conv.id).length === 0) {
      throw new RoomError(400, 'That is not a message of this room. Use the through that the read printed: the newest message id you read here.')
    }
    const scope = row.thread_id === null ? '' : 'AND (m.id = ? OR m.reply_to = ?)'
    const scoped = row.thread_id === null ? [] : [row.thread_id, row.thread_id]
    const newer = this.sql.all(
      `SELECT 1 FROM messages m WHERE m.conv_id = ? AND m.person_id <> ? AND m.send_state IS NULL ${scope} AND m.id > ? LIMIT 1`,
      conv.id,
      p.id,
      ...scoped,
      through,
    )
    if (newer.length > 0) {
      throw new RoomError(409, 'Someone has written here since you read it, so nothing was sent. Read it again, and ask the owner again before you send it.')
    }
    // Whatever the draft answers, the owner spoke in a room: what anyone but them said in the ROOM since (a "cancelled" outside the thread too) is what they did not know. So this one is not narrowed to the thread; `through` is.
    const after = this.sql.all(
      `SELECT 1 FROM messages m WHERE m.conv_id = ? AND m.person_id <> ? AND m.send_state IS NULL
         AND (m.at > ? OR EXISTS (SELECT 1 FROM changes c WHERE c.ref = m.id AND c.kind = 'message' AND c.person_id IS NULL AND c.at > ?)) LIMIT 1`,
      conv.id,
      p.id,
      instructedAt,
      instructedAt,
    )
    if (after.length > 0) {
      throw new RoomError(409, 'Someone wrote here after the owner gave the instruction, so they said it without knowing. Show them what was said and ask again.')
    }
  }

  /**
   * The reads door's sent log, the connected chats' part of it (the space's ADR 0027): one row for each send the space knows went out, oldest first, from `since` (inclusive, ms) for at most `limit`. Ids, times and nothing else: no
   * text, no person, no conversation (workspace/src/meet-sent-log.ts). Not a person's call: the Worker's reads door asks it, for the warehouse's token, and nothing a person's page reaches names it.
   */
  chatSentLog(since: unknown, limit: unknown): { sends: { id: number; at: number }[]; more: boolean } {
    if (since !== null && (typeof since !== 'number' || !Number.isFinite(since))) throw new RoomError(400, 'bad request')
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 5000) throw new RoomError(400, 'bad request')
    const rows = this.sql.all<{ id: number; at: number }>(
      `SELECT id, COALESCE(settled_at, created_at) AS at FROM chat_sends WHERE outcome IN ('sent', 'went') AND COALESCE(settled_at, created_at) >= ? ORDER BY at, id LIMIT ?`,
      since ?? 0,
      limit + 1,
    )
    return { sends: rows.slice(0, limit), more: rows.length > limit }
  }

  /**
   * What Claude's watch is told of the owner's Meet and connected chats, after the number `since` (null: where the store stands now, listing nothing). One item per change the owner's session should hear of, oldest first, a page
   * at most (docs/adr/0013, the space's ADR 0027): a new message from someone else in a room the owner is in (a mention, or a reply in a thread the owner took part in, say so), and the owner's own send that did not go or needs settling.
   * It reads the feed meet already keeps for its pages and adds nothing to the store. Ids, times and flags only: a message's words are read here to find a mention and never leave. The change feed holds no history push (a history push
   * writes no change), and the owner's own messages, edits, deletions, the Phone conversation and a conversation the owner is not in are left out.
   */
  spaceClaudeChanges(actor: Actor, since: unknown, now: number): { number: number; more: boolean; reset: boolean; items: WatchItemRaw[] } {
    const owner = this.claudeOwner(actor, now)
    if (since !== null && (typeof since !== 'number' || !Number.isInteger(since) || since < 0)) throw new RoomError(400, 'bad request')
    const head = this.headSeq()
    if (since === null) return { number: head, more: false, reset: false, items: [] }
    if (since > head || since < this.meta('pruned_through')) return { number: head, more: false, reset: true, items: [] }
    const rows = this.sql.all<ChangeRow>(
      `SELECT * FROM changes WHERE seq > ? AND kind = 'message'
         AND ((person_id IS NULL AND conv_id IN (SELECT conv_id FROM ${ALL_MEMBERS} WHERE person_id = ?)) OR person_id = ?)
       ORDER BY seq LIMIT ?`,
      since,
      owner.id,
      owner.id,
      WATCH_PAGE + 1,
    )
    const more = rows.length > WATCH_PAGE
    const page = more ? rows.slice(0, WATCH_PAGE) : rows
    const mentioned = mentionOf(owner)
    const items: WatchItemRaw[] = []
    for (const r of page) {
      const item = this.watchItem(owner, r, mentioned)
      if (item) items.push(item)
    }
    return { number: more ? (page[page.length - 1] as ChangeRow).seq : head, more, reset: false, items }
  }

  /** One stored change as the item the watch is told, or null for a change it is not told. */
  private watchItem(owner: PersonRow, r: ChangeRow, mentioned: RegExp): WatchItemRaw | null {
    if (r.conv_id === null) return null
    const conv = this.conv(r.conv_id)
    if (!conv || conv.archived_at !== null || conv.kind === 'phone') return null
    let m: WMessage
    try {
      m = (JSON.parse(r.data) as { message?: WMessage }).message as WMessage
    } catch {
      return null
    }
    if (!m || typeof m.id !== 'number') return null
    // Where it is, for the line: the chat's id (an id of the install's own, no name) and the kind of room, never the room's title.
    const where = { source: conv.kind === 'connected' ? (conv.source ?? null) : null, roomKind: conv.kind === 'connected' ? (conv.room_kind ?? 'channel') : conv.kind === 'dm' ? ('direct' as const) : ('channel' as const) }
    if (r.person_id !== null) {
      // The owner's own line, told to the owner alone: only a send that did not go (and that they did not themselves say did not) or may not have gone.
      if (m.send !== 'failed' && m.send !== 'check') return null
      if (m.send === 'failed' && this.sql.all<{ outcome: string | null }>('SELECT outcome FROM chat_sends WHERE message_id = ?', m.id)[0]?.outcome === 'did-not') return null
      return { n: r.seq, kind: m.send === 'failed' ? 'send-failed' : 'send-check', conv: r.conv_id, message: m.id, at: r.at, mention: false, thread: null, ...where }
    }
    if (m.person === owner.id || m.deleted === true || m.send !== undefined) return null
    const mention = mentioned.test(m.text)
    let thread: number | null = null
    let replied = false
    if (typeof m.replyTo === 'number') {
      thread = m.replyTo
      replied = this.sql.all<{ n: number }>('SELECT 1 AS n FROM messages WHERE conv_id = ? AND person_id = ? AND id < ? AND (id = ? OR reply_to = ?) LIMIT 1', r.conv_id, owner.id, m.id, thread, thread).length > 0
    }
    return { n: r.seq, kind: mention ? 'mention' : replied ? 'reply' : 'message', conv: r.conv_id, message: m.id, at: m.at, mention, thread, ...where }
  }

  // --- Unread ------------------------------------------------------------------

  private setRead(convId: number, personId: string, upTo: number, now: number): void {
    const held = this.readMark(convId, personId)
    if (held === null) return
    const to = Math.min(Math.max(upTo, held), this.maxMessageId(convId))
    if (to === held) return
    this.moveReadMark(convId, personId, to)
    // Only this person's other devices need it: it clears their count there.
    this.change('read', now, { conv: convId, person: personId, data: { conv: convId, upTo: to, unread: this.unreadFor(convId, personId, to) } })
  }

  markRead(actor: Actor, convId: number, upTo: unknown, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    const c = this.mine(p, convId)
    if (typeof upTo !== 'number' || !Number.isInteger(upTo) || upTo < 0) throw new RoomError(400, 'bad request')
    this.setRead(c.id, p.id, upTo, now)
    return { ok: true }
  }

  // --- What the space asks ----------------------------------------------------------
  // The space (packages/space) asks meet through its named entrypoint (space-meet.ts), always as a TEAMMATE who came in at the
  // Access door: the actor is `access`, and a guest never reaches the space. Each method is one step, like every other here.
  // The visibility rule is the one meet already has: the direct messages the person is in and the channels they belong to,
  // and nothing else (an open channel they have not joined, another pair's direct message, an archived channel, and the
  // Phone conversation, which comes with calls, are not here).

  private asTeammate(actor: Actor, now: number): PersonRow {
    if (actor.via !== 'access') throw new RoomError(403, `Only ${this.install().company.name} people can do that.`)
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    return p
  }

  private spacePerson(row: PersonRow): SpacePerson {
    return { id: row.id, name: row.name, kind: row.kind, email: row.email }
  }

  private newestIn(convId: number): WMessage | null {
    const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE conv_id = ? AND send_state IS NULL ORDER BY id DESC LIMIT 1', convId)[0]
    return row ? this.message(row) : null
  }

  /** A conversation the space may show: the person is in it, it is not archived, and it is not the Phone conversation. */
  private mineForSpace(p: PersonRow, convId: unknown): ConvRow {
    if (typeof convId !== 'number' || !Number.isInteger(convId)) throw new RoomError(400, 'bad request')
    const c = this.mine(p, convId)
    if (c.kind === 'phone') throw new RoomError(404, 'There is no such conversation.')
    return c
  }

  /** The chat a connected conversation comes from, by its id in the declaration; a chat taken out of the declaration keeps its id for a name. */
  private chatTag(source: string): { id: string; name: string } {
    return { id: source, name: this.install().connectedChat(source)?.name ?? source }
  }

  /** Per person the direct message with them, and each channel the asker is in; each with its newest message and unread. */
  spaceOverview(actor: Actor, now: number): SpaceOverviewRaw {
    const p = this.asTeammate(actor, now)
    const convs = this.sql.all<ConvRow>(
      `SELECT c.* FROM conversations c JOIN ${ALL_MEMBERS} m ON m.conv_id = c.id
       WHERE m.person_id = ? AND c.archived_at IS NULL AND c.kind != 'phone' ORDER BY c.id`,
      p.id,
    )
    const direct: SpaceDirectRaw[] = []
    const channels: SpaceChannelRaw[] = []
    const connected: SpaceConnectedRaw[] = []
    const sendOf = new Map<string, SpaceSendRaw>()
    for (const c of convs) {
      const v = this.view(c, p.id)
      if (c.kind === 'connected') {
        if (!sendOf.has(c.source ?? '')) sendOf.set(c.source ?? '', this.sendFacts(p, c, now))
        connected.push({
          conv: c.id,
          chat: this.chatTag(c.source ?? ''),
          roomKind: c.room_kind ?? 'channel',
          name: c.name ?? '',
          privacy: c.privacy ?? 'private',
          members: v.members.length,
          createdAt: c.created_at,
          link: c.link ?? null,
          left: c.left_at !== null && c.left_at !== undefined,
          newest: this.newestIn(c.id),
          unread: v.unread,
          send: sendOf.get(c.source ?? '') as SpaceSendRaw,
        })
      } else if (c.kind === 'dm') {
        // A direct message whose other person has been removed has nobody on its other side: nothing to draw a row for.
        const other = v.members.filter((id) => id !== p.id).map((id) => this.personById(id))[0]
        if (!other) continue
        direct.push({ conv: c.id, other: this.spacePerson(other), newest: this.newestIn(c.id), unread: v.unread })
      } else {
        channels.push({ conv: c.id, name: c.name ?? '', privacy: c.privacy ?? 'private', members: v.members.length, createdAt: c.created_at, newest: this.newestIn(c.id), unread: v.unread })
      }
    }
    const pc = this.phoneConv()
    const phone = pc && this.isMember(pc.id, p.id) ? { conv: pc.id, newest: this.newestIn(pc.id), unread: this.view(pc, p.id).unread } : null
    const calls = this.sql
      .all<CallRow>(`SELECT * FROM space_calls WHERE kind = 'new' AND person_id = ? ORDER BY at DESC, name LIMIT ?`, p.id, NEW_CALLS_LISTED)
      .map((r) => this.callRaw(r, p))
    return { me: this.spacePerson(p), direct, channels, connected, phone, calls }
  }

  // --- Calls ---------------------------------------------------------------------------------------------------------
  // A call is a Room; the ledger instance indexes it. This is what the WORKSPACE knows about a call: whose it is and what for. A huddle
  // is made in a conversation by anyone in it (a guest included: the guests' door asks these same methods as a `session` actor), the
  // rest by a teammate. The router makes the Room between `callBegin` and `callRecord` (it is the only part that can), checks the meter
  // before it does, and a Room made for a record that then fails is a call nobody is told about: harmless, and listed in the ledger.

  private callRaw(r: CallRow, p: PersonRow): SpaceCallRaw {
    return {
      name: r.name,
      kind: r.kind,
      by: r.person_id,
      byName: this.personById(r.person_id)?.name ?? 'Deleted person',
      at: r.at,
      conv: r.conv_id,
      home: r.home,
      title: r.title,
      startsAt: r.starts_at,
      invitees: JSON.parse(r.invitees) as SpaceCallRaw['invitees'],
      mine: r.person_id === p.id,
    }
  }

  private activeConv(convId: number | null): boolean {
    return convId !== null && this.conv(convId)?.archived_at === null
  }

  /** Whether a person is among the addresses a meeting invites: by the address meet knows them by, or the one the declaration names them by. */
  private invitedTo(p: PersonRow, r: CallRow): boolean {
    const mine = new Set([p.email, this.install().personBySignIn(p.email)?.address].flatMap((a) => (a ? [a.toLowerCase()] : [])))
    return (JSON.parse(r.invitees) as SpaceCallRaw['invitees']).some((i) => i.address !== null && mine.has(i.address.toLowerCase()))
  }

  /** Why a recorded call is this person's, or null when it is not. */
  private whyVisible(p: PersonRow, r: CallRow): SpaceCallWhy | null {
    if (r.person_id === p.id) return 'started'
    if (r.kind === 'huddle' && this.activeConv(r.conv_id) && this.isMember(r.conv_id as number, p.id)) return 'conversation'
    if (r.kind === 'meeting' && ((this.activeConv(r.conv_id) && this.isMember(r.conv_id as number, p.id)) || this.invitedTo(p, r))) return 'invited'
    return null
  }

  private callRow(name: string): CallRow | null {
    return this.sql.all<CallRow>('SELECT * FROM space_calls WHERE name = ?', name)[0] ?? null
  }

  private heldCall(p: PersonRow, key: string): CallRow | null {
    const held = this.sql.all<{ result: string }>('SELECT result FROM compose_keys WHERE person_id = ? AND key = ?', p.id, `call:${key}`)[0]
    return held ? this.callRow((JSON.parse(held.result) as { call: string }).call) : null
  }

  /**
   * Step one of a keyed write that makes a call. A key that has made a call already answers that call (a repeat does nothing more). A
   * huddle is checked here too, before anything is made: the asker is in the conversation, it is not the Phone one, a direct message still
   * has its other person, and the rate limit for messages has room, because the huddle posts one. A refusal records nothing and releases the key.
   */
  callBegin(actor: Actor, key: unknown, kind: unknown, convId: unknown, now: number): CallBeginRaw {
    const p = this.resolve(actor, now)
    if (typeof key !== 'string' || !COMPOSE_KEY.test(key) || !CALL_KINDS.includes(kind as never)) throw new RoomError(400, 'bad request')
    if (kind !== 'huddle') this.requireTeammate(p)
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    const held = this.heldCall(p, key)
    if (held) return { held: this.callRaw(held, p) }
    if (kind === 'huddle') {
      if (typeof convId !== 'number' || !Number.isInteger(convId)) throw new RoomError(400, 'bad request')
      const c = this.mine(p, convId)
      if (c.kind === 'phone') throw new RoomError(404, 'There is no such conversation.')
      if (c.kind === 'dm' && this.memberIds(c.id).length < 2) throw new RoomError(409, 'That person is no longer in this workspace.')
      if (this.sendCount(p, now) >= CHAT_RATE.max) throw new RoomError(429, 'You are sending too fast. Wait a moment.')
    }
    return { held: null }
  }

  /**
   * Step two: the call exists (the router made its Room), so say whose it is and what it is for, in one step with the key's record. A huddle
   * also posts its message. Everything that can refuse is checked before the first write.
   */
  callRecord(actor: Actor, key: unknown, spec: unknown, name: unknown, link: unknown, now: number): CallRecordRaw {
    const p = this.resolve(actor, now)
    if (typeof key !== 'string' || !COMPOSE_KEY.test(key)) throw new RoomError(400, 'bad request')
    const s = (spec ?? {}) as { kind?: unknown; convId?: unknown; home?: unknown; title?: unknown; startsAt?: unknown; invitees?: unknown; booking?: unknown }
    const room = typeof name === 'string' ? normalizeRoomName(name) : null
    if (!room || !CALL_KINDS.includes(s.kind as never) || typeof link !== 'string' || link.length > 300) throw new RoomError(400, 'bad request')
    const kind = s.kind as SpaceCallRaw['kind']
    if (kind !== 'huddle') this.requireTeammate(p)
    const held = this.heldCall(p, key)
    if (held) return { repeated: true, call: this.callRaw(held, p), message: null }

    const home = typeof s.home === 'string' && s.home.trim() !== '' ? s.home.trim() : null
    if (home !== null && home.length > 320) throw new RoomError(400, 'bad request')
    const title = cleanLine(s.title, kind === 'meeting' ? 80 : 60)
    let conv: ConvRow | null = null
    if (typeof s.convId === 'number' && Number.isInteger(s.convId)) {
      conv = this.mine(p, s.convId)
      if (conv.kind === 'phone') throw new RoomError(404, 'There is no such conversation.')
    }
    let startsAt: number | null = null
    let invitees: SpaceCallRaw['invitees'] = []
    if (kind === 'huddle') {
      if (!conv) throw new RoomError(400, 'bad request')
      if (conv.kind === 'dm' && this.memberIds(conv.id).length < 2) throw new RoomError(409, 'That person is no longer in this workspace.')
      if (this.sendCount(p, now) >= CHAT_RATE.max) throw new RoomError(429, 'You are sending too fast. Wait a moment.')
    } else if (kind === 'link') {
      if (home === null || conv) throw new RoomError(400, 'bad request')
    } else if (kind === 'meeting') {
      if (title === '') throw new RoomError(400, 'A meeting needs a title.')
      if (typeof s.startsAt !== 'number' || !Number.isInteger(s.startsAt) || s.startsAt < now - MEETING_PAST_MS || s.startsAt > now + MEETING_AHEAD_MS) {
        throw new RoomError(400, 'A meeting needs a time between now and a year ahead.')
      }
      startsAt = s.startsAt
      // A booking link's call (made by `bookingCalls`, never by a person's request) is the one meeting that belongs to no conversation: it is the owner's, with its guest named.
      if (s.booking === true && conv === null && home === null) invitees = this.cleanInvitees(s.invitees)
      else if ((conv === null) === (home === null)) throw new RoomError(400, 'A meeting is made in one conversation.')
      else invitees = conv
        ? this.memberIds(conv.id)
            .filter((id) => id !== p.id)
            .flatMap((id) => {
              const who = this.personById(id)
              return who && who.status === 'active' ? [{ name: who.name, address: who.email }] : []
            })
        : this.cleanInvitees(s.invitees)
    } else if (conv || home !== null) {
      // A New call has no conversation and no home.
      throw new RoomError(400, 'bad request')
    }

    this.sql.run(
      'INSERT INTO space_calls (name, kind, person_id, at, conv_id, home, title, starts_at, invitees, booking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      room,
      kind,
      p.id,
      now,
      conv?.id ?? null,
      home,
      title === '' ? null : title,
      startsAt,
      JSON.stringify(invitees),
      kind === 'meeting' && s.booking === true && conv === null && home === null ? 1 : 0,
    )
    const message = kind === 'huddle' && conv ? this.post(p, conv, `Started a huddle: ${link}`, now, room).message : null
    this.sql.run('INSERT INTO compose_keys (person_id, key, at, result) VALUES (?, ?, ?, ?)', p.id, `call:${key}`, now, JSON.stringify({ call: room }))
    return { repeated: false, call: this.callRaw(this.callRow(room) as CallRow, p), message }
  }

  /** A booking link's call moved with its booking: its time changes, and nothing else. Only a booking's record, only the person who made it (the owner), and not one already cancelled. */
  callMove(actor: Actor, name: unknown, startsAt: unknown, now: number): void {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const r = typeof name === 'string' ? this.callRow(name) : null
    if (!r || r.booking !== 1 || r.person_id !== p.id || r.cancelled_at !== null) throw new RoomError(404, 'There is no such call.')
    if (typeof startsAt !== 'number' || !Number.isInteger(startsAt) || startsAt < now - MEETING_PAST_MS || startsAt > now + MEETING_AHEAD_MS) throw new RoomError(400, 'A meeting needs a time between now and a year ahead.')
    this.sql.run('UPDATE space_calls SET starts_at = ? WHERE name = ?', startsAt, r.name)
  }

  /** A booking link's call whose booking was cancelled: its record says so (the Room is closed by its own method). The same rules as `callMove`; cancelling twice is the same as once. */
  callCancel(actor: Actor, name: unknown, now: number): void {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const r = typeof name === 'string' ? this.callRow(name) : null
    if (!r || r.booking !== 1 || r.person_id !== p.id) throw new RoomError(404, 'There is no such call.')
    this.sql.run('UPDATE space_calls SET cancelled_at = COALESCE(cancelled_at, ?) WHERE name = ?', now, r.name)
  }

  private cleanInvitees(raw: unknown): SpaceCallRaw['invitees'] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw) || raw.length > MEETING_INVITEES_MAX) throw new RoomError(400, `A meeting invites at most ${MEETING_INVITEES_MAX} people.`)
    const seen = new Set<string>()
    const out: SpaceCallRaw['invitees'] = []
    for (const i of raw as Array<{ name?: unknown; address?: unknown }>) {
      const address = i && typeof i === 'object' && i.address !== null && i.address !== undefined ? normalizeEmail(i.address) : null
      if (i && typeof i === 'object' && i.address !== null && i.address !== undefined && address === null) throw new RoomError(400, 'An invited address is not an email address.')
      const name = i && typeof i === 'object' ? cleanLine(i.name, 80) : ""
      if (name === '' && address === null) throw new RoomError(400, 'Each person invited has a name or an address.')
      const id = address ?? name.toLowerCase()
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ name: name || (address as string), address })
    }
    return out
  }

  /**
   * How each of these calls (a name, and who the ledger says made it) stands with the asker: why it is theirs, or null when it is not, and what the
   * workspace knows of it. A call with no record here is one made before calls came to the space (by the owner, at /start), or by /start since: the ledger's maker decides.
   */
  spaceRelate(actor: Actor, entries: unknown, now: number): Array<{ name: string; why: SpaceCallWhy | null; row: SpaceCallRaw | null }> {
    const p = this.asTeammate(actor, now)
    if (!Array.isArray(entries) || entries.length > 100) throw new RoomError(400, 'bad request')
    const declared = this.install().personBySignIn(p.email)?.address ?? null
    return (entries as Array<{ name?: unknown; startedBy?: unknown }>).map((e) => {
      if (!e || typeof e.name !== 'string' || (e.startedBy !== null && typeof e.startedBy !== 'string')) throw new RoomError(400, 'bad request')
      const r = this.callRow(e.name)
      if (r) return { name: e.name, why: this.whyVisible(p, r), row: this.callRaw(r, p) }
      const own = e.startedBy === null ? this.isOwner(p) : declared !== null && e.startedBy === declared
      return { name: e.name, why: own ? ('started' as const) : null, row: null }
    })
  }

  /** The cards of these conversations (their huddles and meetings) and these homes (their call links and meetings), newest first. */
  spaceCards(actor: Actor, want: unknown, now: number): SpaceCallRaw[] {
    const p = this.asTeammate(actor, now)
    const w = (want ?? {}) as { conversationIds?: unknown; homes?: unknown }
    const ids = Array.isArray(w.conversationIds) ? w.conversationIds : []
    const homes = Array.isArray(w.homes) ? w.homes : []
    if (ids.length > CARDS_ASKED || homes.length > CARDS_ASKED || !ids.every((i) => typeof i === 'number' && Number.isInteger(i)) || !homes.every((h) => typeof h === 'string' && h.length <= 320)) {
      throw new RoomError(400, 'bad request')
    }
    const convs = (ids as number[]).filter((id) => this.activeConv(id) && this.isMember(id, p.id))
    const rows: CallRow[] = []
    if (convs.length > 0) {
      rows.push(...this.sql.all<CallRow>(`SELECT * FROM space_calls WHERE kind IN ('huddle', 'meeting') AND conv_id IN (${convs.map(() => '?').join(',')}) ORDER BY at DESC LIMIT ?`, ...convs, CARDS_LISTED))
    }
    if (homes.length > 0) {
      rows.push(...this.sql.all<CallRow>(`SELECT * FROM space_calls WHERE kind IN ('link', 'meeting') AND home IN (${homes.map(() => '?').join(',')}) ORDER BY at DESC LIMIT ?`, ...(homes as string[]), CARDS_LISTED))
    }
    return rows
      .filter((r, i) => rows.findIndex((o) => o.name === r.name) === i && this.whyVisible(p, r) !== null)
      .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name))
      .slice(0, CARDS_LISTED)
      .map((r) => this.callRaw(r, p))
  }

  /** Meetings starting in [from, until) the asker made or is invited to, soonest first. */
  spaceMeetings(actor: Actor, from: unknown, until: unknown, now: number): SpaceCallRaw[] {
    const p = this.asTeammate(actor, now)
    if (typeof from !== 'number' || typeof until !== 'number' || !Number.isFinite(from) || !Number.isFinite(until) || until < from || until - from > 400 * DAY) throw new RoomError(400, 'bad request')
    return this.sql
      .all<CallRow>(`SELECT * FROM space_calls WHERE kind = 'meeting' AND booking = 0 AND starts_at >= ? AND starts_at < ? ORDER BY starts_at, name LIMIT 500`, from, until)
      .filter((r) => this.whyVisible(p, r) !== null)
      .slice(0, MEETINGS_LISTED)
      .map((r) => this.callRaw(r, p))
  }

  /** The Phone conversation as the space draws it: a page of its messages (voicemails, missed calls, 911 notices), oldest first, and the unread count. */
  spacePhone(actor: Actor, before: unknown, now: number): SpacePhoneRaw {
    const p = this.asTeammate(actor, now)
    const c = this.phoneConv()
    if (!c || !this.isMember(c.id, p.id)) throw new RoomError(404, 'There is no such conversation.')
    if (before !== null && (typeof before !== 'number' || !Number.isInteger(before) || before < 0)) throw new RoomError(400, 'bad request')
    return { conv: c.id, unread: this.view(c, p.id).unread, ...this.history(actor, c.id, before, now) }
  }

  /** Mark the Phone conversation read up to a message; answers where the position is now. */
  spacePhoneRead(actor: Actor, upTo: unknown, now: number): { conv: number; upTo: number } {
    const p = this.asTeammate(actor, now)
    const c = this.phoneConv()
    if (!c || !this.isMember(c.id, p.id)) throw new RoomError(404, 'There is no such conversation.')
    this.markRead(actor, c.id, upTo, now)
    return { conv: c.id, upTo: this.readMark(c.id, p.id) ?? 0 }
  }

  /** A direct message's or channel's history, as `history` with the asker's id beside it. Not the Phone conversation. */
  spaceHistory(actor: Actor, convId: unknown, before: unknown, now: number): SpaceHistoryRaw {
    const p = this.asTeammate(actor, now)
    const c = this.mineForSpace(p, convId)
    if (before !== null && (typeof before !== 'number' || !Number.isInteger(before) || before < 0)) throw new RoomError(400, 'bad request')
    return { me: p.id, owner: this.isOwner(p), ...this.history(actor, c.id, before, now) }
  }

  /** A search for the space: the teammate's own conversations, or one of them. */
  spaceSearch(actor: Actor, words: unknown, convId: unknown, before: unknown, now: number, chatId?: unknown): SpaceSearchRaw {
    const p = this.asTeammate(actor, now)
    if (convId !== null && convId !== undefined) this.mineForSpace(p, convId)
    if ((before !== null && before !== undefined && (typeof before !== 'number' || !Number.isInteger(before) || before < 0)) || (convId !== null && convId !== undefined && typeof convId !== 'number')) throw new RoomError(400, 'bad request')
    if (chatId !== null && chatId !== undefined && (typeof chatId !== 'string' || chatId.length > 64)) throw new RoomError(400, 'bad request')
    return { me: p.id, owner: this.isOwner(p), ...this.search(actor, words, (convId as number | null | undefined) ?? null, (before as number | null | undefined) ?? null, now, (chatId as string | null | undefined) ?? null) }
  }

  /** One thread of a direct message or channel, as `thread` with the asker's id beside it. Not the Phone conversation. */
  spaceThread(actor: Actor, convId: unknown, messageId: unknown, now: number): SpaceHistoryRaw {
    const p = this.asTeammate(actor, now)
    const c = this.mineForSpace(p, convId)
    if (typeof messageId !== 'number' || !Number.isInteger(messageId) || messageId < 0) throw new RoomError(400, 'bad request')
    return { me: p.id, owner: this.isOwner(p), ...this.thread(actor, c.id, messageId, now), more: false }
  }

  /** Mark a conversation read up to a message id; answers where the position is now (it never moves back, and stops at the newest message). */
  spaceMarkRead(actor: Actor, convId: unknown, upTo: unknown, now: number): { conv: number; upTo: number } {
    const p = this.asTeammate(actor, now)
    const c = this.mineForSpace(p, convId)
    this.markRead(actor, c.id, upTo, now)
    const at = this.readMark(c.id, p.id) ?? 0
    return { conv: c.id, upTo: at }
  }

  /**
   * One post, once per compose key. A key whose first use POSTED is held: the repeat posts nothing, opens no direct message and
   * answers `repeated` with the first post. A first use that was refused (the text, the rate limit, a target that is not there)
   * writes nothing and records nothing, which releases the key. Everything that can refuse is checked BEFORE the first write, so a
   * refusal leaves no direct message opened either. The send and the key's record are one step, so there is no in-between state.
   */
  spacePost(actor: Actor, key: unknown, target: unknown, rawText: unknown, now: number, thread?: { replyTo?: unknown; alsoInRoom?: unknown; retryOf?: unknown }): SpacePostRaw {
    const p = this.asTeammate(actor, now)
    if (typeof key !== 'string' || !COMPOSE_KEY.test(key)) throw new RoomError(400, 'bad request')
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    const held = this.sql.all<{ result: string }>('SELECT result FROM compose_keys WHERE person_id = ? AND key = ?', p.id, key)[0]
    if (held) return { ...(JSON.parse(held.result) as { conv: number; message: WMessage }), me: p.id, owner: this.isOwner(p), repeated: true }
    const t = target as { conversationId?: unknown; personId?: unknown } | null
    if (!t || typeof t !== 'object') throw new RoomError(400, 'bad request')
    // What is sent into a connected chat is held to the service's own limit, which is longer than Meet's.
    const into = typeof t.conversationId === 'number' ? this.conv(t.conversationId) : null
    const text = this.checkedText(rawText, into?.kind === 'connected' ? SEND_MAX : CHAT_MAX)
    if (this.sendCount(p, now) >= CHAT_RATE.max) throw new RoomError(429, 'You are sending too fast. Wait a moment.')
    let convId: number
    if (t.conversationId !== undefined) {
      convId = this.mineForSpace(p, t.conversationId).id
    } else if (typeof t.personId === 'string') {
      // A first message to a person answers nothing.
      if (thread?.replyTo !== undefined && thread.replyTo !== null) throw new RoomError(400, 'bad request')
      const other = this.personById(t.personId)
      const existing = other ? this.dmBetween(p.id, other.id) : null
      if (existing && existing.archived_at === null && other?.status === 'active' && this.isMember(existing.id, p.id) && this.isMember(existing.id, other.id)) convId = existing.id
      else convId = this.openDm(actor, t.personId, now).conversation.id
    } else {
      throw new RoomError(400, 'bad request')
    }
    const { message } = this.send(actor, convId, text, now, thread)
    this.sql.run('INSERT INTO compose_keys (person_id, key, at, result) VALUES (?, ?, ?, ?)', p.id, key, now, JSON.stringify({ conv: convId, message }))
    return { repeated: false, conv: convId, message, me: p.id, owner: this.isOwner(p) }
  }

  // --- Messages and a person's own settings, for the space ---------------------------------
  // What only /start did in chat besides channel admin: the people a first direct message can go to, editing and deleting a message, and a person's own settings. Each is
  // the core's own method called as the teammate who is asking, so /start's rules and words are not written a second time. What is added is the scoping: a message in a
  // conversation the asker is not in is `not-found` in the same words as a message that is not there (the core says "no such conversation" for one and "no such message" for
  // the other, which tells a teammate which message numbers exist in a private channel), and the Phone conversation is the phone's own to delete from.

  /** A message in a conversation the asker is in, as the space may edit or delete it. The refusal for any other is one: there is no such message. */
  private messageInMyConversation(p: PersonRow, messageId: unknown): MessageRow {
    if (typeof messageId !== 'number' || !Number.isInteger(messageId) || messageId < 0) throw new RoomError(400, 'bad request')
    const row = this.sql.all<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId)[0]
    const c = row ? this.conv(row.conv_id) : null
    if (!row || !c || c.archived_at !== null || c.kind === 'phone' || !this.isMember(c.id, p.id)) throw new RoomError(404, 'There is no such message.')
    return row
  }

  /** Whether the asker has a direct message with this person that has something in it, and so a conversation to open. */
  private directWith(p: PersonRow, otherId: string): boolean {
    const dm = this.dmBetween(p.id, otherId)
    return dm !== null && dm.archived_at === null && this.isMember(dm.id, p.id) && this.isMember(dm.id, otherId) && this.maxMessageId(dm.id) > 0
  }

  /**
   * The people `openDm` would let the asker open a direct message with now: any teammate, a guest who shares a channel with them, and anyone they already have a direct
   * message with (an existing one is always open to its two people). Active people only, and not the asker. A guest who shares nothing with the asker is not listed.
   */
  spaceMessageable(actor: Actor, now: number): SpaceReachableRaw[] {
    const p = this.asTeammate(actor, now)
    return this.sql
      .all<PersonRow>(`SELECT * FROM people WHERE status = 'active' AND id != ? ORDER BY name COLLATE NOCASE, id`, p.id)
      .filter((who) => this.dmBetween(p.id, who.id) !== null || who.kind === 'teammate' || this.sharesChannel(p.id, who.id))
      .map((who) => ({ person: this.spacePerson(who), direct: this.directWith(p, who.id) }))
  }

  /** Edit one of the asker's own messages: `edit`'s rules and words. */
  spaceEdit(actor: Actor, messageId: unknown, rawText: unknown, now: number): SpaceEditedRaw {
    const p = this.asTeammate(actor, now)
    const row = this.messageInMyConversation(p, messageId)
    return { me: p.id, owner: this.isOwner(p), message: this.edit(actor, row.id, rawText, now).message }
  }

  /** Delete a message for everyone: `deleteMessage`'s rules and words (the author's own, or any in a conversation the owner is in). */
  spaceDelete(actor: Actor, messageId: unknown, now: number): { conv: number; id: number } {
    const p = this.asTeammate(actor, now)
    const row = this.messageInMyConversation(p, messageId)
    this.deleteMessage(actor, row.id, now)
    return { conv: row.conv_id, id: row.id }
  }

  private spaceMeOf(p: PersonRow): SpaceMeRaw {
    const fresh = this.personById(p.id) as PersonRow
    return { me: this.spacePerson(fresh), owner: this.isOwner(fresh), nudgesOff: fresh.nudges_off === 1, privacyAcked: fresh.acked_privacy_at !== null }
  }

  /** The asker's own settings. */
  spaceMe(actor: Actor, now: number): SpaceMeRaw {
    return this.spaceMeOf(this.asTeammate(actor, now))
  }

  /**
   * Change the asker's name in chat, or whether the nudge is wanted: `updateMe`'s rules and words. Tighter than /start in one place: `nudgesOff` must be a boolean when it is given
   * (`updateMe` reads anything else as "on", so a malformed body would switch the nudge back on), and a patch with neither is refused rather than quietly nothing.
   */
  spaceUpdateMe(actor: Actor, patch: unknown, now: number): SpaceMeRaw {
    const p = this.asTeammate(actor, now)
    const asked = patch && typeof patch === 'object' ? (patch as { name?: unknown; nudgesOff?: unknown }) : null
    if (!asked || (asked.name === undefined && asked.nudgesOff === undefined) || (asked.nudgesOff !== undefined && typeof asked.nudgesOff !== 'boolean')) throw new RoomError(400, 'bad request')
    this.updateMe(actor, { name: asked.name, nudgesOff: asked.nudgesOff }, now)
    return this.spaceMeOf(p)
  }

  /** The asker acknowledges the privacy note: `ackPrivacy`. */
  spaceAckPrivacy(actor: Actor, now: number): SpaceMeRaw {
    const p = this.asTeammate(actor, now)
    this.ackPrivacy(actor, now)
    return this.spaceMeOf(p)
  }

  // --- Channel admin for the space ----------------------------------------------------------------------------------------------
  // New channel, Invite a guest, Archive and what goes with them, asked by the space as the teammate who is asking (the same actor /start's door builds).
  // The rules are the channel methods below, called as they are; what is added here is the answer the space draws from (who is in a channel and what the asker
  // may do with each), the two writes that carry a compose key (a channel made, a guest invited), and the scoping that keeps a private channel's people from
  // anyone outside it. Compose keys are kept in `compose_keys` under a prefix of their own, so a key cannot collide with a post's or a call's.

  /** A channel the asker is in, as the space may show it: not archived, not a direct message, not the Phone conversation. Otherwise the refusal says nothing about one they may not see. */
  private channelOfMine(p: PersonRow, convId: unknown): ConvRow {
    const c = this.mineForSpace(p, convId)
    if (c.kind !== 'channel') throw new RoomError(404, 'There is no such channel.')
    return c
  }

  private channelDetail(p: PersonRow, c: ConvRow): SpaceChannelDetailRaw {
    const owner = this.isOwner(p)
    const memberIds = this.memberIds(c.id)
    const members: SpaceMemberRaw[] = []
    for (const id of memberIds) {
      const who = this.personById(id)
      if (!who) continue
      const isGuest = who.kind === 'guest'
      const dm = id === p.id ? null : this.dmBetween(p.id, id)
      members.push({
        person: this.spacePerson(who),
        invited: isGuest && who.signed_in_at === null,
        you: id === p.id,
        direct: dm !== null && dm.archived_at === null && this.isMember(dm.id, p.id) && this.maxMessageId(dm.id) > 0,
        may: {
          // As the members panel offered them: a teammate in the channel takes a guest out; the owner removes any guest, a teammate the guests they invited;
          // the owner deletes anyone but themself.
          takeOut: id !== p.id && isGuest,
          removeFromWorkspace: id !== p.id && isGuest && (owner || who.invited_by === p.id),
          deleteEverything: id !== p.id && owner,
        },
      })
    }
    const inChannel = new Set(memberIds)
    const addable = this.sql
      .all<PersonRow>(`SELECT * FROM people WHERE status = 'active' ORDER BY name COLLATE NOCASE, id`)
      .filter((who) => !inChannel.has(who.id) && this.canSee(p, who))
      .map((who) => this.spacePerson(who))
    return {
      conv: c.id,
      name: c.name ?? '',
      privacy: c.privacy ?? 'private',
      createdByMe: c.created_by === p.id,
      members,
      addable,
      // Every teammate in a channel renames, leaves, adds and invites; its maker archives it, and so does the owner.
      may: { rename: true, leave: true, archive: c.created_by === p.id || owner, add: true, invite: true, privacy: c.created_by === p.id || owner },
    }
  }

  /** A connected conversation the asker is in, as its details panel shows it. Not-found for any other conversation, and for one they are not in. */
  spaceConnected(actor: Actor, convId: unknown, now: number): SpaceConnectedDetailRaw {
    const p = this.asTeammate(actor, now)
    const c = this.mineForSpace(p, convId)
    if (c.kind !== 'connected') throw new RoomError(404, 'There is no such conversation.')
    return this.connectedDetail(p, c, now)
  }

  private connectedDetail(p: PersonRow, c: ConvRow, now: number): SpaceConnectedDetailRaw {
    const chat = this.install().connectedChat(c.source ?? '')
    const listening = chat ? this.personByEmail(chat.person) : null
    const ids = this.memberIds(c.id)
    const members = [...ids].sort((a, b) => (a === listening?.id ? -1 : b === listening?.id ? 1 : 0)).map((id) => this.personById(id)).filter((m): m is PersonRow => m !== null && m !== undefined).map((m) => this.spacePerson(m))
    return {
      conv: c.id,
      chat: this.chatTag(c.source ?? ''),
      roomKind: c.room_kind ?? 'channel',
      name: c.name ?? '',
      privacy: c.privacy ?? 'private',
      link: c.link ?? null,
      left: c.left_at !== null && c.left_at !== undefined,
      members,
      listeningAs: listening ? this.spacePerson(listening) : this.spacePerson(p),
      mayChangePrivacy: c.room_kind === 'channel' && listening?.id === p.id,
      send: this.sendFacts(p, c, now),
    }
  }

  /** A channel the asker is in, with its people. Not-found for any other, an open one included: reading one means joining it. */
  spaceChannel(actor: Actor, convId: unknown, now: number): SpaceChannelDetailRaw {
    const p = this.asTeammate(actor, now)
    return this.channelDetail(p, this.channelOfMine(p, convId))
  }

  /** The open channels the asker has not joined: a name and a count. */
  spaceBrowse(actor: Actor, now: number): SpaceBrowsableRaw[] {
    const p = this.asTeammate(actor, now)
    return this.sql
      .all<{ id: number; name: string; n: number; source: string | null }>(
        `SELECT c.id, c.name, c.source, (SELECT COUNT(*) FROM ${ALL_MEMBERS} WHERE conv_id = c.id) AS n FROM conversations c
         WHERE ${OPEN_CHANNEL} AND c.archived_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM ${ALL_MEMBERS} m WHERE m.conv_id = c.id AND m.person_id = ?)
         ORDER BY c.name COLLATE NOCASE`,
        p.id,
      )
      .map((r) => ({ conv: r.id, name: r.name, members: r.n, ...(r.source === null ? {} : { chat: this.chatTag(r.source) }) }))
  }

  private composeKey(key: unknown): string {
    if (typeof key !== 'string' || !COMPOSE_KEY.test(key)) throw new RoomError(400, 'bad request')
    return key
  }

  private heldKey<T>(p: PersonRow, held: string): T | null {
    const row = this.sql.all<{ result: string }>('SELECT result FROM compose_keys WHERE person_id = ? AND key = ?', p.id, held)[0]
    return row ? (JSON.parse(row.result) as T) : null
  }

  /**
   * Make a channel, once per key. A key that made one answers that channel (a repeat makes nothing); a refusal (a name is needed, the name is taken,
   * too many channels) records nothing, which releases the key. The channel and the key's record are one step.
   */
  spaceCreateChannel(actor: Actor, key: unknown, name: unknown, privacy: unknown, now: number): SpaceMadeRaw {
    const p = this.asTeammate(actor, now)
    const k = `channel:${this.composeKey(key)}`
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    const held = this.heldKey<{ conv: number }>(p, k)
    if (held) return { repeated: true, channel: this.channelDetail(p, this.channelOfMine(p, held.conv)) }
    const made = this.createChannel(actor, name, privacy, now)
    this.sql.run('INSERT INTO compose_keys (person_id, key, at, result) VALUES (?, ?, ?, ?)', p.id, k, now, JSON.stringify({ conv: made.conversation.id }))
    return { repeated: false, channel: this.channelDetail(p, this.channelOfMine(p, made.conversation.id)) }
  }

  /**
   * Invite a guest into a channel the asker is in, once per key. The invite's own rules decide (a teammate's address is refused, the hour's emails are
   * counted); what comes back is the one email the caller sends. A key that invited already answers the guest and no email, and says whether the first
   * email is known to have left (`spaceInviteSent` records it), pessimistically: unknown reads as not sent, so the person inviting again is a resend.
   */
  spaceInvite(actor: Actor, key: unknown, convId: unknown, rawEmail: unknown, rawName: unknown, now: number): SpaceInvitedRaw {
    const p = this.asTeammate(actor, now)
    const k = `invite:${this.composeKey(key)}`
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    const held = this.heldKey<{ conv: number; person: string; mailed: boolean }>(p, k)
    if (held) {
      const who = this.personById(held.person)
      if (who) return { repeated: true, conv: held.conv, person: this.spacePerson(who), mail: null, mailed: held.mailed }
    }
    const c = this.channelOfMine(p, convId)
    const done = this.invite(actor, c.id, rawEmail, rawName, now)
    this.sql.run('INSERT INTO compose_keys (person_id, key, at, result) VALUES (?, ?, ?, ?)', p.id, k, now, JSON.stringify({ conv: c.id, person: done.person.id, mailed: false }))
    const guest = this.personById(done.person.id) as PersonRow
    return { repeated: false, conv: c.id, person: this.spacePerson(guest), mail: done.mail, mailed: false }
  }

  /** Record whether the invitation's email left, for a repeat of the key to say. Best effort: nothing depends on it. */
  spaceInviteSent(actor: Actor, key: unknown, mailed: unknown, now: number): { ok: true } {
    const p = this.asTeammate(actor, now)
    const k = `invite:${this.composeKey(key)}`
    const held = this.heldKey<{ conv: number; person: string; mailed: boolean }>(p, k)
    if (held) this.sql.run('UPDATE compose_keys SET result = ? WHERE person_id = ? AND key = ?', JSON.stringify({ ...held, mailed: mailed === true }), p.id, k)
    return { ok: true }
  }

  /**
   * One change to a channel: the channel method of that name, with its rules and its words. `archive` is asked in a channel the asker is in; `remove-guest` and `delete-person` in a channel
   * the asker is in with the person, as the members panel offered them, so a person who is in no channel of the asker's is not found. Answers the channel as it
   * stands, or null when the asker is no longer in it (they left it, it was archived).
   */
  spaceChange(actor: Actor, convId: unknown, change: SpaceChangeRaw, now: number): { conv: number; channel: SpaceChannelDetailRaw | null; connected?: SpaceConnectedDetailRaw } {
    const p = this.asTeammate(actor, now)
    if (typeof convId !== 'number' || !Number.isInteger(convId) || !change || typeof change !== 'object') throw new RoomError(400, 'bad request')
    const person = (change as { personId?: unknown }).personId
    switch (change.do) {
      case 'join':
        this.joinChannel(actor, convId, now)
        break
      case 'leave':
        this.leaveChannel(actor, convId, now)
        break
      case 'archive':
        // As remove-guest and delete-person: in a channel the asker is in. The core would let the owner archive a private channel he is not in (the id is all it asks), which /start's page
        // could not reach, so the space does not offer it either.
        this.channelOfMine(p, convId)
        this.archiveChannel(actor, convId, now)
        break
      case 'rename':
        this.renameChannel(actor, convId, change.name, now)
        break
      case 'privacy':
        this.mineForSpace(p, convId)
        this.setPrivacy(actor, convId, change.privacy, now)
        break
      case 'add':
        this.addMember(actor, convId, person as string, now)
        break
      case 'take-out':
        this.removeMember(actor, convId, person as string, now)
        break
      case 'remove-guest':
      case 'delete-person': {
        const c = this.channelOfMine(p, convId)
        if (typeof person !== 'string' || !this.isMember(c.id, person)) throw new RoomError(404, 'That person is not in this channel.')
        if (change.do === 'remove-guest') this.removePerson(actor, person, now)
        else this.deletePerson(actor, person, now)
        break
      }
      default:
        throw new RoomError(400, 'bad request')
    }
    const c = this.conv(convId)
    const still = c && c.kind === 'channel' && c.archived_at === null && this.isMember(c.id, p.id)
    return { conv: convId, channel: still ? this.channelDetail(p, c) : null, ...(c && c.kind === 'connected' && c.archived_at === null && this.isMember(c.id, p.id) ? { connected: this.connectedDetail(p, c, now) } : {}) }
  }

  // --- Channels ----------------------------------------------------------------

  private addToConversation(convId: number, personId: string, addedBy: string | null, now: number): void {
    // History from before you came is not unread. A connected conversation's people are in its own table.
    this.sql.run(
      `INSERT OR IGNORE INTO ${this.conv(convId)?.kind === 'connected' ? 'chat_members' : 'conv_members'} (conv_id, person_id, added_by, added_at, last_read) VALUES (?, ?, ?, ?, ?)`,
      convId,
      personId,
      addedBy,
      now,
      this.maxMessageId(convId),
    )
  }

  private structure(convId: number | null, why: StructureWhy, now: number, o: { person?: string; subject?: string } = {}): void {
    this.change('structure', now, {
      ...(convId === null ? {} : { conv: convId }),
      ...(o.subject ? { subject: o.subject } : {}),
      data: { conv: convId, why, ...(o.person ? { person: o.person } : {}) },
    })
  }

  private channelNameTaken(name: string, exceptId = 0): boolean {
    return (
      this.sql.all(`SELECT 1 FROM conversations WHERE kind = 'channel' AND archived_at IS NULL AND lower(name) = lower(?) AND id != ?`, name, exceptId).length > 0
    )
  }

  createChannel(actor: Actor, rawName: unknown, privacy: unknown, now: number): { conversation: ConversationView } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const name = cleanChannelName(rawName)
    if (name === '') throw new RoomError(400, 'Give the channel a name.')
    if (privacy !== 'open' && privacy !== 'private') throw new RoomError(400, 'A channel is open or private.')
    if (this.channelNameTaken(name)) throw new RoomError(409, 'There is already a channel with that name.')
    const count = this.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM conversations WHERE kind = 'channel' AND archived_at IS NULL`)[0]?.n ?? 0
    if (count >= CHANNELS_MAX) throw new RoomError(409, 'There are too many channels. Archive one first.')
    const row = this.sql.all<{ id: number }>(
      `INSERT INTO conversations (kind, name, privacy, created_by, created_at) VALUES ('channel', ?, ?, ?, ?) RETURNING id`,
      name,
      privacy,
      p.id,
      now,
    )[0] as { id: number }
    this.addToConversation(row.id, p.id, p.id, now)
    this.structure(row.id, 'created', now)
    return { conversation: this.view(this.conv(row.id) as ConvRow, p.id) }
  }

  private openChannel(convId: number): ConvRow {
    const c = this.conv(convId)
    if (!c || (c.kind !== 'channel' && !(c.kind === 'connected' && c.room_kind === 'channel')) || c.archived_at !== null) throw new RoomError(404, 'There is no such channel.')
    return c
  }

  joinChannel(actor: Actor, convId: number, now: number): { conversation: ConversationView } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.openChannel(convId)
    // A private channel does not exist for someone who is not in it.
    if (c.privacy !== 'open') throw new RoomError(404, 'There is no such channel.')
    if (!this.isMember(c.id, p.id)) {
      this.addToConversation(c.id, p.id, p.id, now)
      this.structure(c.id, 'joined', now, { person: p.id, subject: p.id })
    }
    return { conversation: this.view(c, p.id) }
  }

  leaveChannel(actor: Actor, convId: number, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.mine(p, convId)
    if (c.kind === 'connected' && c.room_kind === 'channel') {
      // A teammate who joined an Open channel of a chat leaves it; the people the company's list puts on it (added by nobody) stay on it, as that list says.
      const held = this.sql.all<{ added_by: string | null }>('SELECT added_by FROM chat_members WHERE conv_id = ? AND person_id = ?', c.id, p.id)[0]
      if (!held || held.added_by === null) throw new RoomError(403, 'The company list puts you on this channel, so you stay on it.')
      this.sql.run('DELETE FROM chat_members WHERE conv_id = ? AND person_id = ?', c.id, p.id)
      this.structure(c.id, 'left', now, { person: p.id, subject: p.id })
      return { ok: true }
    }
    if (c.kind !== 'channel') throw new RoomError(400, c.kind === 'phone' ? 'The Phone conversation cannot be left.' : c.kind === 'connected' ? 'A direct message or a group chat of another chat service cannot be left here.' : 'A direct message cannot be left.')
    this.sql.run('DELETE FROM conv_members WHERE conv_id = ? AND person_id = ?', c.id, p.id)
    this.structure(c.id, 'left', now, { person: p.id, subject: p.id })
    return { ok: true }
  }

  renameChannel(actor: Actor, convId: number, rawName: unknown, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.mine(p, convId)
    if (c.kind !== 'channel') throw new RoomError(400, 'Only a channel has a name.')
    const name = cleanChannelName(rawName)
    if (name === '') throw new RoomError(400, 'Give the channel a name.')
    if (this.channelNameTaken(name, c.id)) throw new RoomError(409, 'There is already a channel with that name.')
    this.sql.run('UPDATE conversations SET name = ? WHERE id = ?', name, c.id)
    this.structure(c.id, 'renamed', now)
    return { ok: true }
  }

  /** The channel's maker archives it, and so does the Owner (any channel, though he reads only his own). */
  archiveChannel(actor: Actor, convId: number, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.openChannel(convId)
    // A private channel does not exist for a teammate who is not in it, unless he is the Owner.
    if (c.privacy === 'private' && !this.isMember(c.id, p.id) && !this.isOwner(p)) throw new RoomError(404, 'There is no such channel.')
    if (!(c.created_by === p.id && this.isMember(c.id, p.id)) && !this.isOwner(p)) throw new RoomError(403, `Only the person who made a channel, or ${this.ownerName()}, can archive it.`)
    const audience = this.memberIds(c.id)
    this.sql.run('UPDATE conversations SET archived_at = ? WHERE id = ?', now, c.id)
    // Told to the people in it before they are dropped from the list; the memberships stay with the history.
    this.change('structure', now, { conv: c.id, data: { conv: c.id, why: 'archived' }, to: audience })
    // A guest whose last channel this was is removed from the workspace, as when they are taken out of it.
    for (const id of audience) {
      const who = this.personById(id)
      if (who?.kind === 'guest' && who.status === 'active' && this.channelCount(id) === 0) this.dropPerson(who, now, false)
    }
    return { ok: true }
  }

  /**
   * Switch a channel between Private and Open: its maker while in it, and the owner, the same rule as archiving. Made Open, every teammate receives the change and the channel shows in their Browse; made Private it leaves
   * their Browse and everyone in it stays. Recorded in the audit with who and when, never a word of a message. A channel already so is left alone.
   */
  setPrivacy(actor: Actor, convId: number, privacy: unknown, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    if (privacy !== 'open' && privacy !== 'private') throw new RoomError(400, 'A channel is open or private.')
    const c = this.conv(convId)
    if (!c || c.archived_at !== null || (c.kind !== 'channel' && c.kind !== 'connected') || !this.isMember(c.id, p.id)) throw new RoomError(404, 'There is no such channel.')
    if (c.kind === 'connected') {
      // A connected channel is switched by the person its chat listens as, and no one else; a direct message and a group chat are never open.
      if (c.room_kind !== 'channel') throw new RoomError(403, 'A direct message or a group chat is never open to everyone.')
      const chat = this.install().connectedChat(c.source ?? '')
      if (!chat || this.personByEmail(chat.person)?.id !== p.id) throw new RoomError(403, `Only ${chat ? this.personByEmail(chat.person)?.name ?? 'the person this chat listens as' : 'the person this chat listens as'} can change who can see it.`)
    } else if (!(c.created_by === p.id) && !this.isOwner(p)) {
      throw new RoomError(403, `Only the person who made a channel, or ${this.ownerName()}, can change who can see it.`)
    }
    if ((c.privacy ?? 'private') === privacy) return { ok: true }
    this.sql.run('UPDATE conversations SET privacy = ? WHERE id = ?', privacy, c.id)
    this.sql.run('INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, ?, ?, NULL)', now, c.source ?? null, c.id, p.id, privacy === 'open' ? 'open' : 'private')
    const teammates = this.sql.all<{ id: string }>(`SELECT id FROM people WHERE kind = 'teammate' AND status = 'active'`).map((r) => r.id)
    this.change('structure', now, { conv: c.id, to: [...this.memberIds(c.id), ...teammates], data: { conv: c.id, why: 'privacy' satisfies StructureWhy } })
    return { ok: true }
  }

  /** How many channels (not direct messages) that are not archived this person is in. */
  private channelCount(personId: string): number {
    return (
      this.sql.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM conv_members m JOIN conversations c ON c.id = m.conv_id WHERE m.person_id = ? AND c.kind = 'channel' AND c.archived_at IS NULL`,
        personId,
      )[0]?.n ?? 0
    )
  }

  /** A teammate in a channel adds a teammate, or a guest they can see. */
  addMember(actor: Actor, convId: number, personId: string, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.mine(p, convId)
    if (c.kind !== 'channel') throw new RoomError(400, 'People are added to a channel.')
    const target = typeof personId === 'string' ? this.personById(personId) : null
    if (!target || target.status !== 'active' || !this.canSee(p, target)) throw new RoomError(404, 'There is no such person.')
    if (!this.isMember(c.id, target.id)) {
      this.addToConversation(c.id, target.id, p.id, now)
      this.structure(c.id, 'added', now, { person: target.id, subject: target.id })
    }
    return { ok: true }
  }

  /** A teammate in a channel takes a guest out of it. A guest left in no channel is removed from the workspace. */
  removeMember(actor: Actor, convId: number, personId: string, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.mine(p, convId)
    if (c.kind !== 'channel') throw new RoomError(400, 'People are removed from a channel.')
    const target = typeof personId === 'string' ? this.personById(personId) : null
    if (!target || !this.isMember(c.id, target.id)) throw new RoomError(404, 'That person is not in this channel.')
    if (target.kind !== 'guest') throw new RoomError(403, 'A teammate leaves a channel on their own.')
    this.sql.run('DELETE FROM conv_members WHERE conv_id = ? AND person_id = ?', c.id, target.id)
    this.structure(c.id, 'removed', now, { person: target.id, subject: target.id })
    if (this.channelCount(target.id) === 0) this.dropPerson(target, now, false)
    return { ok: true }
  }

  /**
   * Add a guest by name and address to a channel the teammate is in. The router sends the one email this returns;
   * the core only decides it is allowed and counts it. A teammate's address is refused: add that person instead.
   */
  invite(actor: Actor, convId: number, rawEmail: unknown, rawName: unknown, now: number): { person: PersonView; mail: InviteMail } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const c = this.mine(p, convId)
    if (c.kind !== 'channel') throw new RoomError(400, 'Guests are invited to a channel.')
    const email = normalizeEmail(rawEmail)
    if (!email) throw new RoomError(400, 'That does not look like an email address.')
    const name = typeof rawName === 'string' ? cleanName(rawName) : ''
    if (typeof rawName !== 'string' || rawName.trim() === '') throw new RoomError(400, 'Give the guest a name.')
    const existing = this.personByEmail(email)
    if (this.onList(email) || existing?.kind === 'teammate') {
      throw new RoomError(409, `That address belongs to a ${this.install().company.name} person. Add them to the channel instead.`)
    }
    if (this.sendsInLastHour(now) >= SENDS_PER_HOUR) throw new RoomError(429, 'meet has sent as many emails as it may this hour. Try again later.')
    let guest = existing
    if (!guest) {
      const id = newId()
      this.sql.run(`INSERT INTO people (id, email, name, kind, status, invited_by, created_at) VALUES (?, ?, ?, 'guest', 'active', ?, ?)`, id, email, name, p.id, now)
      guest = this.personById(id) as PersonRow
    } else if (guest.status !== 'active') {
      this.sql.run(`UPDATE people SET status = 'active', name = ?, invited_by = ? WHERE id = ?`, name, p.id, guest.id)
      guest = this.personById(guest.id) as PersonRow
    }
    this.sql.run(`INSERT INTO mail_log (at, email, kind) VALUES (?, ?, 'invite')`, now, email)
    if (!this.isMember(c.id, guest.id)) {
      this.addToConversation(c.id, guest.id, p.id, now)
      this.structure(c.id, 'added', now, { person: guest.id, subject: guest.id })
    }
    return { person: this.personView(guest, true), mail: { to: email, inviter: p.name, channel: c.name ?? '' } }
  }

  // --- Direct messages -----------------------------------------------------------

  /** Open the direct message with someone you can see (making it the first time). It is one to one. */
  openDm(actor: Actor, personId: string, now: number): { conversation: ConversationView } {
    const p = this.resolve(actor, now)
    const other = typeof personId === 'string' ? this.personById(personId) : null
    if (!other || other.id === p.id || other.status !== 'active') throw new RoomError(404, 'There is no such person.')
    const existing = this.dmBetween(p.id, other.id)
    if (!existing) {
      // A teammate may open one with any teammate or a guest they share a channel with; a guest with the people
      // they share a channel with. An existing one is always open to its two people (above).
      const allowed = p.kind === 'teammate' && other.kind === 'teammate' ? true : this.sharesChannel(p.id, other.id)
      if (!allowed) throw new RoomError(404, 'There is no such person.')
    }
    const [a, b] = p.id < other.id ? [p.id, other.id] : [other.id, p.id]
    let id = existing?.id
    if (id === undefined) {
      id = (this.sql.all<{ id: number }>(`INSERT INTO conversations (kind, created_by, created_at, dm_a, dm_b) VALUES ('dm', ?, ?, ?, ?) RETURNING id`, p.id, now, a, b)[0] as { id: number }).id
    }
    for (const who of [p.id, other.id]) {
      if (!this.isMember(id, who)) this.addToConversation(id, who, p.id, now)
    }
    this.structure(id, 'created', now)
    return { conversation: this.view(this.conv(id) as ConvRow, p.id) }
  }

  private dmBetween(x: string, y: string): ConvRow | null {
    const [a, b] = x < y ? [x, y] : [y, x]
    return this.sql.all<ConvRow>(`SELECT * FROM conversations WHERE kind = 'dm' AND dm_a = ? AND dm_b = ?`, a, b)[0] ?? null
  }

  // --- Me -------------------------------------------------------------------------

  updateMe(actor: Actor, patch: { name?: unknown; nudgesOff?: unknown }, now: number): { me: MeView } {
    const p = this.resolve(actor, now)
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || patch.name.trim() === '') throw new RoomError(400, 'Your name cannot be empty.')
      this.sql.run('UPDATE people SET name = ? WHERE id = ?', cleanName(patch.name), p.id)
    }
    if (patch.nudgesOff !== undefined) this.sql.run('UPDATE people SET nudges_off = ? WHERE id = ?', patch.nudgesOff === true ? 1 : 0, p.id)
    return { me: this.meView(this.personById(p.id) as PersonRow) }
  }

  ackPrivacy(actor: Actor, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.sql.run('UPDATE people SET acked_privacy_at = ? WHERE id = ? AND acked_privacy_at IS NULL', now, p.id)
    return { ok: true }
  }

  // --- Removing and deleting people -----------------------------------------------

  /** Ends the person's sessions and sockets and takes them out of every conversation; their messages stay under their name. */
  private dropPerson(target: PersonRow, now: number, purge: boolean): void {
    const convs = this.sql.all<{ conv_id: number }>('SELECT conv_id FROM conv_members WHERE person_id = ?', target.id).map((r) => r.conv_id)
    const touched = new Set(convs)
    if (purge) {
      for (const r of this.sql.all<{ conv_id: number }>('SELECT DISTINCT conv_id FROM messages WHERE person_id = ?', target.id)) touched.add(r.conv_id)
      const ids = this.sql.all<{ id: number }>('SELECT id FROM messages WHERE person_id = ?', target.id).map((r) => r.id)
      for (const id of ids) this.sql.run('DELETE FROM changes WHERE ref = ?', id)
      this.sql.run('DELETE FROM messages WHERE person_id = ?', target.id)
    }
    // The people left in each conversation are told after the person is out of it.
    this.sql.run('DELETE FROM conv_members WHERE person_id = ?', target.id)
    this.sql.run('DELETE FROM chat_members WHERE person_id = ?', target.id)
    this.sql.run('DELETE FROM compose_keys WHERE person_id = ?', target.id)
    this.sql.run('DELETE FROM guest_sessions WHERE person_id = ?', target.id)
    this.sql.run('DELETE FROM tickets WHERE person_id = ?', target.id)
    this.sql.run('DELETE FROM codes WHERE email = ?', target.email)
    if (purge) {
      // A deletion request: the name and address go too, so nothing of the person is kept.
      this.sql.run(`UPDATE people SET status = 'removed', name = 'Deleted person', email = ? WHERE id = ?`, `deleted-${target.id}@invalid`, target.id)
    } else {
      this.sql.run(`UPDATE people SET status = 'removed' WHERE id = ?`, target.id)
    }
    this.outbox.push({ t: 'close', person: target.id, code: 4403, reason: 'You were removed.' })
    for (const id of touched) this.structure(id, purge ? 'purged' : 'removed', now, { person: target.id, subject: target.id })
  }

  /** Remove a guest from the workspace: the Owner any guest, a teammate a guest they invited. */
  removePerson(actor: Actor, personId: string, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    this.requireTeammate(p)
    const target = typeof personId === 'string' ? this.personById(personId) : null
    if (!target || target.status !== 'active') throw new RoomError(404, 'There is no such person.')
    if (target.kind !== 'guest') throw new RoomError(403, `A ${this.install().company.name} person is removed by taking them off the list.`)
    if (!this.isOwner(p) && target.invited_by !== p.id) throw new RoomError(403, 'You can remove only a guest you invited.')
    this.dropPerson(target, now, false)
    return { ok: true }
  }

  /** Delete a person and everything they wrote, on request. Only the Owner. */
  deletePerson(actor: Actor, personId: string, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    if (!this.isOwner(p)) throw new RoomError(403, `Only ${this.ownerName()} can delete a person.`)
    const target = typeof personId === 'string' ? this.personById(personId) : null
    if (!target || target.id === p.id) throw new RoomError(404, 'There is no such person.')
    this.dropPerson(target, now, true)
    return { ok: true }
  }

  // --- The guests' door: codes and sessions ---------------------------------------

  /** Rows older than the longest limit (a day) are of no use; the cron drops them. */
  private pruneMailLog(now: number): void {
    this.sql.run('DELETE FROM mail_log WHERE at < ?', now - DAY - HOUR)
  }

  /** Every kind of email counts against the one hourly allowance: codes, invitations, nudges and voicemail notices. */
  private sendsInLastHour(now: number): number {
    return this.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM mail_log WHERE kind IN ('code', 'invite', 'nudge', 'voicemail') AND at > ?`, now - HOUR)[0]?.n ?? 0
  }

  private logged(email: string, kind: 'code' | 'wrong', since: number): number {
    return this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM mail_log WHERE email = ? AND kind = ? AND at > ?', email, kind, since)[0]?.n ?? 0
  }

  /** An address with too many wrong codes in the last hour is shut for the rest of it, whatever code it is sent. */
  private lockedOut(email: string, now: number): boolean {
    return this.logged(email, 'wrong', now - HOUR) >= WRONG_CODES_LOCK
  }

  /**
   * Asking for a code. The reply is the same for every address, whatever happens: an address nobody invited, a
   * teammate's, a removed guest's, a real guest's, and a real guest who has asked too often. `send` tells the router
   * whether to email, and the router tells the page nothing different. Nothing is refused out loud, so no limit tells
   * a stranger who is invited. An address that is not an invited guest costs one indexed read and no write; the router's
   * per-IP limit (workspace-routes.ts) is what stops a flood of them.
   *
   * For a real guest: at most 5 codes an hour and 10 a day to one address (a stranger cannot use it to fill someone's
   * inbox), no new code after 10 wrong ones in an hour (a new code does not reset that), and 50 emails an hour in all.
   */
  requestCode(rawEmail: unknown, codeHash: string, now: number): { send: boolean } {
    const email = normalizeEmail(rawEmail)
    if (!email) throw new RoomError(400, 'That does not look like an email address.')
    const p = this.personByEmail(email)
    if (!p || p.kind !== 'guest' || p.status !== 'active' || this.onList(email)) return { send: false }
    if (this.lockedOut(email, now)) return { send: false }
    if (this.logged(email, 'code', now - HOUR) >= CODES_PER_ADDRESS_PER_HOUR) return { send: false }
    if (this.logged(email, 'code', now - DAY) >= CODES_PER_ADDRESS_PER_DAY) return { send: false }
    if (this.sendsInLastHour(now) >= SENDS_PER_HOUR) return { send: false }
    this.sql.run(
      `INSERT INTO codes (email, code_hash, expires_at, tries) VALUES (?, ?, ?, 0)
       ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0`,
      email,
      codeHash,
      now + CODE_TTL_MS,
    )
    this.sql.run(`INSERT INTO mail_log (at, email, kind) VALUES (?, ?, 'code')`, now, email)
    return { send: true }
  }

  /**
   * Entering a code: right once, within 10 minutes, not after 5 wrong ones on it, and not at all while the address is
   * locked out by wrong ones across codes. Only a wrong code against a live one writes anything. The router has
   * already made the session's hash.
   */
  verifyCode(rawEmail: unknown, codeHash: string, sessionHash: string, label: string, now: number): { sessionId: string; expiresAt: number } {
    const refuse = () => new RoomError(401, 'That code did not work. Ask for a new one.')
    const email = normalizeEmail(rawEmail)
    if (!email) throw refuse()
    const row = this.sql.all<{ code_hash: string; expires_at: number; tries: number }>('SELECT code_hash, expires_at, tries FROM codes WHERE email = ?', email)[0]
    if (!row) throw refuse()
    if (row.expires_at <= now) {
      this.sql.run('DELETE FROM codes WHERE email = ?', email)
      throw refuse()
    }
    if (this.lockedOut(email, now)) throw refuse()
    if (row.code_hash !== codeHash) {
      this.sql.run(`INSERT INTO mail_log (at, email, kind) VALUES (?, ?, 'wrong')`, now, email)
      if (row.tries + 1 >= CODE_TRIES) this.sql.run('DELETE FROM codes WHERE email = ?', email)
      else this.sql.run('UPDATE codes SET tries = tries + 1 WHERE email = ?', email)
      throw refuse()
    }
    this.sql.run('DELETE FROM codes WHERE email = ?', email)
    const p = this.personByEmail(email)
    if (!p || p.kind !== 'guest' || p.status !== 'active' || this.onList(email)) throw refuse()
    const id = newId()
    const expiresAt = now + GUEST_SESSION_MS
    this.sql.run('INSERT INTO guest_sessions (id, person_id, token_hash, created_at, last_used_at, expires_at, label) VALUES (?, ?, ?, ?, ?, ?, ?)', id, p.id, sessionHash, now, now, expiresAt, label.slice(0, 80))
    if (p.signed_in_at === null) this.sql.run('UPDATE people SET signed_in_at = ? WHERE id = ?', now, p.id)
    return { sessionId: id, expiresAt }
  }

  /** A guest's signed-in devices. `current` marks the one asking. */
  sessions(actor: Actor, now: number): { sessions: Array<{ id: string; label: string; createdAt: number; lastUsedAt: number; current: boolean }> } {
    const p = this.resolve(actor, now)
    if (actor.via !== 'session') throw new RoomError(403, 'Only a guest has devices to sign out.')
    const rows = this.sql.all<{ id: string; label: string; created_at: number; last_used_at: number; token_hash: string }>(
      'SELECT id, label, created_at, last_used_at, token_hash FROM guest_sessions WHERE person_id = ? AND expires_at > ? ORDER BY last_used_at DESC',
      p.id,
      now,
    )
    return { sessions: rows.map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at, current: r.token_hash === actor.hash })) }
  }

  /** Sign one of a guest's own devices out: its socket closes at once. */
  endSession(actor: Actor, sessionId: string, now: number): { ok: true } {
    const p = this.resolve(actor, now)
    if (actor.via !== 'session') throw new RoomError(403, 'Only a guest has devices to sign out.')
    const gone = this.sql.all<{ id: string }>('DELETE FROM guest_sessions WHERE id = ? AND person_id = ? RETURNING id', sessionId, p.id)
    if (gone.length === 0) throw new RoomError(404, 'There is no such device.')
    this.sql.run('DELETE FROM tickets WHERE session_id = ?', sessionId)
    this.outbox.push({ t: 'close', person: p.id, code: 4401, reason: 'You were signed out.', session: sessionId })
    return { ok: true }
  }

  /** This device signs out. */
  signOut(actor: Actor, now: number): { ok: true } {
    this.resolve(actor, now)
    if (actor.via !== 'session') throw new RoomError(403, 'Only a guest signs out here.')
    const s = this.sql.all<{ id: string }>('SELECT id FROM guest_sessions WHERE token_hash = ?', actor.hash)[0]
    if (s) this.endSession(actor, s.id, now)
    return { ok: true }
  }

  // --- Sockets ----------------------------------------------------------------------

  /**
   * A ticket for one socket, made at either door. The router made the hash. It names the person and when their
   * sign-in ends: a guest's session expiry, a teammate's assertion expiry (`accessEndsAt`).
   */
  issueTicket(actor: Actor, ticketHash: string, accessEndsAt: number, now: number): { endsAt: number } {
    const p = this.resolve(actor, now)
    this.sql.run('DELETE FROM tickets WHERE expires_at <= ?', now)
    let endsAt = accessEndsAt
    let sessionId: string | null = null
    if (actor.via === 'session') {
      const s = this.sql.all<{ id: string; expires_at: number }>('SELECT id, expires_at FROM guest_sessions WHERE token_hash = ?', actor.hash)[0]
      if (!s) throw new RoomError(401, 'You are signed out.')
      endsAt = s.expires_at
      sessionId = s.id
    } else if (actor.via === 'socket') {
      throw new RoomError(403, 'No.')
    }
    this.sql.run('INSERT INTO tickets (hash, person_id, session_id, ends_at, expires_at) VALUES (?, ?, ?, ?, ?)', ticketHash, p.id, sessionId, endsAt, now + TICKET_TTL_MS)
    return { endsAt }
  }

  /** Spend a ticket: once, within 60 seconds, for a person still in the workspace. */
  redeemTicket(ticketHash: string, now: number): { person: string; session: string | null; endsAt: number } {
    const t = this.sql.all<{ person_id: string; session_id: string | null; ends_at: number; expires_at: number }>('DELETE FROM tickets WHERE hash = ? RETURNING person_id, session_id, ends_at, expires_at', ticketHash)[0]
    if (!t || t.expires_at <= now || t.ends_at <= now) throw new RoomError(401, 'That ticket is not good.')
    const p = this.personById(t.person_id)
    if (!p || p.status !== 'active') throw new RoomError(401, 'That ticket is not good.')
    return { person: p.id, session: t.session_id, endsAt: t.ends_at }
  }

  // --- Timed work: the cron's questions -----------------------------------------------

  /**
   * Tidy up, and sync the teammate list into the people: a teammate taken off the list becomes a former teammate
   * (their sockets close, and the person stays with their messages), and a guest whose address is now on the list
   * loses the guest door. Also drops what has expired.
   */
  maintain(now: number): { former: number } {
    let former = 0
    for (const p of this.sql.all<PersonRow>(`SELECT * FROM people WHERE status = 'active' AND kind = 'teammate'`)) {
      if (!this.onList(p.email)) {
        this.sql.run(`UPDATE people SET status = 'former' WHERE id = ?`, p.id)
        this.outbox.push({ t: 'close', person: p.id, code: 4403, reason: `You are no longer on the ${this.install().company.name} list.` })
        former += 1
      }
    }
    for (const p of this.sql.all<PersonRow>(`SELECT * FROM people WHERE status = 'active' AND kind = 'guest'`)) {
      if (this.onList(p.email)) this.outbox.push({ t: 'close', person: p.id, code: 4401, reason: `Sign in through ${this.install().company.name}.` })
    }
    const cutoff = now - CHANGES_KEEP_MS
    const dropped = this.sql.all<{ m: number | null }>('SELECT MAX(seq) AS m FROM changes WHERE at < ?', cutoff)[0]?.m
    if (dropped) {
      this.sql.run('DELETE FROM changes WHERE seq <= ?', dropped)
      this.sql.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = MAX(value, excluded.value)', 'pruned_through', dropped)
    }
    this.sql.run('DELETE FROM tickets WHERE expires_at <= ?', now)
    this.sql.run('DELETE FROM codes WHERE expires_at <= ?', now)
    this.sql.run('DELETE FROM guest_sessions WHERE expires_at <= ?', now)
    this.sql.run('DELETE FROM compose_keys WHERE at <= ?', now - COMPOSE_KEY_KEPT_MS)
    this.pruneMailLog(now)
    // The search index is filled a batch a sweep. A fault in it never stops the sweep's other work (the unread nudges): the next sweep tries again, and a search says it is still indexing meanwhile.
    try {
      fillIndex(this.sql)
    } catch (err) {
      console.warn('meet: the search index could not be filled this sweep:', err instanceof Error ? err.message : String(err))
    }
    // A send nobody took, or that was offered and never answered, moves on with the clock even when no page is open.
    try {
      this.sweepAllSends(now)
    } catch (err) {
      console.warn('meet: the sends could not be swept:', err instanceof Error ? err.message : String(err))
    }
    return { former }
  }

  /**
   * Who is owed an email: a person with a direct message unread for 15 minutes, nobody who has the space open (a guest's open socket on this object: `online`, their ids; a teammate's page on ANY tab: `openAddresses`,
   * asked of the space's live object by the adapter), no nudge in the last hour, and nudges not turned off. One per person, naming who wrote and how many.
   * Only messages newer than the person's last nudge count, so a waiting message is told once: one episode, one email,
   * not one an hour for ever. Channels never. Nudges share the hourly email allowance (a few places are kept back for
   * sign-in codes). The text of a message is not read here, let alone returned.
   */
  dueNudges(now: number, online: string[], openAddresses: string[] = []): NudgeDue[] {
    const budget = SENDS_PER_HOUR - NUDGE_RESERVE - this.sendsInLastHour(now)
    if (budget <= 0) return []
    const away = new Set(online)
    const open = new Set(openAddresses.map((a) => a.trim().toLowerCase()))
    const due: NudgeDue[] = []
    const people = this.sql.all<PersonRow>(`SELECT * FROM people WHERE status = 'active' AND nudges_off = 0 AND last_nudge_at <= ?`, now - NUDGE_EVERY_MS)
    for (const p of people) {
      if (away.has(p.id) || open.has(p.email.trim().toLowerCase())) continue
      const rows = this.sql.all<{ person_id: string; n: number; oldest: number }>(
        `SELECT m.person_id AS person_id, COUNT(*) AS n, MIN(m.at) AS oldest
         FROM messages m JOIN conversations c ON c.id = m.conv_id JOIN conv_members cm ON cm.conv_id = c.id AND cm.person_id = ?
         WHERE c.kind = 'dm' AND c.archived_at IS NULL AND m.id > cm.last_read AND m.person_id != ? AND m.at > ?
         GROUP BY m.person_id`,
        p.id,
        p.id,
        p.last_nudge_at,
      )
      if (rows.length === 0 || Math.min(...rows.map((r) => r.oldest)) > now - NUDGE_AFTER_MS) continue
      const senders = rows.map((r) => ({ name: this.personById(r.person_id)?.name ?? 'Someone', count: r.n }))
      due.push({ person: p.id, email: p.email, name: p.name, kind: p.kind, senders, total: senders.reduce((a, s) => a + s.count, 0) })
      if (due.length >= budget) break
    }
    return due
  }

  /** The cron's one call: tidy up, then say who is owed a nudge. One request to the object every 5 minutes, not two. */
  sweep(now: number, online: string[], openAddresses: string[] = []): NudgeDue[] {
    this.maintain(now)
    return this.dueNudges(now, online, openAddresses)
  }

  /** The router sent these: each is told no more about those messages, and counts against the hour's emails. */
  nudgeSent(personIds: string[], now: number): void {
    for (const id of personIds) {
      this.sql.run('UPDATE people SET last_nudge_at = ? WHERE id = ?', now, id)
      this.sql.run(`INSERT INTO mail_log (at, email, kind) VALUES (?, (SELECT email FROM people WHERE id = ?), 'nudge')`, now, id)
    }
  }
}

// ---------------------------------------------------------------------------
// Crossing the Durable Object boundary, as in room.ts: ONE method on the object, the core's methods by name, its
// refusals as data (Workers RPC would lose a RoomError's status).

/** The core's methods the Worker may call. `catchUp` is the object's own (a socket's `hello`). */
export const WS_METHODS = [
  'bootstrap',
  'history',
  'send',
  'thread',
  'spaceThread',
  'spaceConnected',
  'search',
  'spaceSearch',
  'edit',
  'deleteMessage',
  'markRead',
  'createChannel',
  'joinChannel',
  'leaveChannel',
  'renameChannel',
  'archiveChannel',
  'addMember',
  'removeMember',
  'invite',
  'openDm',
  'updateMe',
  'ackPrivacy',
  'removePerson',
  'deletePerson',
  'requestCode',
  'verifyCode',
  'sessions',
  'endSession',
  'signOut',
  'issueTicket',
  'spaceOverview',
  'spaceHistory',
  'spaceMarkRead',
  'spacePost',
  'spaceChannel',
  'spaceBrowse',
  'spaceCreateChannel',
  'spaceInvite',
  'spaceInviteSent',
  'spaceChange',
  'spaceMessageable',
  'spaceEdit',
  'spaceDelete',
  'spaceSettleSend',
  'spaceChatDrafts',
  'spaceChatDraftChange',
  'spaceChatDraftDiscard',
  'spaceChatDraftSend',
  'spaceClaudeDraftMake',
  'spaceClaudeDraftChange',
  'spaceClaudeDraftDiscard',
  'spaceClaudeDraftSend',
  'spaceClaudeChanges',
  'chatSentLog',
  'spaceMe',
  'spaceUpdateMe',
  'spaceAckPrivacy',
  'callBegin',
  'callRecord',
  'callMove',
  'callCancel',
  'spaceRelate',
  'spaceCards',
  'spaceMeetings',
  'spacePhone',
  'spacePhoneRead',
  'redeemTicket',
  'maintain',
  'dueNudges',
  'sweep',
  'nudgeSent',
] as const satisfies ReadonlyArray<keyof WorkspaceCore>
export type WsMethod = (typeof WS_METHODS)[number]

export type WsInvokeResult = { ok: true; value: unknown } | { ok: false; status: RoomError['status']; message: string }

export function invokeWorkspace(core: WorkspaceCore, method: string, args: unknown[]): WsInvokeResult {
  if (!(WS_METHODS as readonly string[]).includes(method)) return { ok: false, status: 400, message: 'unknown method' }
  try {
    const fn = core[method as WsMethod] as (...a: unknown[]) => unknown
    return { ok: true, value: fn.apply(core, args) }
  } catch (err) {
    if (err instanceof RoomError) return { ok: false, status: err.status, message: err.message }
    throw err
  }
}

export type WorkspaceClient = {
  [K in WsMethod]: (...args: Parameters<WorkspaceCore[K]>) => Promise<ReturnType<WorkspaceCore[K]>>
}

export function workspaceClient(invoke: (method: WsMethod, args: unknown[]) => Promise<WsInvokeResult> | WsInvokeResult): WorkspaceClient {
  const client = {} as Record<WsMethod, (...args: unknown[]) => Promise<unknown>>
  for (const method of WS_METHODS) {
    client[method] = async (...args) => {
      const res = await invoke(method, args)
      if (!res.ok) throw new RoomError(res.status, res.message)
      return res.value
    }
  }
  return client as unknown as WorkspaceClient
}
