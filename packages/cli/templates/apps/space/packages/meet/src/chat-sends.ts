// What a send into a connected chat is, from the press to its end (docs/adr/0012). The person's press stores the message in place as "Sending" (`messages.send_state`) and owes the bridge ONE send (`chat_sends`); the
// bridge is offered it once through `work` and never again, and answers through `outcomes`. Everything that moves a send from one state to the next is here, so the person's side (workspace.ts) and the bridge's
// side (chats.ts) cannot disagree about what the states are or when one ends.
//
//   sending  claimed, and offered to the bridge or waiting to be. The bridge has not answered.
//   check    offered, no answer for ten minutes: it may have gone. Only the person settles it ("it went" or "it did not"); nothing re-offers it.
//   failed   known not to have gone (the bridge said so, the bridge never took it, or the person said so). A retry is a NEW send with a new key.
//   (none)   sent: the line is the service's message (`ext_id` set), or the person said it went and no copy has come back yet.
//
// THE RULE THIS FILE KEEPS: a send is offered once. `offered_at` is written in the same step that offers it, so a lost answer leaves a send offered and unanswered (it ends as "check"), never one offered twice. No
// state in this file puts a send back to be offered: not a timeout, not the person's "it did not", not a retry (which is a new send).
import { CHAT_SEND_MAX } from './chat-wire'
import type { Sql } from './room'
import type { Change, WMessage } from './workspace-model'

/** The most a send may carry, in characters: the wire's limit (4,000), which is larger than Meet's own message limit (2,000): the service takes more than the space's own chat does. */
export const SEND_MAX = CHAT_SEND_MAX

/** A send the bridge has not been offered within this long of the press goes back to the person as "did not send": nothing was sent, since nothing was ever offered. */
export const SEND_UNTAKEN_MS = 5 * 60_000
/** A send offered and not answered for this long is "check": it may have gone. */
export const SEND_CHECK_AFTER_MS = 10 * 60_000
/** A bridge that has said it makes sends within this long is one the composer is offered for. It asks about once a minute. */
export const SENDS_FRESH_MS = 5 * 60_000

/** What a draft and an audit entry of Claude's are marked with where a person's id would be: Claude acts for the owner through the inbox's door and is never a person of the workspace (docs/adr/0013). */
export const CLAUDE_ACTOR = 'claude'
/** The most drafts Claude may leave waiting in one conversation, so a runaway cannot fill the person's composer. */
export const CLAUDE_DRAFTS_MAX = 10

export type SendState = 'sending' | 'check' | 'failed'

/** A row of `chat_sends`. */
export interface SendRow {
  id: number
  chat_id: string
  conv_id: number
  message_id: number
  room_id: string
  thread_ext: string | null
  text: string
  send_key: string
  pressed_by: string
  created_at: number
  offered_at: number | null
  settled_at: number | null
  /** `sent` (the bridge said so, or the copy came back), `refused` (known not sent, with `reason`), `unknown` (offered, no answer), `went` or `did-not` (the person's word). */
  outcome: string | null
  reason: string | null
}

/** The words a person is told when a send did not go. Fixed text, never the bridge's: the code it names decides which, and a code it does not know is a plain "did not take it". */
export function reasonWords(code: string, service: string): string {
  switch (code) {
    case 'BAD_TEXT':
      return `${service} would not take those words. Nothing was sent.`
    case 'UNKNOWN_ROOM':
      return `${service} has no such room for this account any more. Nothing was sent.`
    case 'UNKNOWN_THREAD':
      return `The message it answers is not one ${service} knows. Nothing was sent.`
    case 'TOO_LATE':
      return 'It was not begun in time. Nothing was sent.'
    case 'NOT_TAKEN':
      return `It was not taken up in time (is the connection to ${service} down?). Nothing was sent.`
    case 'DID_NOT':
      return 'You said it did not go.'
  }
  const status = /^[A-Z][A-Z0-9_]*_(\d{3})$/.exec(code)?.[1]
  return status ? `${service} refused it (${status}). Nothing was sent.` : `${service} did not take it. Nothing was sent.`
}

/**
 * A message that is not yet sent is the person who pressed's alone to see: their words are not the room's until the service has them. Used wherever messages are read for someone: history, a thread and search (the
 * counts and the newest line leave pending messages out altogether). One `?` follows, the asker's id: `person_id` of a pending line is always the person who pressed (it is the listening person's own message).
 */
export const NOT_PENDING_FOR = (alias: string): string => `(${alias === '' ? '' : `${alias}.`}send_state IS NULL OR ${alias === '' ? '' : `${alias}.`}person_id = ?)`

/** What the moves below ask of the Workspace core: record a change for its people, and a message row as the page is shown it. */
export interface SendsHooks {
  change(kind: Change['kind'], now: number, o: { conv?: number; person?: string; ref?: number; data: object }): unknown
  view(row: never): WMessage
}

const sendOf = (sql: Sql, id: number): SendRow | undefined => sql.all<SendRow>('SELECT * FROM chat_sends WHERE id = ?', id)[0]
const lineOf = (sql: Sql, id: number): Record<string, unknown> | undefined => sql.all<Record<string, unknown>>('SELECT * FROM messages WHERE id = ?', id)[0]

/** The person who pressed is told their line changed: the older word of it in the feed (theirs alone) is replaced by this one. */
function tellPresser(sql: Sql, hooks: SendsHooks, s: SendRow, now: number): void {
  const row = lineOf(sql, s.message_id)
  if (!row) return
  sql.run(`DELETE FROM changes WHERE ref = ? AND kind = 'message' AND person_id IS NOT NULL`, s.message_id)
  hooks.change('message', now, { conv: s.conv_id, person: s.pressed_by, ref: s.message_id, data: { conv: s.conv_id, message: hooks.view(row as never) } })
}

/** A send known not to have gone: its line says "did not send" with the reason in words, and nothing will offer it again. `code` is one of `reasonWords`'s. */
export function failSend(sql: Sql, hooks: SendsHooks, s: SendRow, code: string, service: string, now: number): void {
  sql.run(`UPDATE chat_sends SET outcome = 'refused', reason = ?, settled_at = ? WHERE id = ?`, reasonWords(code, service), now, s.id)
  sql.run(`UPDATE messages SET send_state = 'failed' WHERE id = ? AND ext_id IS NULL`, s.message_id)
  tellPresser(sql, hooks, s, now)
}

/**
 * The service's own message is this send: the line takes the service's id, time and words and is no longer pending, and everyone in the conversation is told of it as of a new message. If a line for that service id
 * already stands (the copy came back before the answer and was not matched), the pending line goes and the copy is the one line. A send whose line is gone (retried, discarded) only records how it ended.
 */
export function sentAs(sql: Sql, hooks: SendsHooks, s: SendRow, copy: { extId: string; at: number; text: string; editedAt: number | null }, outcome: 'sent' | 'went', now: number): void {
  const existing = sql.all<{ id: number }>('SELECT id FROM messages WHERE conv_id = ? AND ext_id = ?', s.conv_id, copy.extId)[0]
  const line = lineOf(sql, s.message_id)
  if (existing && existing.id !== s.message_id) {
    // Only the PENDING line goes: a line the send points to that already is a service message (the person said it went and it merged into a lookalike) is someone's real message and stays.
    if (line && line.ext_id === null) removeLine(sql, hooks, s, now)
    sql.run('UPDATE chat_sends SET message_id = ?, outcome = ?, settled_at = ? WHERE id = ?', existing.id, outcome, now, s.id)
    return
  }
  sql.run('UPDATE chat_sends SET outcome = ?, settled_at = ? WHERE id = ?', outcome, now, s.id)
  if (!line || line.ext_id !== null) return
  sql.run('UPDATE messages SET ext_id = ?, at = ?, text = ?, edited_at = ?, send_state = NULL WHERE id = ?', copy.extId, copy.at, copy.text, copy.editedAt, s.message_id)
  sql.run('DELETE FROM changes WHERE ref = ?', s.message_id)
  const fresh = lineOf(sql, s.message_id)
  hooks.change('message', now, { conv: s.conv_id, ref: s.message_id, data: { conv: s.conv_id, message: hooks.view(fresh as never) } })
}

/** The pending line goes: the person's page is told it is gone. Used when the copy is another line, and when a failed one is discarded or retried. */
export function removeLine(sql: Sql, hooks: SendsHooks, s: SendRow, now: number): void {
  sql.run('DELETE FROM messages WHERE id = ?', s.message_id)
  sql.run('DELETE FROM changes WHERE ref = ?', s.message_id)
  hooks.change('delete', now, { conv: s.conv_id, person: s.pressed_by, data: { conv: s.conv_id, id: s.message_id, author: s.pressed_by } })
}

/**
 * Time moves two states on, for the sends of one chat (or every chat, given none). A send never offered within five minutes was never taken, so nothing was sent: it is "did not send". A send offered and not
 * answered for ten minutes may have gone: it is "check", and from then on only the person settles it. Neither puts a send back to be offered. Cheap: it reads the sends not yet settled, by the index.
 */
export function sweepSends(sql: Sql, hooks: SendsHooks, now: number, chats: readonly string[], serviceName: (chat: string) => string): number {
  let moved = 0
  for (const chat of chats) {
    for (const s of sql.all<SendRow>('SELECT * FROM chat_sends WHERE chat_id = ? AND settled_at IS NULL AND offered_at IS NULL AND created_at <= ?', chat, now - SEND_UNTAKEN_MS)) {
      failSend(sql, hooks, s, 'NOT_TAKEN', serviceName(chat), now)
      moved += 1
    }
    for (const s of sql.all<SendRow>('SELECT * FROM chat_sends WHERE chat_id = ? AND settled_at IS NULL AND outcome IS NULL AND offered_at IS NOT NULL AND offered_at <= ?', chat, now - SEND_CHECK_AFTER_MS)) {
      sql.run(`UPDATE chat_sends SET outcome = 'unknown' WHERE id = ?`, s.id)
      sql.run(`UPDATE messages SET send_state = 'check' WHERE id = ? AND ext_id IS NULL`, s.message_id)
      tellPresser(sql, hooks, s, now)
      moved += 1
    }
  }
  return moved
}

export { sendOf }
