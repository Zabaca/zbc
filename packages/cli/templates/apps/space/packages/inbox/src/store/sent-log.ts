// The sent log: one row for every message the space sent, with WHEN, on what channel, whether it went out at a set time, and whether it opened its chat. It says nothing else: no text, no address, no name, no id of a person
// or of a conversation. It is what a warehouse is let read (the space's reads door, packages/space/src/reads-door.ts), so what it holds is a count's worth and no more.
//
// IT IS READ, NEVER KEPT. No table and no column, so no migration (a store a newer build migrated refuses an older one, which would make a deploy of this one a one-way step): every row is worked out from what the store already
// writes for every send, the audit. The audit is append-only and nothing prunes it, so the log reaches back to the first send. What each field rests on:
//
//   - a row is an audit entry `message.send` (the transports write one each when the message is filed as sent: Gmail, the install's mail server, Cloudflare, Telegram, the phone's texts). Its `at` is when the send was
//     filed, and its id is the log's id. A send whose outcome nobody confirmed (the owner's "it did go out" on a Cloudflare send that was never reported) writes no `message.send`, so it is not in the log: the log lists
//     sends the space knows went out.
//   - the channel is `telegram` where the entry names Telegram's own id for the message, `texts` where it names a phone chat and no Telegram id, and `mail` for the rest (a filed message). A transport added later is `mail`
//     until it is named here, never dropped.
//   - SENT AT A SET TIME is not written anywhere as a fact: the schedule is a row that is spent the moment the send is made. It is read from the audit instead: a send is scheduled when the newest schedule entry
//     (`draft.schedule`) of that draft was still in force (no `draft.unschedule`, `draft.send-held` or `draft.update` after it, each of which ends a schedule) and its time had come when the send was claimed (the
//     `message.sending` entry; the entry of the send itself where there is none). A press of Send before the time is claimed earlier than the time, so it is not scheduled. What this cannot tell is a press of Send in the
//     seconds between the time and the alarm that would have made the same send: it is counted as scheduled.
//   - FIRST IN ITS CHAT: for Telegram, the claim says so itself (`opening`: a first message to a person, with no chat open yet); for texts, the claim names a number and no chat; for mail, no other message of the
//     conversation (received, or sent and filed) is older than this one. Null where it cannot be told: the message is no longer there (deleted for everyone) or its claim is not on record.
//
// A log entry is the only thing that leaves this file; the audit's own text (a send's whole message is in its `after`) is read only through `json_extract` of the few keys named here.

import { SCHEDULE_AHEAD_DAYS } from './schedule'
import type { InboxSql } from './schema'

/** The most entries one read answers, and the count it answers when none is asked for. */
export const SENT_LOG_MAX = 5000
export const SENT_LOG_DEFAULT = 1000

/** One send, with nothing about who it went to or what it said. */
export interface SentLogEntry {
  /** The send's own number in the store's audit: it only grows, and never changes. */
  id: number
  /** When the send was filed as sent (ISO, UTC). */
  at: string
  /** `mail`, `telegram` or `texts`; `chat` for a send into a connected chat, which the space adds from Meet's own record (workspace/src/meet-sent-log.ts). */
  channel: string
  /** Whether it went out at a time that had been set for it, and not the moment someone pressed Send. */
  scheduled: boolean
  /** Whether it was the first message of its chat; null where the store cannot say. */
  firstInChat: boolean | null
}

export interface SentLogPage {
  /** Oldest first, by when the send was filed. */
  sends: SentLogEntry[]
  /** True when more than `limit` sends are at or after `since`: ask again from the last entry's `at` (a send is the same send under the same id however many times it is read). */
  more: boolean
}

export interface SentLogQuery {
  /** ISO time: only sends filed at or after it. Null reads from the first send. */
  since: string | null
  limit: number
}

const DAY_MS = 24 * 60 * 60_000

/** What an audit entry that bears on a send says, with only the few keys the log reads (never the entry's text). */
interface Event {
  id: number
  at: string
  action: string
  subject: string
  /** `after.at` of a `draft.schedule` entry: the time the send was set for. */
  scheduledFor: string | null
  /** `after.opening` of a Telegram claim. */
  opening: boolean
  /** Whether a texts claim named a chat (a number alone means no chat was open). */
  hasChat: boolean
  /** Whether a texts claim named a bare number. */
  hasNumber: boolean
}

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v))
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export function readSentLog(sql: InboxSql, query: SentLogQuery): SentLogPage {
  const limit = Math.min(Math.max(Math.trunc(query.limit), 1), SENT_LOG_MAX)
  const rows = sql
    .exec(
      `SELECT id, at, subject,
              json_extract(after, '$.telegramId') AS telegram_id,
              json_extract(after, '$.chat') AS chat
         FROM audit
        WHERE action = 'message.send' AND at >= ?1
        ORDER BY at, id
        LIMIT ?2`,
      query.since ?? '',
      limit + 1,
    )
    .toArray()
  const more = rows.length > limit
  const page = rows.slice(0, limit)
  if (page.length === 0) return { sends: [], more: false }

  // What happened to each draft of the page before it went: its schedules and its claim. One read over the window those can lie in (a schedule is at most `SCHEDULE_AHEAD_DAYS` ahead of when it was set).
  const lo = new Date(Date.parse(str(page[0]?.at)) - (SCHEDULE_AHEAD_DAYS + 1) * DAY_MS).toISOString()
  const hi = str(page[page.length - 1]?.at)
  const subjects = [...new Set(page.map((r) => str(r.subject)))]
  const events = new Map<string, Event[]>()
  for (const r of sql
    .exec(
      `SELECT id, at, action, subject,
              json_extract(after, '$.at') AS scheduled_for,
              json_extract(after, '$.opening') AS opening,
              json_extract(after, '$.chat') AS chat,
              json_extract(after, '$.number') AS number
         FROM audit
        WHERE at >= ?1 AND at <= ?2
          AND action IN ('draft.schedule', 'draft.unschedule', 'draft.send-held', 'draft.update', 'message.sending')
          AND subject IN (SELECT value FROM json_each(?3))
        ORDER BY id`,
      lo,
      hi,
      JSON.stringify(subjects),
    )
    .toArray()) {
    const event: Event = {
      id: num(r.id),
      at: str(r.at),
      action: str(r.action),
      subject: str(r.subject),
      scheduledFor: typeof r.scheduled_for === 'string' ? r.scheduled_for : null,
      opening: r.opening === 1 || r.opening === true,
      hasChat: r.chat !== null && r.chat !== undefined,
      hasNumber: r.number !== null && r.number !== undefined,
    }
    const list = events.get(event.subject)
    if (list) list.push(event)
    else events.set(event.subject, [event])
  }

  const sends = page.map((r): SentLogEntry => {
    const id = num(r.id)
    const subject = str(r.subject)
    const channel =
      r.telegram_id !== null && r.telegram_id !== undefined
        ? 'telegram'
        : r.chat !== null && r.chat !== undefined
          ? 'texts'
          : 'mail'
    const before = (events.get(subject) ?? []).filter((e) => e.id < id)
    const claim = [...before].reverse().find((e) => e.action === 'message.sending')
    const claimedAt = Date.parse(claim?.at ?? str(r.at))
    // The schedule in force when the send was claimed: the newest `draft.schedule`, unless something ended it since.
    let setFor: string | null = null
    for (const e of before) {
      if (claim !== undefined && e.id >= claim.id) break
      if (e.action === 'draft.schedule') setFor = e.scheduledFor
      else if (e.action !== 'message.sending') setFor = null
    }
    const scheduled = setFor !== null && Date.parse(setFor) <= claimedAt
    return {
      id,
      at: str(r.at),
      channel,
      scheduled,
      firstInChat: firstInChat(sql, channel, subject, claim),
    }
  })
  return { sends, more }
}

/** Whether the send opened its chat, or null where it cannot be told (see the head of this file). */
function firstInChat(sql: InboxSql, channel: string, subject: string, claim: Event | undefined): boolean | null {
  if (channel === 'telegram') return claim === undefined ? null : claim.opening
  if (channel === 'texts') return claim === undefined ? null : claim.hasNumber && !claim.hasChat
  const id = subject.startsWith('message:') ? subject.slice('message:'.length) : ''
  const own = sql
    .exec(`SELECT conversation_id, rowid, coalesce(sent_at, created_at) AS t FROM message WHERE id = ?1`, id)
    .toArray()[0]
  if (own === undefined || own.conversation_id === null || own.conversation_id === undefined) return null
  const earlier = sql
    .exec(
      `SELECT 1 FROM message o
        WHERE o.conversation_id = ?1 AND o.rowid != ?2
          AND (o.direction = 'in' OR o.status IN ('sent', 'manual-sent'))
          AND (coalesce(o.sent_at, o.created_at) < ?3 OR (coalesce(o.sent_at, o.created_at) = ?3 AND o.rowid < ?2))
        LIMIT 1`,
      own.conversation_id,
      own.rowid,
      own.t,
    )
    .toArray()
  return earlier.length === 0
}
