/**
 * THE KEPT SUMMARY OF EVERY CONVERSATION (migration 24; ADR 0001 decision 46), and the one place that writes it.
 *
 * ── WHY IT EXISTS ────────────────────────────────────────────────────────
 * Every list, every count of the menu and every mailbox's figures were answered by FOLDING EVERY MESSAGE of the store (`foldEveryConversation`, src/store/store.ts): about 34,000 rows read to show one screen, again after
 * every sleep of the object, growing with the mailbox. What a screen needs of a conversation is a few facts that are functions of its own messages (is it open, is it unread, which message came in last, how many drafts wait,
 * which message the row shows), so they are kept in one row per conversation and read by key, and a read costs the rows it shows.
 *
 * ── WHAT IS KEPT, AND WHAT IS NOT ────────────────────────────────────────
 * Kept: what the rules of `foldConversation` (src/store/fold.ts) say of the conversation's own messages, and the pointers a list row and a "who wrote last" placement read (`conversation_summary`, `conversation_party`).
 * NOT kept: anything that hangs on a contact or a mailbox row, because one change there would have to rewrite many conversations: whether the sender is an automated one (read from the contact when a fact is made), a
 * contact's Clients and name, a mailbox's name and address. The message the envelope is read from is kept (`inbound_*`); the judgment of whoever wrote it is not.
 *
 * ── HOW IT CANNOT DRIFT ──────────────────────────────────────────────────
 * Not by every write path remembering to call something: about eighty statements write `message` and `conversation`, and the next one added would forget. SQLITE does it, in the statement that changes the row: a trigger
 * on `message` and on `conversation` (migration 24) writes the conversation's id into `summary_dirty`, in the same write as the change itself, so a conversation that changed is never without a mark. `settle` brings every
 * marked conversation's summary up to date from its messages and removes the mark, and EVERY READ OF THE SUMMARY SETTLES FIRST (the store's `settled`), so nothing reads a summary a write has made stale, and a write that
 * was cut off before it was settled is settled by the next read. A conversation is in `summary_dirty` or its summary equals what `compute` says of its messages: that is the invariant, and `check` (run by the daily pass, and
 * by the test of every write path the suites exercise) reads every conversation again and says where it does not hold.
 *
 * The triggers name the columns the summary reads (`SUMMARY_MESSAGE_COLUMNS`, `SUMMARY_CONVERSATION_COLUMNS`), and the migration's text is held equal to these lists by a test: a column added to what `compute` reads is a
 * new migration that adds it to the trigger, never an edit of migration 24.
 *
 * Pure over the SQL it is given, so it runs under plain `bun` against the real migrations.
 */

import type { ConversationState, MessageStatus } from '../types'
import { type FoldRow, foldConversation, foldRow } from './fold'
import { chatKindSql, isMailboxKind } from './kinds'
import { jsonArray, type Row, text, textOrNull } from './rows'
import type { InboxSql } from './schema'

/** The columns of `message` the summary is made from: a change to one marks the conversation. Migration 24's trigger names exactly these. */
export const SUMMARY_MESSAGE_COLUMNS = [
  'conversation_id',
  'identity_id',
  'gmail_id',
  'jmap_id',
  'status',
  'direction',
  'labels',
  'list_unsubscribe',
  'clef_junk',
  'read_at',
  'read_by',
  'closed_at',
  'closed_by',
  'sent_at',
  'created_at',
  'from_header',
  'telegram_to_me',
  'deleted_at',
] as const

/** The columns of `conversation` the summary copies or reads: a change to one marks the conversation. Migration 24's trigger names exactly these. */
export const SUMMARY_CONVERSATION_COLUMNS = [
  'mailbox_id',
  'last_activity_at',
  'sort',
  'sort_by',
  'telegram_kind',
  'text_kind',
] as const

/** How many marked conversations one pass of `settle` takes: a statement binds a list of ids as one JSON value, so the bound is the work, not the binding. */
const BATCH = 200

/** What the summary says of a conversation: `conversation_summary`, a row each, without its change number. */
export interface Summary {
  conversationId: string
  /** The conversation's own row number: it breaks a tie between two with the same last activity, as every list orders (`ORDER BY last_activity_at DESC, rowid DESC`). */
  seq: number
  mailboxId: string | null
  lastActivityAt: string
  /** `group` or `channel` for a Telegram chat with many people, or a texts group (`chatKindSql`); null for every other. */
  chatKind: 'group' | 'channel' | null
  /** A person's call on Bulk, as the conversation holds it (`spamCallOf` reads it). */
  sort: string | null
  sortBy: string | null
  open: boolean
  unread: boolean
  readBy: string | null
  readAt: string | null
  closedBy: string | null
  closedAt: string | null
  /** Drafts waiting on it (`PENDING`). */
  drafts: number
  /** The message a list row shows: the newest that is not a draft, else the newest draft; null when it has none. */
  newestId: string | null
  /** The draft waiting that a list row shows (a send Gmail never confirmed first, else the newest); null when none waits. */
  draftId: string | null
  /** The newest message that is not a draft: which way it went, when, and who wrote it as it names them; and the newest row number among them (`through`). Null and 0 when there is none. */
  latestDirection: 'in' | 'out' | null
  latestAt: string | null
  latestFrom: string | null
  through: number
  /** A Telegram group has a message addressed to the owner that no message of theirs came after; null for every other conversation. */
  needsReply: boolean | null
  /** The newest message that came in and is counted (`foldConversation`): which, from whom, when, and the envelope facts Bulk is judged from. Null when none. */
  inboundId: string | null
  inboundIdentityId: string | null
  inboundAt: string | null
  inboundLabels: string[]
  inboundUnsubscribe: boolean
  inboundJunk: number | null
}

/** One identity's part in a conversation: the newest time a message from it came in, and the newest message of either direction, none of them drafts. */
export interface Party {
  identityId: string
  wroteAt: string | null
  touchedAt: string | null
}

/** A conversation's summary with its parties and the number of the change that last altered it. */
export interface Kept extends Summary {
  changedNo: number
}

/** What `check` found. All zero when the invariant holds. */
export interface SummaryCheck {
  /** Conversations compared. */
  checked: number
  /** A conversation with no summary row. */
  missing: number
  /** A summary row that differs from what its messages say (a row or its parties). */
  stale: number
  /** A summary row, or party rows, of a conversation that is gone. */
  extra: number
}

/** The columns the compute reads of a message: the fold's and the ones a list row and a placement need. */
const MESSAGE_SELECT = `
  SELECT m.id, m.rowid AS seq, m.conversation_id, m.identity_id, m.gmail_id, m.jmap_id, m.status, m.direction, m.labels, m.list_unsubscribe, m.clef_junk,
         m.read_at, m.read_by, m.closed_at, m.closed_by, coalesce(m.sent_at, m.created_at) AS at, m.created_at, m.from_header, m.telegram_to_me, m.deleted_at
    FROM message m`

/** A message as the summary reads it. */
interface Msg extends FoldRow {
  seq: number
  createdAt: string
  status: MessageStatus
  direction: 'in' | 'out'
  fromHeader: string
  telegramToMe: boolean
  deleted: boolean
}

const msgOf = (r: Row): Msg => ({
  ...foldRow(r),
  seq: Number(r.seq),
  createdAt: text(r.created_at),
  status: text(r.status) as MessageStatus,
  direction: text(r.direction) === 'in' ? 'in' : 'out',
  fromHeader: text(r.from_header),
  telegramToMe: Number(r.telegram_to_me) === 1,
  deleted: r.deleted_at !== null && r.deleted_at !== undefined,
})

/** The conversation's own columns the summary copies, with the kind of its mailbox. */
interface Conv {
  id: string
  seq: number
  mailboxId: string | null
  mailboxKind: string | null
  lastActivityAt: string
  chatKind: 'group' | 'channel' | null
  telegramKind: string | null
  textKind: string | null
  sort: string | null
  sortBy: string | null
}

const CONVERSATION_SELECT = `
  SELECT c.id, c.rowid AS seq, c.mailbox_id, mb.kind AS mailbox_kind, c.last_activity_at, ${chatKindSql()} AS chat_kind,
         c.telegram_kind, c.text_kind, c.sort, c.sort_by
    FROM conversation c
    LEFT JOIN mailbox mb ON mb.id = c.mailbox_id`

const convOf = (r: Row): Conv => ({
  id: text(r.id),
  seq: Number(r.seq),
  mailboxId: textOrNull(r.mailbox_id),
  mailboxKind: textOrNull(r.mailbox_kind),
  lastActivityAt: text(r.last_activity_at),
  chatKind: r.chat_kind === 'group' || r.chat_kind === 'channel' ? r.chat_kind : null,
  telegramKind: textOrNull(r.telegram_kind),
  textKind: textOrNull(r.text_kind),
  sort: textOrNull(r.sort),
  sortBy: textOrNull(r.sort_by),
})

/** The later of two: a time (an ISO string) sorts as text. */
const later = (a: string | null, b: string): string => (a === null || b > a ? b : a)

/** The one of `list` that comes first by `before` (a is ahead of b), or null for none: the SQL's `ORDER BY ... LIMIT 1`. */
function first<T>(list: readonly T[], before: (a: T, b: T) => boolean): T | null {
  let found: T | null = null
  for (const m of list) if (found === null || before(m, found)) found = m
  return found
}

/** `a` is later than `b`: the later `at`, then the later row (`ORDER BY coalesce(sent_at, created_at) DESC, rowid DESC`). */
const laterThan = (a: Msg, b: Msg): boolean => a.at > b.at || (a.at === b.at && a.seq > b.seq)

/** `a` is the draft a row shows before `b`: a send in doubt first, then the later creation, then the later row (`ORDER BY (status = 'sending') DESC, created_at DESC, rowid DESC`). */
const shownBefore = (a: Msg, b: Msg): boolean => {
  const sending = Number(a.status === 'sending') - Number(b.status === 'sending')
  if (sending !== 0) return sending > 0
  return a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.seq > b.seq)
}

/** The placement's times for each identity that wrote or was written to: messages that are not drafts. */
function partiesFrom(messages: readonly Msg[]): Party[] {
  const parties = new Map<string, Party>()
  for (const m of messages) {
    const id = m.identityId ?? ''
    const party = parties.get(id) ?? { identityId: id, wroteAt: null, touchedAt: null }
    party.touchedAt = later(party.touchedAt, m.at)
    if (m.inbound) party.wroteAt = later(party.wroteAt, m.at)
    parties.set(id, party)
  }
  return [...parties.values()].sort((a, b) => a.identityId.localeCompare(b.identityId))
}

/** A Telegram group has a message addressed to the owner that no message of theirs came after; null where the question is not asked (a texts group is never owed a reply, and no other conversation is asked). */
function ownerIsOwedReply(conv: Conv, settled: readonly Msg[]): boolean | null {
  if (conv.textKind === 'group') return false
  if (conv.telegramKind !== 'group') return null
  let lastOut = ''
  for (const m of settled) if (m.direction === 'out' && m.at > lastOut) lastOut = m.at
  return settled.some((m) => m.inbound && m.telegramToMe && !m.deleted && m.at > lastOut)
}

/**
 * What the summary says of one conversation, from its row and its messages in the order they were stored (`ORDER BY rowid`). The ORDERS are the SQL's that read them before, spelled out, each held to that SQL by
 * test/summary.test.ts: the list row's message (`conversationsWhere`), the draft it shows, the newest message that is not a draft and `through` (`shape`), `needs_reply`, and the placement's times.
 */
export function compute(conv: Conv, messages: readonly Msg[]): { summary: Summary; parties: Party[] } {
  const kind = isMailboxKind(conv.mailboxKind) ? conv.mailboxKind : null
  // The judgment of the sender is read from the contact when a fact is made, so none is kept: an empty map says no sender is judged here.
  const folded = foldConversation(kind, [...messages], new Map())
  const state: ConversationState = folded.state
  const waiting = messages.filter((m) => m.draft)
  const settled = messages.filter((m) => !m.draft)
  const latest = first(settled, laterThan)
  // The list row's message: one that is not a draft first, then the later `at`, then the later row; a draft only when nothing else is there.
  const newest = latest ?? first(waiting, laterThan)
  const draft = first(waiting, shownBefore)
  const inbound = folded.newestInboundRow
  return {
    summary: {
      conversationId: conv.id,
      seq: conv.seq,
      mailboxId: conv.mailboxId,
      lastActivityAt: conv.lastActivityAt,
      chatKind: conv.chatKind,
      sort: conv.sort,
      sortBy: conv.sortBy,
      open: state.open,
      unread: state.unread,
      readBy: state.readBy,
      readAt: state.readAt,
      closedBy: state.closedBy,
      closedAt: state.closedAt,
      drafts: waiting.length,
      newestId: newest?.id ?? null,
      draftId: draft?.id ?? null,
      latestDirection: latest?.direction ?? null,
      latestAt: latest?.at ?? null,
      latestFrom: latest?.fromHeader ?? null,
      through: settled.reduce((n, m) => Math.max(n, m.seq), 0),
      needsReply: ownerIsOwedReply(conv, settled),
      inboundId: inbound?.id ?? null,
      inboundIdentityId: inbound?.identityId ?? null,
      inboundAt: inbound?.at ?? null,
      inboundLabels: inbound?.labels ?? [],
      inboundUnsubscribe: inbound?.listUnsubscribe ?? false,
      inboundJunk: inbound?.clefJunk ?? null,
    },
    parties: partiesFrom(settled),
  }
}

/** The columns of `conversation_summary` in the order the writes and the comparison read them. */
const SUMMARY_COLUMNS = [
  'conversation_id',
  'seq',
  'mailbox_id',
  'last_activity_at',
  'chat_kind',
  'sort',
  'sort_by',
  'open',
  'unread',
  'read_by',
  'read_at',
  'closed_by',
  'closed_at',
  'drafts',
  'newest_id',
  'draft_id',
  'latest_direction',
  'latest_at',
  'latest_from',
  'through',
  'needs_reply',
  'inbound_id',
  'inbound_identity_id',
  'inbound_at',
  'inbound_labels',
  'inbound_unsubscribe',
  'inbound_junk',
] as const

const flag = (b: boolean): number => (b ? 1 : 0)

/** A summary as the values of `SUMMARY_COLUMNS`, in order: what is written, and what two summaries are compared by. */
function values(s: Summary): unknown[] {
  return [
    s.conversationId,
    s.seq,
    s.mailboxId,
    s.lastActivityAt,
    s.chatKind,
    s.sort,
    s.sortBy,
    flag(s.open),
    flag(s.unread),
    s.readBy,
    s.readAt,
    s.closedBy,
    s.closedAt,
    s.drafts,
    s.newestId,
    s.draftId,
    s.latestDirection,
    s.latestAt,
    s.latestFrom,
    s.through,
    s.needsReply === null ? null : flag(s.needsReply),
    s.inboundId,
    s.inboundIdentityId,
    s.inboundAt,
    JSON.stringify(s.inboundLabels),
    flag(s.inboundUnsubscribe),
    s.inboundJunk,
  ]
}

/** A stored summary row, as a summary. */
export function summaryOf(r: Row): Kept {
  return {
    conversationId: text(r.conversation_id),
    seq: Number(r.seq),
    mailboxId: textOrNull(r.mailbox_id),
    lastActivityAt: text(r.last_activity_at),
    chatKind: r.chat_kind === 'group' || r.chat_kind === 'channel' ? r.chat_kind : null,
    sort: textOrNull(r.sort),
    sortBy: textOrNull(r.sort_by),
    open: Number(r.open) === 1,
    unread: Number(r.unread) === 1,
    readBy: textOrNull(r.read_by),
    readAt: textOrNull(r.read_at),
    closedBy: textOrNull(r.closed_by),
    closedAt: textOrNull(r.closed_at),
    drafts: Number(r.drafts),
    newestId: textOrNull(r.newest_id),
    draftId: textOrNull(r.draft_id),
    latestDirection: r.latest_direction === 'in' || r.latest_direction === 'out' ? r.latest_direction : null,
    latestAt: textOrNull(r.latest_at),
    latestFrom: textOrNull(r.latest_from),
    through: Number(r.through),
    needsReply: r.needs_reply === null || r.needs_reply === undefined ? null : Number(r.needs_reply) === 1,
    inboundId: textOrNull(r.inbound_id),
    inboundIdentityId: textOrNull(r.inbound_identity_id),
    inboundAt: textOrNull(r.inbound_at),
    inboundLabels: jsonArray<string>(r.inbound_labels),
    inboundUnsubscribe: Number(r.inbound_unsubscribe) === 1,
    inboundJunk: typeof r.inbound_junk === 'number' ? r.inbound_junk : null,
    changedNo: Number(r.changed_no ?? 0),
  }
}

const sameSummary = (a: Summary, b: Summary): boolean => JSON.stringify(values(a)) === JSON.stringify(values(b))
const sameParties = (a: readonly Party[], b: readonly Party[]): boolean => JSON.stringify(a) === JSON.stringify(b)

const partyOf = (r: Row): Party => ({
  identityId: text(r.identity_id),
  wroteAt: textOrNull(r.wrote_at),
  touchedAt: textOrNull(r.touched_at),
})

/** The conversations of a statement that takes its ids as one JSON value (a Durable Object's SQLite binds at most 100 values). */
const IDS = 'IN (SELECT value FROM json_each(?1))'

export class SummaryKeeper {
  constructor(private readonly sql: InboxSql) {}

  /**
   * Bring the summary of every marked conversation up to date, and remove the marks. Answers how many were settled. Nothing marked: one read of an empty table.
   * A conversation whose summary comes out as it already is is not written (a change that did not change what the screens show, such as a notification mark, writes nothing and takes no change number).
   */
  settle(): number {
    let settled = 0
    for (;;) {
      const ids = this.sql
        .exec(`SELECT conversation_id FROM summary_dirty ORDER BY conversation_id LIMIT ${BATCH}`)
        .toArray()
        .map((r) => text(r.conversation_id))
      if (ids.length === 0) return settled
      this.make(ids, true)
      settled += ids.length
    }
  }

  /** Every conversation's summary, the newest activity first: the order every list reads (`ORDER BY last_activity_at DESC, rowid DESC`). Settle first. */
  everyone(): Kept[] {
    return this.sql
      .exec(`SELECT * FROM conversation_summary ORDER BY last_activity_at DESC, seq DESC`)
      .toArray()
      .map(summaryOf)
  }

  /** The summaries of these conversations, as they are stored. Settle first: the keeper never answers from a conversation it has been told changed. */
  read(ids: readonly string[]): Kept[] {
    if (ids.length === 0) return []
    return this.sql
      .exec(`SELECT * FROM conversation_summary WHERE conversation_id ${IDS}`, JSON.stringify(ids))
      .toArray()
      .map(summaryOf)
  }

  /**
   * Compare every conversation's summary with what its messages say, and, when `repair` is set, write what they say. Reads every message of the store once: the daily pass and the tests, never a screen.
   * Conversations still marked are settled first when `repair` is set, and left out of the comparison otherwise (a marked conversation is allowed to differ: that is what the mark says).
   */
  check(repair: boolean): SummaryCheck {
    if (repair) this.settle()
    const out: SummaryCheck = { checked: 0, missing: 0, stale: 0, extra: 0 }
    const ids = this.sql
      .exec(
        `SELECT c.id AS id FROM conversation c WHERE c.id NOT IN (SELECT conversation_id FROM summary_dirty) ORDER BY c.rowid`,
      )
      .toArray()
      .map((r) => text(r.id))
    const fix: string[] = []
    for (let from = 0; from < ids.length; from += BATCH) {
      const batch = ids.slice(from, from + BATCH)
      const { summaries, parties } = this.expected(batch)
      const kept = new Map(this.read(batch).map((s) => [s.conversationId, s] as const))
      const keptParties = this.partiesOf(batch)
      for (const id of batch) {
        out.checked += 1
        const want = summaries.get(id) as Summary
        const have = kept.get(id)
        if (have === undefined) {
          out.missing += 1
          fix.push(id)
        } else if (!sameSummary(want, have) || !sameParties(parties.get(id) ?? [], keptParties.get(id) ?? [])) {
          out.stale += 1
          fix.push(id)
        }
      }
    }
    // Rows of a conversation that is gone and was not marked when it went (a marked one is settled by the next read, as any other).
    const gone = this.sql
      .exec(
        `SELECT conversation_id AS id FROM conversation_summary
          WHERE conversation_id NOT IN (SELECT id FROM conversation) AND conversation_id NOT IN (SELECT conversation_id FROM summary_dirty)
         UNION SELECT conversation_id FROM conversation_party
          WHERE conversation_id NOT IN (SELECT id FROM conversation) AND conversation_id NOT IN (SELECT conversation_id FROM summary_dirty)`,
      )
      .toArray()
      .map((r) => text(r.id))
    out.extra = gone.length
    if (repair) {
      for (let from = 0; from < fix.length; from += BATCH) this.make(fix.slice(from, from + BATCH), false)
      for (let from = 0; from < gone.length; from += BATCH) this.make(gone.slice(from, from + BATCH), false)
    }
    return out
  }

  /** What the messages say of each of these conversations, without writing anything. */
  expected(ids: readonly string[]): { summaries: Map<string, Summary>; parties: Map<string, Party[]> } {
    const json = JSON.stringify(ids)
    const convs = new Map<string, Conv>()
    for (const r of this.sql.exec(`${CONVERSATION_SELECT} WHERE c.id ${IDS}`, json).toArray()) {
      const c = convOf(r)
      convs.set(c.id, c)
    }
    const messages = new Map<string, Msg[]>()
    for (const r of this.sql
      .exec(`${MESSAGE_SELECT} WHERE m.conversation_id ${IDS} ORDER BY m.rowid`, json)
      .toArray()) {
      const id = text(r.conversation_id)
      const list = messages.get(id) ?? []
      list.push(msgOf(r))
      messages.set(id, list)
    }
    const summaries = new Map<string, Summary>()
    const parties = new Map<string, Party[]>()
    for (const [id, conv] of convs) {
      const made = compute(conv, messages.get(id) ?? [])
      summaries.set(id, made.summary)
      parties.set(id, made.parties)
    }
    return { summaries, parties }
  }

  private partiesOf(ids: readonly string[]): Map<string, Party[]> {
    const out = new Map<string, Party[]>()
    for (const r of this.sql
      .exec(
        `SELECT conversation_id, identity_id, wrote_at, touched_at FROM conversation_party WHERE conversation_id ${IDS} ORDER BY conversation_id, identity_id`,
        JSON.stringify(ids),
      )
      .toArray()) {
      const id = text(r.conversation_id)
      const list = out.get(id) ?? []
      list.push(partyOf(r))
      out.set(id, list)
    }
    return out
  }

  /** The number of the change being made: one for everything a pass alters, taken only when something is. */
  private nextChange(): number {
    this.sql.exec(`UPDATE summary_clock SET n = n + 1 WHERE id = 'n'`)
    return Number(this.sql.exec(`SELECT n FROM summary_clock WHERE id = 'n'`).one().n)
  }

  /**
   * Write what the messages say of these conversations (those that differ), delete the summary and parties of one that is gone, and, when `marks` is set, remove their marks. The marks go last: a pass cut off before
   * it ends leaves the conversations marked, and the next read settles them again.
   */
  private make(ids: readonly string[], marks: boolean): void {
    const json = JSON.stringify(ids)
    const { summaries, parties } = this.expected(ids)
    const kept = new Map(this.read(ids).map((s) => [s.conversationId, s] as const))
    const keptParties = this.partiesOf(ids)
    let change: number | null = null
    for (const id of ids) {
      const want = summaries.get(id)
      if (want === undefined) {
        // The conversation is gone: nothing of it is kept.
        if (kept.has(id) || keptParties.has(id)) {
          this.sql.exec(`DELETE FROM conversation_summary WHERE conversation_id = ?1`, id)
          this.sql.exec(`DELETE FROM conversation_party WHERE conversation_id = ?1`, id)
        }
        continue
      }
      const have = kept.get(id)
      const wantParties = parties.get(id) ?? []
      if (have === undefined || !sameSummary(want, have)) {
        change ??= this.nextChange()
        this.sql.exec(
          `INSERT OR REPLACE INTO conversation_summary (${SUMMARY_COLUMNS.join(', ')}, changed_no)
           VALUES (${[...SUMMARY_COLUMNS, 'changed_no'].map((_, n) => `?${n + 1}`).join(', ')})`,
          ...values(want),
          change,
        )
      }
      if (!sameParties(wantParties, keptParties.get(id) ?? [])) {
        this.sql.exec(`DELETE FROM conversation_party WHERE conversation_id = ?1`, id)
        for (const p of wantParties)
          this.sql.exec(
            `INSERT INTO conversation_party (conversation_id, identity_id, wrote_at, touched_at) VALUES (?1, ?2, ?3, ?4)`,
            id,
            p.identityId,
            p.wroteAt,
            p.touchedAt,
          )
      }
    }
    if (marks) this.sql.exec(`DELETE FROM summary_dirty WHERE conversation_id ${IDS}`, json)
  }
}
