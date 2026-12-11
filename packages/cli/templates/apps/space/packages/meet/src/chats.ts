// A connected chat's rules: what a bridge may do at its chat's door, and the card Settings draws. ChatsCore runs INSIDE the Workspace Durable Object, over the same synchronous SQLite as WorkspaceCore and PhoneCore, and never
// calls the network (docs/adr/0010). Nothing here awaits: each call checks its rules first, then writes.
//
// A connected chat's rooms are conversations of a kind of their own in the Workspace's store (`conversations.kind = 'connected'`), so every rule Meet has for a channel leaves them alone unless it is written for them (workspace.ts). Who
// is in one is kept in `chat_members`, never in `conv_members`: a version of the space that does not know the kind then finds no membership, so it lists, reads and posts in the team's conversations as before and shows nothing of a
// connected chat. A message from outside the space's people is a row of `messages` whose `person_id` is `chat:<chat id>` (as the Phone conversation's is `phone`) with its author in the columns beside it; the person the chat
// listens as writes under their own id.
//
// The door's methods (`door`) are a bridge's alone: they take the chat the Worker's door named (its own Access application and token, checked in the Worker) and a body, parse it with the wire (chat-wire.ts) and answer a
// status and a JSON body. They are reached only through `WorkspaceCore.chatDoor`, which the router has no route to but the space's door.
//
// Sends: a person's press is a send owed to the bridge (chat-sends.ts, docs/adr/0012). `work` offers each send ONCE and `outcomes` settles only a send of this chat, by its id and its key; a copy of a send that comes back through
// `push` with the send's key is the same line. The Settings card reads `cardOf`.

import type { ChatDoorAnswer, ChatStateWord, ConnectedChat, Install, MeetConnectedChat } from '@space/workspace'
import {
  CHAT_CHECKIN_EVERY_MS,
  CHAT_LIMITS,
  CHAT_SILENT_AFTER_MS,
  type ChatEvents,
  type ChatEventsResult,
  type ChatMessage,
  type ChatOutcomesResult,
  type ChatOutcomes,
  type ChatOwedSend,
  type ChatPush,
  type ChatPushResult,
  type ChatRoom,
  type ChatStatusReport,
  type ChatWork,
  type ChatWorkRequest,
  ms,
  parseEvents,
  parseOutcomes,
  parsePush,
  parseStatus,
  parseWorkRequest,
} from './chat-wire'
import { type SendRow, type SendsHooks, failSend, sentAs, sweepSends } from './chat-sends'
import { type InvokeResult, clientOf, invokeMethod } from './invoke'
import { RoomError, type Sql } from './room'
import type { Change, StructureWhy, WMessage } from './workspace-model'

/** The sender a connected chat's messages from outside the space's people are filed under: not a person, no row in `people` (the Phone conversation's `phone`, for a chat). */
export const chatSender = (chat: string): string => `chat:${chat}`

/** What the chats' rules ask of the Workspace core, and nothing else of it. */
export interface ChatsDesk {
  /** The people row of the person of this install with this work address, made when the person has not opened Meet yet. Null when the address is nobody's on the list. */
  teammate(address: string, now: number): { id: string; name: string; email: string } | null
  /** Record a change in the feed and queue it for the conversation's members. */
  change(kind: Change['kind'], now: number, o: { conv?: number; person?: string; subject?: string; ref?: number; data: object; to?: string[] }): Change
  /** A connected chat's message row as the page is shown it. */
  messageView(row: ChatMessageRow): WMessage
  /** Ask the chat's bridge, on its held socket, to ask now. */
  nudge(chat: string): void
  /** The state a chat's card shows moved (paused or resumed, or the bridge reported another): Claude's watch, which tells of a chat going paused or stale, is nudged to read it. Not called for a chat's silence, which is the clock's and no change. */
  stateMoved(): void
}

export interface ChatConvRow {
  id: number
  kind: string
  name: string | null
  privacy: 'open' | 'private' | null
  created_at: number
  archived_at: number | null
  source: string | null
  room_id: string | null
  room_kind: 'channel' | 'group' | 'direct' | null
  link: string | null
  left_at: number | null
  service_private: number | null
}

export interface ChatMessageRow {
  id: number
  conv_id: number
  person_id: string
  text: string
  at: number
  edited_at: number | null
  extra: string | null
  ext_id: string | null
  author_id: string | null
  author_name: string | null
  author_kind: 'person' | 'bot' | 'service' | null
  author_external: number
  reply_to: number | null
  thread_ext: string | null
  also_in_room: number
  deleted_at: number | null
  history: number
  send_key: string | null
  send_state: 'sending' | 'check' | 'failed' | null
  pressed_by: string | null
}

interface StateRow {
  chat_id: string
  account_id: string | null
  checked_in_at: number | null
  state: string
  since: number | null
  reason: string | null
  paused_at: number | null
  paused_by: string | null
  people_key: string | null
  sends_at: number | null
}

/** What the rooms of a chat were last brought in step with: the person it listens as and the people it names. */
const peopleKey = (chat: ConnectedChat): string => `${chat.person}|${[...chat.people].sort().join(',')}`

/**
 * The company list now names another person for a chat than the one its rooms were copied for. The held service account is that first person's, and its direct messages and group chats are theirs alone: none is handed to
 * the new person, and nothing more is taken in, until the chat is started afresh (its held account and rooms cleared by hand: there is no reset button yet) or the list is put back.
 */
const personChanged = (chat: ConnectedChat, st: StateRow | null): boolean => st !== null && st.people_key !== null && st.people_key.split('|')[0] !== chat.person
const PERSON_CHANGED = 'The person this chat listens as was changed in the company list. Its rooms still belong to the person they were copied for and are not handed over, and nothing more is taken in, until the chat is started afresh or the list is put back.'

const NOT_ON_LIST = 'The person this chat listens as is not on the company list, so nothing was stored.'

/** The words a bridge's answer carries for a refusal; the status says what kind. */
const refuse = (status: number, error: string): ChatDoorAnswer => ({ status, body: { error } })

export class ChatsCore {
  constructor(
    private readonly sql: Sql,
    private readonly install: () => Install,
    private readonly desk: ChatsDesk,
  ) {}

  // --- The declaration -------------------------------------------------------------------------------------------------

  private declared(chat: string): ConnectedChat {
    const c = this.install().connectedChat(chat)
    if (!c) throw new RoomError(404, 'There is no such chat.')
    return c
  }

  private audit(chat: string, actor: string, action: string, detail: string | null, now: number): void {
    this.sql.run('INSERT INTO chat_audit (at, chat_id, actor, action, detail) VALUES (?, ?, ?, ?, ?)', now, chat, actor, action, detail)
  }

  // --- The chat's state ------------------------------------------------------------------------------------------------

  private stateRow(chat: string): StateRow | null {
    return this.sql.all<StateRow>('SELECT * FROM chat_state WHERE chat_id = ?', chat)[0] ?? null
  }

  /**
   * The state row of a chat, made by the first call that names an account. The account is the one the bridge listens as and is held for the life of the chat's rows: a call that names another is refused (409) and
   * nothing is stored, so a bridge pointed at the wrong account can write nothing. A paused chat binds nothing: its first call after a pause (a pause makes the row, with no account) leaves the account unheld.
   */
  private hold(chat: ConnectedChat, account: string, now: number): StateRow {
    const held = this.stateRow(chat.id)
    if (!held) {
      // The people the chat names are put on its rooms as each is made, so they are in step from the first call; a change of the declaration after is what `syncPeople` follows.
      this.sql.run(`INSERT INTO chat_state (chat_id, account_id, state, people_key, created_at) VALUES (?, ?, 'live', ?, ?)`, chat.id, account, peopleKey(chat), now)
      return this.stateRow(chat.id) as StateRow
    }
    if (held.account_id !== null && held.account_id !== account) throw new RoomError(409, 'This chat listens as another account than the one this call names.')
    if (held.account_id === null && held.paused_at === null) {
      this.sql.run('UPDATE chat_state SET account_id = ? WHERE chat_id = ?', account, chat.id)
      return this.stateRow(chat.id) as StateRow
    }
    return held
  }

  /**
   * What a call that stores or changes anything passes first: a paused chat is refused (423) before anything is made or bound, so a chat paused before its first push stores nothing and holds no account; then the people the
   * chat names (made if they have not opened Meet), then the account.
   */
  private admit(chat: ConnectedChat, account: string, now: number): { st: StateRow; people: { listening: string; named: string[] } } {
    const held = this.stateRow(chat.id)
    if (held) this.notPaused(held)
    const people = this.declaredPeople(chat, now)
    if (!people) throw new RoomError(409, NOT_ON_LIST)
    return { st: this.hold(chat, account, now), people }
  }

  private notPaused(st: StateRow): void {
    if (st.paused_at !== null) throw new RoomError(423, 'This chat is paused: nothing in and nothing out until it is turned back on.')
  }

  // --- Rooms -------------------------------------------------------------------------------------------------------------

  private convOf(chat: string, room: string): ChatConvRow | null {
    return this.sql.all<ChatConvRow>('SELECT * FROM conversations WHERE source = ? AND room_id = ?', chat, room)[0] ?? null
  }

  private addMember(convId: number, personId: string, addedBy: string | null, now: number): void {
    // History from before a person came is not unread.
    this.sql.run(
      'INSERT OR IGNORE INTO chat_members (conv_id, person_id, added_by, added_at, last_read) VALUES (?, ?, ?, ?, ?)',
      convId,
      personId,
      addedBy,
      now,
      this.sql.all<{ m: number | null }>('SELECT MAX(id) AS m FROM messages WHERE conv_id = ?', convId)[0]?.m ?? 0,
    )
  }

  /** The people who are on a chat's channel by the declaration: the person it listens as first, then the people it names. People who have not opened Meet are made. */
  private declaredPeople(chat: ConnectedChat, now: number): { listening: string; named: string[] } | null {
    const listening = this.desk.teammate(chat.person, now)
    if (!listening) return null
    const named = chat.people.flatMap((a) => {
      const p = this.desk.teammate(a, now)
      return p ? [p.id] : []
    })
    return { listening: listening.id, named }
  }

  /**
   * Bring one room's people in step with the declaration for its kind: the person the chat listens as, and on a channel the people it names. People added by the listening person are theirs and are never touched. With
   * `addMissing` the declared people not on it are added (a room's first people, a change of the declaration, a room that became a channel); without it only those no longer declared are taken out.
   */
  private followDeclaration(convId: number, roomKind: string | null, people: { listening: string; named: string[] }, now: number, addMissing: boolean): void {
    const wanted = new Set([people.listening, ...(roomKind === 'channel' ? people.named : [])])
    const held = new Set(this.sql.all<{ person_id: string }>('SELECT person_id FROM chat_members WHERE conv_id = ?', convId).map((r) => r.person_id))
    if (addMissing) {
      for (const id of wanted) {
        if (held.has(id)) continue
        this.addMember(convId, id, null, now)
        this.desk.change('structure', now, { conv: convId, subject: id, data: { conv: convId, why: 'added' satisfies StructureWhy, person: id } })
      }
    }
    for (const m of this.sql.all<{ person_id: string }>('SELECT person_id FROM chat_members WHERE conv_id = ? AND added_by IS NULL', convId)) {
      if (wanted.has(m.person_id)) continue
      this.sql.run('DELETE FROM chat_members WHERE conv_id = ? AND person_id = ?', convId, m.person_id)
      this.desk.change('structure', now, { conv: convId, subject: m.person_id, data: { conv: convId, why: 'removed' satisfies StructureWhy, person: m.person_id } })
    }
  }

  /** A room that is no longer a channel: Private, and only the person the chat listens as on it. Each person taken out is told, and the team's pages are told the channel is no longer open. */
  private makePrivateAndAlone(conv: ChatConvRow, listening: string, now: number): void {
    const others = this.sql.all<{ person_id: string }>('SELECT person_id FROM chat_members WHERE conv_id = ? AND person_id != ?', conv.id, listening).map((r) => r.person_id)
    const wasOpen = conv.privacy === 'open'
    if (wasOpen) {
      this.sql.run(`UPDATE conversations SET privacy = 'private' WHERE id = ?`, conv.id)
      this.sql.run(`INSERT INTO chat_audit (at, chat_id, conv_id, actor, action, detail) VALUES (?, ?, ?, 'bridge', ?, ?)`, now, conv.source, conv.id, 'private', 'became a direct message or a group chat')
    }
    for (const id of others) {
      this.sql.run('DELETE FROM chat_members WHERE conv_id = ? AND person_id = ?', conv.id, id)
      this.desk.change('structure', now, { conv: conv.id, subject: id, data: { conv: conv.id, why: 'removed' satisfies StructureWhy, person: id } })
    }
    if (wasOpen) {
      const teammates = this.sql.all<{ id: string }>(`SELECT id FROM people WHERE kind = 'teammate' AND status = 'active'`).map((r) => r.id)
      this.desk.change('structure', now, { conv: conv.id, to: teammates, data: { conv: conv.id, why: 'privacy' satisfies StructureWhy } })
    }
  }

  /** The room as a conversation: made the first time, brought up to date after. Its Private or Open is never touched here; a room arrives Private. */
  private upsertRoom(chat: ConnectedChat, room: ChatRoom, people: { listening: string; named: string[] }, now: number): ChatConvRow {
    const name = room.name !== '' ? room.name : room.kind === 'direct' ? 'Direct message' : room.id
    const left = room.left !== undefined ? ms(room.left) : null
    const held = this.convOf(chat.id, room.id)
    if (held) {
      const changed = held.name !== name || held.link !== (room.link ?? null) || held.left_at !== left || held.room_kind !== room.kind
      if (changed || held.service_private !== (room.private === undefined ? null : room.private ? 1 : 0)) {
        this.sql.run('UPDATE conversations SET name = ?, link = ?, left_at = ?, room_kind = ?, service_private = ? WHERE id = ?', name, room.link ?? null, left, room.kind, room.private === undefined ? null : room.private ? 1 : 0, held.id)
        if (changed) this.desk.change('structure', now, { conv: held.id, data: { conv: held.id, why: 'renamed' satisfies StructureWhy } })
      }
      if (held.room_kind !== room.kind) {
        // A channel that became a direct message or a group chat is never open and has nobody but the person the chat listens as, whoever added the others: what was shared as a channel is not shared on.
        if (room.kind !== 'channel') this.makePrivateAndAlone(held, people.listening, now)
        // A room that changed kind takes the people its new kind has.
        this.followDeclaration(held.id, room.kind, people, now, true)
      }
      return this.convOf(chat.id, room.id) as ChatConvRow
    }
    const row = this.sql.all<{ id: number }>(
      `INSERT INTO conversations (kind, name, privacy, created_by, created_at, source, room_id, room_kind, link, left_at, service_private)
       VALUES ('connected', ?, 'private', NULL, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      name,
      now,
      chat.id,
      room.id,
      room.kind,
      room.link ?? null,
      left,
      room.private === undefined ? null : room.private ? 1 : 0,
    )[0] as { id: number }
    // The listening person is on every room; the people the install names are on a channel only, never on a direct message or a group chat.
    this.addMember(row.id, people.listening, null, now)
    if (room.kind === 'channel') for (const id of people.named) this.addMember(row.id, id, null, now)
    this.desk.change('structure', now, { conv: row.id, data: { conv: row.id, why: 'created' satisfies StructureWhy } })
    return this.convOf(chat.id, room.id) as ChatConvRow
  }

  // --- The door -----------------------------------------------------------------------------------------------------------

  /**
   * One call of the wire at a chat's door, as the Worker received it: the chat (named by the door, checked there), the call and the body. Answers a status and a JSON body, always: a wrong shape is a 422 naming the field,
   * another account 409, a paused chat 423 for the calls that would store or change anything, an unknown chat or call 404.
   */
  door(chat: string, call: string, body: unknown, now: number): ChatDoorAnswer {
    try {
      const declared = this.declared(chat)
      this.syncPeople(now)
      if (call !== 'status' && personChanged(declared, this.stateRow(declared.id))) throw new RoomError(409, PERSON_CHANGED)
      switch (call) {
        case 'push': {
          const p = parsePush(body)
          return p.ok ? { status: 200, body: this.push(declared, p.value, now) } : refuse(422, p.error)
        }
        case 'events': {
          const p = parseEvents(body)
          return p.ok ? { status: 200, body: this.events(declared, p.value, now) } : refuse(422, p.error)
        }
        case 'work': {
          const p = parseWorkRequest(body)
          return p.ok ? { status: 200, body: this.work(declared, p.value, now) } : refuse(422, p.error)
        }
        case 'outcomes': {
          const p = parseOutcomes(body)
          return p.ok ? { status: 200, body: this.outcomes(declared, p.value, now) } : refuse(422, p.error)
        }
        case 'status': {
          const p = parseStatus(body)
          return p.ok ? { status: 200, body: this.status(declared, p.value, now) } : refuse(422, p.error)
        }
        default:
          return refuse(404, 'Not found.')
      }
    } catch (err) {
      if (err instanceof RoomError) return refuse(err.status, err.message)
      throw err
    }
  }

  private push(chat: ConnectedChat, p: ChatPush, now: number): ChatPushResult {
    const { st, people } = this.admit(chat, p.account.id, now)
    const convs = new Map<string, ChatConvRow>()
    for (const r of p.rooms) convs.set(r.id, this.upsertRoom(chat, r, people, now))
    let stored = 0
    let repeated = 0
    const touched = new Set<number>()
    const newestHistory = new Map<number, number>()
    for (const m of p.messages) {
      const conv = convs.get(m.roomId) as ChatConvRow
      if (this.sql.all('SELECT 1 FROM messages WHERE conv_id = ? AND ext_id = ?', conv.id, m.id).length > 0) {
        repeated += 1
        continue
      }
      // The copy of a send the space made carries the send's key: it is that message, so the line the person has is the copy (one line, not two). Only a send of THIS chat, in THIS room, that has not already
      // become a message, is matched; a key that matches nothing is no more than a message.
      if (m.key !== undefined && this.adoptCopy(chat, conv, m, now)) {
        repeated += 1
        touched.add(conv.id)
        continue
      }
      const row = this.storeMessage(chat, st, conv, m, p.history, people.listening, now)
      stored += 1
      touched.add(conv.id)
      if (p.history) newestHistory.set(conv.id, Math.max(newestHistory.get(conv.id) ?? 0, row.id))
      // A live message is a change like any other; a copy of the past writes one change per room afterwards, none per message.
      if (!p.history) this.desk.change('message', now, { conv: conv.id, ref: row.id, data: { conv: conv.id, message: this.desk.messageView(row) } })
    }
    for (const id of touched) {
      // A reply whose first message arrived after it is tied to it now.
      this.sql.run(
        `UPDATE messages SET reply_to = (SELECT p.id FROM messages p WHERE p.conv_id = messages.conv_id AND p.ext_id = messages.thread_ext)
         WHERE conv_id = ? AND thread_ext IS NOT NULL AND reply_to IS NULL`,
        id,
      )
      if (p.history) {
        this.readThrough(id, newestHistory.get(id) ?? 0)
        this.desk.change('structure', now, { conv: id, data: { conv: id, why: 'copied' satisfies StructureWhy } })
      }
    }
    return { stored, repeated, skipped: 0 }
  }

  /** A copy of the past is stored read: each person's mark moves up to the newest message of the copy, but never past a live message they have not read. */
  private readThrough(convId: number, upTo: number): void {
    for (const m of this.sql.all<{ person_id: string; last_read: number }>('SELECT person_id, last_read FROM chat_members WHERE conv_id = ?', convId)) {
      const firstLive = this.sql.all<{ id: number | null }>('SELECT MIN(id) AS id FROM messages WHERE conv_id = ? AND history = 0 AND id > ?', convId, m.last_read)[0]?.id ?? null
      const to = firstLive === null ? upTo : Math.min(upTo, firstLive - 1)
      if (to > m.last_read) this.sql.run('UPDATE chat_members SET last_read = ? WHERE conv_id = ? AND person_id = ?', to, convId, m.person_id)
    }
  }

  /** A message stored: its sender is the person the chat listens as when the author is the account, and the chat's own sender (not a person) otherwise. */
  private storeMessage(chat: ConnectedChat, st: StateRow, conv: ChatConvRow, m: ChatMessage, history: boolean, listening: string, now: number): ChatMessageRow {
    const own = m.author.id === st.account_id
    const words = m.text !== '' ? m.text : m.file ? `[${m.file.name ? `${m.file.kind}: ${m.file.name}` : m.file.kind}]` : ''
    const reply = m.threadOf === undefined ? null : (this.sql.all<{ id: number }>('SELECT id FROM messages WHERE conv_id = ? AND ext_id = ?', conv.id, m.threadOf)[0]?.id ?? null)
    const at = Math.min(ms(m.at), now + 24 * 60 * 60_000)
    const row = this.sql.all<ChatMessageRow>(
      `INSERT INTO messages (conv_id, person_id, text, at, edited_at, ext_id, author_id, author_name, author_kind, author_external, reply_to, thread_ext, also_in_room, history)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      conv.id,
      own ? listening : chatSender(chat.id),
      words,
      at,
      m.editedAt === undefined ? null : ms(m.editedAt),
      m.id,
      m.author.id,
      m.author.name,
      m.author.kind,
      m.author.external === true ? 1 : 0,
      reply,
      m.threadOf ?? null,
      m.alsoInRoom === true ? 1 : 0,
      history ? 1 : 0,
    )[0] as ChatMessageRow
    return row
  }

  private events(chat: ConnectedChat, e: ChatEvents, now: number): ChatEventsResult {
    const { people } = this.admit(chat, e.account.id, now)
    for (const r of e.rooms ?? []) this.upsertRoom(chat, r, people, now)
    let edited = 0
    let deleted = 0
    let unknown = 0
    for (const ed of e.edits) {
      const conv = this.convOf(chat.id, ed.roomId)
      const row = conv ? this.sql.all<ChatMessageRow>('SELECT * FROM messages WHERE conv_id = ? AND ext_id = ? AND deleted_at IS NULL', conv.id, ed.id)[0] : undefined
      if (!conv || !row) {
        unknown += 1
        continue
      }
      const at = Math.min(ms(ed.at), now + 24 * 60 * 60_000)
      this.sql.run('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?', ed.text, at, row.id)
      // The feed keeps the latest text only: an earlier edit of this message is dropped and its own entry, if the feed still holds it, is rewritten.
      this.sql.run(`DELETE FROM changes WHERE ref = ? AND kind = 'edit'`, row.id)
      this.sql.run(`UPDATE changes SET data = ? WHERE ref = ? AND kind = 'message'`, JSON.stringify({ conv: conv.id, message: this.desk.messageView({ ...row, text: ed.text, edited_at: at }) }), row.id)
      this.desk.change('edit', now, { conv: conv.id, ref: row.id, data: { conv: conv.id, id: row.id, text: ed.text, editedAt: at } })
      edited += 1
    }
    for (const d of e.deletions) {
      const conv = this.convOf(chat.id, d.roomId)
      for (const id of d.ids) {
        const row = conv ? this.sql.all<ChatMessageRow>('SELECT * FROM messages WHERE conv_id = ? AND ext_id = ? AND deleted_at IS NULL', conv.id, id)[0] : undefined
        if (!conv || !row) {
          unknown += 1
          continue
        }
        // The words are removed and the line is kept, so a thread's replies still have their message to answer.
        const at = Math.min(ms(d.at), now + 24 * 60 * 60_000)
        this.sql.run('UPDATE messages SET text = ?, deleted_at = ? WHERE id = ?', '', at, row.id)
        this.sql.run('DELETE FROM changes WHERE ref = ?', row.id)
        this.desk.change('edit', now, { conv: conv.id, ref: row.id, data: { conv: conv.id, id: row.id, text: '', editedAt: at, deleted: true } })
        deleted += 1
      }
    }
    return { edited, deleted, unknown }
  }

  private work(chat: ConnectedChat, w: ChatWorkRequest, now: number): ChatWork {
    const st = this.hold(chat, w.account.id, now)
    // The heartbeat is recorded at most once a minute.
    if (st.checked_in_at === null || now - st.checked_in_at >= CHAT_CHECKIN_EVERY_MS) this.sql.run('UPDATE chat_state SET checked_in_at = ? WHERE chat_id = ?', now, chat.id)
    const out: ChatWork = { paused: st.paused_at !== null, owed: [] }
    if (w.newest === true) {
      // The newest message held per room, in the service's order (time, then id): what a catch-up compares the service's own listing against.
      const rows = this.sql.all<{ room_id: string; ext_id: string; at: number }>(
        `SELECT c.room_id AS room_id, m.ext_id AS ext_id, m.at AS at
         FROM conversations c JOIN messages m ON m.id = (SELECT x.id FROM messages x WHERE x.conv_id = c.id AND x.ext_id IS NOT NULL ORDER BY x.at DESC, x.ext_id DESC LIMIT 1)
         WHERE c.source = ? LIMIT ?`,
        chat.id,
        CHAT_LIMITS.newestRooms,
      )
      out.newest = Object.fromEntries(rows.map((r) => [r.room_id, { id: r.ext_id, at: new Date(r.at).toISOString() }]))
    }
    // A bridge that says it makes sends is one the composer is offered for (recorded at most once a minute, as the heartbeat is).
    if (w.sends === true && (st.sends_at === null || now - st.sends_at >= CHAT_CHECKIN_EVERY_MS)) this.sql.run('UPDATE chat_state SET sends_at = ? WHERE chat_id = ?', now, chat.id)
    this.sweep(chat.id, now)
    if (w.sends === true && !out.paused) out.owed = this.offer(chat, now)
    return out
  }

  private hooks(): SendsHooks {
    return { change: (kind, now, o) => this.desk.change(kind, now, o), view: (row) => this.desk.messageView(row as ChatMessageRow) }
  }

  private sweep(chat: string, now: number): void {
    sweepSends(this.sql, this.hooks(), now, [chat], (id) => this.install().connectedChat(id)?.name ?? 'the chat service')
  }

  /**
   * The sends the bridge is offered now: at most five of those never offered, each marked offered in this very step, so a send is offered ONCE. Never one already settled, never one offered before (whatever became of
   * that offer), and never one whose room the account has left (it is "did not send"). Offering is the only place `offered_at` is written.
   */
  private offer(chat: ConnectedChat, now: number): ChatOwedSend[] {
    const owed: ChatOwedSend[] = []
    const due = this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE chat_id = ? AND settled_at IS NULL AND offered_at IS NULL ORDER BY id LIMIT ?', chat.id, CHAT_LIMITS.sendsPerWork)
    for (const s of due) {
      const conv = this.sql.all<ChatConvRow>('SELECT * FROM conversations WHERE id = ?', s.conv_id)[0]
      if (!conv || conv.left_at !== null || conv.archived_at !== null) {
        failSend(this.sql, this.hooks(), s, 'UNKNOWN_ROOM', chat.name, now)
        continue
      }
      this.sql.run('UPDATE chat_sends SET offered_at = ? WHERE id = ? AND offered_at IS NULL', now, s.id)
      owed.push({ kind: 'send', id: String(s.id), key: s.send_key, roomId: s.room_id, ...(s.thread_ext !== null && { threadOf: s.thread_ext }), text: s.text })
    }
    return owed
  }

  /**
   * A message the bridge pushed carries a send's key: it is the copy of that send. The person's line takes the service's id, time and words and is the one line; the send ends as sent. True when it was matched. A send
   * of another chat or room, a send whose line is gone, and a line that already is a service message are not matched (the push then stores the copy as the message it is).
   */
  private adoptCopy(chat: ConnectedChat, conv: ChatConvRow, m: ChatMessage, now: number): boolean {
    const s = this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE send_key = ? AND chat_id = ?', m.key, chat.id)[0]
    if (!s || s.conv_id !== conv.id) return false
    const line = this.sql.all<ChatMessageRow>('SELECT * FROM messages WHERE id = ?', s.message_id)[0]
    if (!line || line.ext_id !== null) return false
    sentAs(this.sql, this.hooks(), s, { extId: m.id, at: Math.min(ms(m.at), now + 24 * 60 * 60_000), text: m.text !== '' ? m.text : line.text, editedAt: m.editedAt === undefined ? null : ms(m.editedAt) }, 'sent', now)
    return true
  }

  /**
   * What became of the sends the bridge was offered. An outcome settles a send only if it names a send of THIS chat, by both its id and its key, that was offered. `ok` says the service made a message (the line takes its
   * id); `ok: false` says it is certain nothing was made (the line is "did not send", with a reason in words, never the bridge's own). What is already known is not undone: a send the copy has already settled, or one the
   * person said went, is not turned into a failure by a later `ok: false`; a late `ok` for a send the person called failed is the truth and the line is the message.
   */
  private outcomes(chat: ConnectedChat, o: ChatOutcomes, now: number): ChatOutcomesResult {
    this.hold(chat, o.account.id, now)
    this.sweep(chat.id, now)
    let settled = 0
    let unknown = 0
    for (const x of o.outcomes) {
      const id = /^\d{1,15}$/.test(x.id) ? Number(x.id) : null
      const s = id === null ? undefined : this.sql.all<SendRow>('SELECT * FROM chat_sends WHERE id = ? AND chat_id = ? AND send_key = ?', id, chat.id, x.key)[0]
      if (!s || s.offered_at === null) {
        unknown += 1
        continue
      }
      if (x.ok) {
        if (s.outcome === 'sent') {
          settled += 1
          continue
        }
        const conv = this.sql.all<ChatConvRow>('SELECT * FROM conversations WHERE id = ?', s.conv_id)[0]
        if (!conv) {
          unknown += 1
          continue
        }
        sentAs(this.sql, this.hooks(), s, { extId: x.messageId, at: Math.min(ms(x.at), now + 24 * 60 * 60_000), text: this.sql.all<{ text: string }>('SELECT text FROM messages WHERE id = ?', s.message_id)[0]?.text ?? s.text, editedAt: null }, 'sent', now)
        settled += 1
        continue
      }
      // Certain nothing was made. What is already known stands.
      if (s.outcome === 'sent' || s.outcome === 'went') {
        unknown += 1
        continue
      }
      if (s.outcome === 'refused' || s.outcome === 'did-not') {
        settled += 1
        continue
      }
      failSend(this.sql, this.hooks(), s, x.reason, chat.name, now)
      settled += 1
    }
    return { settled, unknown }
  }

  private status(chat: ConnectedChat, s: ChatStatusReport, now: number): { state: string } {
    this.hold(chat, s.account.id, now)
    const before = this.stateRow(chat.id)
    const since = s.since === undefined ? null : ms(s.since)
    this.sql.run('UPDATE chat_state SET state = ?, since = ?, reason = ? WHERE chat_id = ?', s.state, since, s.reason ?? null, chat.id)
    if (before === null || before.state !== s.state || before.since !== since) this.stateMoved(chat)
    return { state: s.state }
  }

  // --- Who is in a chat's channels, in step with the declaration --------------------------------------------------------------------

  /**
   * Keep every room of each chat in step with the declaration: when the person a chat listens as or the people it names have changed since the rooms were last brought in step, the new ones are added to the rooms
   * their kind gives them and the ones no longer declared are taken out, unless the person the chat listens as added them themself. Between changes it leaves membership alone, so a person the listening person took out stays
   * out. Run on each start of the Workspace object (the first after an apply) and each sweep, and before each call at a chat's door.
   */
  syncPeople(now: number): void {
    this.syncLive(now)
    for (const chat of this.install().connectedChats()) {
      const key = peopleKey(chat)
      const st = this.stateRow(chat.id)
      if (st === null || st.people_key === key || personChanged(chat, st)) continue
      const rooms = this.sql.all<{ id: number; room_kind: string | null }>('SELECT id, room_kind FROM conversations WHERE source = ?', chat.id)
      // A chat with no rooms has nobody to move and nobody to make: the rooms its first push makes are in step from the start.
      const people = rooms.length === 0 ? null : this.declaredPeople(chat, now)
      if (!people && rooms.length > 0) continue
      if (people) for (const c of rooms) this.followDeclaration(c.id, c.room_kind, people, now, true)
      this.sql.run('UPDATE chat_state SET people_key = ? WHERE chat_id = ?', key, chat.id)
    }
  }

  /**
   * A chat that is no longer declared, or whose switch is off, keeps its rooms in the store but they are archived: no list, no Browse, no join and no search finds them, and the page is told they are gone. A chat that is declared
   * and on again has its rooms back as they were. (Nothing is deleted: the history is the company's.)
   */
  private syncLive(now: number): void {
    const sources = this.sql.all<{ source: string }>(`SELECT DISTINCT source FROM conversations WHERE kind = 'connected' AND source IS NOT NULL`).map((r) => r.source)
    for (const source of sources) {
      const live = this.install().connectedChat(source) !== null
      const rooms = this.sql.all<{ id: number; privacy: string | null }>(`SELECT id, privacy FROM conversations WHERE kind = 'connected' AND source = ? AND archived_at ${live ? 'IS NOT NULL' : 'IS NULL'}`, source)
      for (const r of rooms) {
        this.sql.run('UPDATE conversations SET archived_at = ? WHERE id = ?', live ? null : now, r.id)
        const to = this.sql.all<{ person_id: string }>('SELECT person_id FROM chat_members WHERE conv_id = ?', r.id).map((m) => m.person_id)
        const teammates = r.privacy === 'open' ? this.sql.all<{ id: string }>(`SELECT id FROM people WHERE kind = 'teammate' AND status = 'active'`).map((m) => m.id) : []
        this.desk.change('structure', now, { conv: r.id, to: [...new Set([...to, ...teammates])], data: { conv: r.id, why: (live ? 'created' : 'archived') satisfies StructureWhy } })
      }
    }
  }

  // --- Settings ------------------------------------------------------------------------------------------------------------------

  /** The cards of the chats a person listens as (by work address), each with what it holds in numbers. */
  cardsFor(workAddress: string | null, now: number, counts = true): MeetConnectedChat[] {
    if (workAddress === null) return []
    return this.install()
      .connectedChats()
      .filter((c) => c.person === workAddress)
      .map((c) => this.cardOf(c, true, now, counts))
  }

  /** A card. `counts` false leaves out what it holds in numbers (rooms and messages are 0 then): a read that wants the state alone (Claude's watch, every minute) does not count every message of a chat. */
  cardOf(chat: ConnectedChat, mayPause: boolean, now: number, counts = true): MeetConnectedChat {
    const st = this.stateRow(chat.id)
    const rooms = !counts ? 0 : (this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM conversations WHERE source = ?', chat.id)[0]?.n ?? 0)
    const messages = !counts ? 0 : (this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE c.source = ?', chat.id)[0]?.n ?? 0)
    const person = this.install().person(chat.person)
    let state: ChatStateWord
    let since: number | null = null
    let reason: string | null = null
    if (st?.paused_at != null) {
      state = 'paused'
      since = st.paused_at
    } else if (personChanged(chat, st)) {
      state = 'signed-out'
      reason = PERSON_CHANGED
    } else if (st === null || st.checked_in_at === null) state = 'waiting'
    else if (now - st.checked_in_at > CHAT_SILENT_AFTER_MS) {
      state = 'silent'
      since = st.checked_in_at
    } else {
      state = (['live', 'catching-up', 'signed-out', 'service-unreachable'] as const).find((s) => s === st.state) ?? 'live'
      since = st.since
      reason = state === 'signed-out' || state === 'service-unreachable' ? st.reason : null
    }
    return {
      id: chat.id,
      name: chat.name,
      icon: chat.icon,
      listensAs: { name: person?.name ?? chat.person, address: chat.person },
      state,
      since,
      reason,
      checkedInAt: st?.checked_in_at ?? null,
      paused: st?.paused_at != null,
      mayPause,
      rooms,
      messages,
    }
  }

  /** A person pressing Pause on a chat's card: only the person it listens as. Answers the card as it is after. */
  pauseBy(address: string, chat: string, paused: boolean, now: number): MeetConnectedChat {
    const declared = this.declared(chat)
    if (declared.person !== address) throw new RoomError(403, 'Only the person this chat listens as can pause it.')
    this.setPaused(declared, address, paused, now)
    return this.cardOf(declared, true, now)
  }

  /** Pause or resume a chat: stops everything in and out (the door answers 423) or lets it through again; the bridge is asked to ask now, so it catches up at once. */
  setPaused(chat: ConnectedChat, by: string, paused: boolean, now: number): void {
    const st = this.stateRow(chat.id)
    if (st === null) this.sql.run(`INSERT INTO chat_state (chat_id, state, created_at) VALUES (?, 'live', ?)`, chat.id, now)
    const was = st?.paused_at != null
    if (was === paused) return
    this.sql.run('UPDATE chat_state SET paused_at = ?, paused_by = ? WHERE chat_id = ?', paused ? now : null, paused ? by : null, chat.id)
    this.audit(chat.id, by, paused ? 'pause' : 'resume', null, now)
    this.desk.nudge(chat.id)
    this.stateMoved(chat)
  }

  /** The owner's own chats are what Claude's watch tells the state of (a chat another person listens as is not in its feed), so only theirs nudge it. */
  private stateMoved(chat: ConnectedChat): void {
    if (chat.person === this.install().owner().address) this.desk.stateMoved()
  }
}

// ---------------------------------------------------------------------------
// Crossing the Durable Object boundary (invoke.ts): the core's methods by name, its refusals as data.

/** The core's methods the Worker may call: a bridge's call at its door, and the Settings card's read and Pause. */
export const CHATS_METHODS = ['door', 'cardsFor', 'pauseBy'] as const satisfies ReadonlyArray<keyof ChatsCore>
export type ChatsMethod = (typeof CHATS_METHODS)[number]

export type ChatsInvokeResult = InvokeResult

export const invokeChats = (core: ChatsCore, method: string, args: unknown[]): ChatsInvokeResult => invokeMethod(core, CHATS_METHODS, method, args)

export type ChatsClient = {
  [K in ChatsMethod]: (...args: Parameters<ChatsCore[K]>) => Promise<ReturnType<ChatsCore[K]>>
}

export const chatsClient = (invoke: (method: ChatsMethod, args: unknown[]) => Promise<ChatsInvokeResult> | ChatsInvokeResult): ChatsClient => clientOf(CHATS_METHODS, invoke) as unknown as ChatsClient
