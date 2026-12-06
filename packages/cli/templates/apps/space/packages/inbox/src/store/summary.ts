/**
 * THE KEPT SUMMARY OF EVERY CONVERSATION AND THE MENU'S TOTALS (migration 24; ADR 0001 decision 46), and the one place that writes them.
 *
 * ── WHY IT EXISTS ────────────────────────────────────────────────────────
 * Every list, every count of the menu and every mailbox's figures were answered by FOLDING EVERY MESSAGE of the store (`foldEveryConversation`, src/store/store.ts): tens of thousands of rows read to show one screen, again after
 * every sleep of the object, growing with the mailbox. What a screen needs of a conversation is a few facts that are functions of its messages and of the people on it, so they are kept in one row per conversation and read by
 * key, and a read costs the rows it shows. The menu's counts are kept too, as the menu counts them (rows, a person each), so a menu read costs the number of its lines.
 *
 * ── TWO STAGES, AND WHAT EACH IS A FUNCTION OF ───────────────────────────
 * Stage one is a function of the conversation's own messages and its row: the state `foldConversation` (src/store/fold.ts) says, the message and the draft a list row shows, which way the newest message went, `through`,
 * whether a Telegram group owes a reply, the newest inbound message's envelope, and each identity's newest times (`conversation_party`). Stage two is a function of stage one and of the people on the conversation: who they are
 * and which Clients they are linked to, whether the sender of the newest inbound message is an automated one, whether the conversation is Bulk, which person it is listed under and under which Client's people (`placeConversation`,
 * src/store/placement.ts), and what the conversation adds to each count of the menu (`partsOf`). A change to a message marks the conversation for both stages (`summary_dirty`); a change to who is on it or what is known of them (a
 * participant, an identity, a contact's name or Client, a Telegram person) marks it for stage two only (`summary_people_dirty`), which reads no message.
 *
 * ── THE TOTALS ───────────────────────────────────────────────────────────
 * `menu_part` holds what each conversation adds to each count (a view, a mailbox, a Client: a person's row in it, and whether it is unread), `menu_ref` how many conversations hold each person in each count, and `menu_total` the
 * counts. All three are written in the same transaction as the summary row, by `Parts.apply`, from the difference between a conversation's old and new parts, so a count never has to be recounted. Rows are keyed by CONTACT; the
 * space puts a teammate known by two contacts in one row, which is applied when the totals are read (`rowCounts`'s `team`), from the few contacts of the team.
 *
 * ── HOW IT CANNOT DRIFT ──────────────────────────────────────────────────
 * Not by every write path remembering to call something: about eighty statements write `message` and `conversation`, and the next one added would forget. SQLITE does it, in the statement that changes the row (migration 24's
 * triggers). `settle` brings every marked conversation up to date and removes the mark, and EVERY READ OF THE SUMMARY SETTLES FIRST (the store's `settled`), so nothing reads a summary a write has made stale, and a write that was cut
 * off before it was settled is settled by the next read. A conversation is marked or its summary, parties, parts and the totals equal what stages one and two say of it now: that is the invariant, and `check` (the daily pass, and the
 * tests of every write path the suites exercise) reads every conversation again, says where it does not hold, and repairs it. What stage two read that no trigger watches (the owner's addresses, the team, the rules' constants) is
 * a fingerprint in `summary_meta`, compared on every settle: a difference marks every conversation for stage two.
 *
 * The triggers name the columns the summary reads (`SUMMARY_MESSAGE_COLUMNS`, `SUMMARY_CONVERSATION_COLUMNS`), and the migration's text is held equal to these lists by a test: a column added to what `compute` reads is a
 * new migration that adds it to the trigger, never an edit of migration 24.
 *
 * ── THE BUILD, IN STEPS ──────────────────────────────────────────────────
 * The migration makes no summary: it says one is owed (`summary_meta` `backfill`), and a rule that changed says the same for stage two. `backfill` makes a bounded number of conversations at a time from a cursor, the object's start
 * one bound and the alarm's turns the rest, and until it is done every read answers the old way, so no start is as long as the store is big and no screen shows a conversation that has no summary. The daily check is in windows too (`checkWindow`).
 *
 * ── THE WAY BACK ─────────────────────────────────────────────────────────
 * `READS_THE_SUMMARY` is the switch in code: false and every read answers the old way, from the fold of the messages (the old code is kept beside the new, and the tests run both), while the triggers go on marking.
 *
 * Pure over the SQL it is given, so it runs under plain `bun` against the real migrations.
 */

import { CLEF_JUNK_THRESHOLD, isBulk, type MailScope } from '../queue'
import type { ConversationState, Envelope, MessageStatus, QueueFact } from '../types'
import { type FoldRow, foldConversation, foldRow, spamCallOf } from './fold'
import { chatKindSql, isMailboxKind } from './kinds'
import { isInside, type PlacementCandidate, placeConversation } from './placement'
import type { RowCounts } from './row-counts'
import { jsonArray, type Row, text, textOrNull } from './rows'
import type { InboxSql } from './schema'
import { scopeWhere } from './scope'

/**
 * THE SWITCH BACK TO THE FOLD. True: the lists, the counts and the menu read the kept summary. False: they answer the old way, by folding the messages (the code that did is kept beside), which is what an undo build
 * of this migration flips; the triggers stay and go on marking. A store option (`readsSummary`) overrides it, for the tests that run both.
 */
export const READS_THE_SUMMARY = true

/** Bump when a rule stage two applies changes in code (the Bulk labels, the placement): the fingerprint then marks every conversation. */
const RULES_VERSION = 1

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

/** One person on a conversation, as a list row and the menu read them. */
export interface Person {
  id: string
  name: string
  clientId: number | null
  /** The kind of the first of the contact's identities on the conversation. */
  kind: string
  /** The first email address of the contact on the conversation, or null. */
  here: string | null
  /** Every email address of the contact. */
  emails: string[]
}

/** Where a conversation is listed: under `everyone`'s pick in every list but a Client's, and under `byClient[id]` in that Client's. */
export interface PlacedJson {
  everyone: string | null
  byClient: Record<string, string>
}

/** What the summary says of a conversation: `conversation_summary`, a row each, without its change number. */
export interface Summary {
  conversationId: string
  /** The conversation's own row number: it breaks a tie between two with the same last activity, as every list orders (`ORDER BY last_activity_at DESC, rowid DESC`). */
  seq: number
  mailboxId: string | null
  lastActivityAt: string
  /** `group` or `channel` for a Telegram chat with many people, or a texts group (`chatKindSql`); null for every other. */
  chatKind: 'group' | 'channel' | null
  /** The kind of a text chat (`person`, `group`, a business's), which says whether it can be answered; null for every other conversation. */
  textKind: string | null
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
  // ── stage two ──
  /** The sender of the newest inbound message is an automated one (`senderJudgments`): false for a group chat and for a conversation in no mailbox. */
  automated: boolean
  /** The Clients of the people on it, each once, ascending. */
  clientIds: number[]
  /** Whether it is Bulk (`isBulk`, src/queue.ts). */
  bulk: boolean
  /** Who is on it, by their contact's row number. */
  people: Person[]
  placed: PlacedJson
}

/** One identity's part in a conversation: the newest time a message from it came in, and the newest message of either direction, none of them drafts. */
export interface Party {
  identityId: string
  wroteAt: string | null
  touchedAt: string | null
}

/** A conversation's summary with the number of the change that last altered it. */
export interface Kept extends Summary {
  changedNo: number
}

/**
 * What a conversation adds to the counts of its mailbox's status: whether it is open, open and unread, open and not Bulk, and open, not Bulk and unread; and to each of its Clients' counts, whether it is on them and open.
 * Counted in conversations (the statuses and the Clients' usage say how many conversations, where the menu says rows), kept in `menu_total` under `co:`, `cu:`, `cn:` and `cnu:` and the mailbox's id, and `cc:` and `cco:` and the Client's.
 */
export function openDims(s: Pick<Summary, 'mailboxId' | 'open' | 'unread' | 'bulk' | 'clientIds'>): string[] {
  // How many conversations each Client's people are on, and how many of those are open (`clientUsage`): a conversation with a Client's person on it, wherever it is.
  const clients = s.clientIds.flatMap((c) => [`cc:${c}`, ...(s.open ? [`cco:${c}`] : [])])
  if (s.mailboxId === null || !s.open) return clients
  return [
    ...clients,
    `co:${s.mailboxId}`,
    ...(s.unread ? [`cu:${s.mailboxId}`] : []),
    ...(s.bulk ? [] : [`cn:${s.mailboxId}`, ...(s.unread ? [`cnu:${s.mailboxId}`] : [])]),
  ]
}

/** What a conversation adds to one count of the menu: a person's row in it, and whether the conversation is unread. */
export interface Part {
  dim: string
  key: string
  unread: boolean
}

/** What `check` found. All zero when the invariant holds. */
/** The triggers migrations 24 and 25 make for the summary and the counts it keeps, by name: `summaryState` reports any that is missing, and a test holds the list to what a store at the head version has. */
export const SUMMARY_TRIGGERS = [
  'message_summary_insert',
  'message_summary_delete',
  'message_summary_update',
  'conversation_summary_insert',
  'conversation_summary_delete',
  'conversation_summary_update',
  'participant_summary_insert',
  'participant_summary_delete',
  'identity_summary_insert',
  'identity_summary_update',
  'identity_summary_delete',
  'contact_summary_update',
  'telegram_person_summary_insert',
  'telegram_person_summary_update',
  'message_hold_insert',
  'message_hold_delete',
  'message_hold_update',
  'conversation_hold_insert',
  'conversation_hold_delete',
  'conversation_hold_update',
  'contact_count_insert',
  'contact_count_delete',
  'mailbox_state_insert',
  'mailbox_state_update',
  'mailbox_state_delete',
] as const

/** What `SummaryKeeper.state` says of the kept summary on a real store: read, never written, so an apply can be verified from outside. */
export interface SummaryState {
  /** What the lists, counts and menu read: the kept summary, or the messages (the way back, or a build under way). */
  reads: 'summary' | 'messages'
  /** Why they read the messages, when they do. */
  because: 'building' | 'switched off' | null
  /** The build, when one is under way: its level (everything, or stage two alone), the id it has reached and whether the counts of what each mailbox holds are set. */
  building: { level: 'all' | 'people'; after: string; holds: boolean } | null
  /** The rules the placement was made under, and how many addresses it ranks inside. */
  rules: string | null
  inside: number
  /** Conversations marked and not yet settled (a quiet store holds none). */
  marked: { conversations: number; people: number }
  /** The change number the next change takes. */
  clock: number
  /** The triggers that keep the summary: how many a store has of the ones expected, and the names of any missing. */
  triggers: { expected: number; found: number; missing: string[] }
  /** The daily check: whether one is running, and the result of the last one that ended (counts only, as the log has it). */
  check: { running: boolean; last: (SummaryCheck & { facts: number; menu: number; at: string }) | null }
}

export interface SummaryCheck {
  /** Conversations compared. */
  checked: number
  /** A conversation with no summary row. */
  missing: number
  /** A summary row, its parties or its parts that differ from what its messages and people say. */
  stale: number
  /** A summary row, party rows or part rows of a conversation that is gone. */
  extra: number
  /** Rows of `menu_ref` or `menu_total` that differ from what the parts say. */
  totals: number
  /** Counts of what a mailbox holds, or of contacts, that differ from the tables. */
  holds: number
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

/** What stage two reads of the world, for a batch of conversations. */
interface World {
  /** By conversation: the people on it, in the order of their contacts. */
  people: Map<string, Person[]>
  /** An identity's contact. */
  contactOf: Map<string, string>
  /** The identities of the batch's inbound senders that the contact rules call automated. */
  judged: ReadonlySet<string>
  /** The owner's own addresses and the team's, lower case: ranked behind every outsider in a placement. */
  inside: ReadonlySet<string>
}

/** The envelope Bulk is judged from, as the queue reads it: Gmail and JMAP carry labels, a Cloudflare mailbox the classifier's score. */
export function envelopeOf(
  s: Pick<Summary, 'inboundId' | 'inboundLabels' | 'inboundUnsubscribe' | 'inboundJunk'>,
  kind: string | null,
  automated: boolean,
): Envelope | null {
  if (s.inboundId === null) return null
  return kind === 'cloudflare'
    ? { labels: [], listUnsubscribe: s.inboundUnsubscribe, automated, clefJunk: s.inboundJunk }
    : { labels: s.inboundLabels, listUnsubscribe: s.inboundUnsubscribe, automated }
}

/** Whether a conversation of this summary is Bulk: the queue's rule over the kept facts. */
export function bulkOf(s: Summary, kind: string | null): boolean {
  const spamCall = isMailboxKind(kind) ? spamCallOf(s.sort, s.sortBy) : undefined
  return isBulk({
    newestInbound: envelopeOf(s, kind, s.automated),
    clientIds: s.clientIds,
    ...(spamCall && { spamCall }),
  })
}

/** Stage two: who is on the conversation, where it is listed, whether the sender is automated and whether it is Bulk, from stage one and the world. */
function finish(core: Summary, parties: readonly Party[], kind: string | null, world: World): Summary {
  const people = world.people.get(core.conversationId) ?? []
  const clientIds = [...new Set(people.flatMap((p) => (p.clientId === null ? [] : [p.clientId])))].sort((a, b) => a - b)
  // The newest sender is judged for any conversation in a mailbox, but not a group chat (a member who is a bot does not make the group an automated sender's).
  const automated =
    core.chatKind !== 'group' &&
    core.inboundIdentityId !== null &&
    isMailboxKind(kind) &&
    world.judged.has(core.inboundIdentityId)
  // The newest time each contact wrote on the conversation and was touched on it: the identities' times, folded to their contacts.
  const times = new Map<string, { wroteAt: string | null; touchedAt: string | null }>()
  for (const p of parties) {
    const contact = world.contactOf.get(p.identityId)
    if (contact === undefined) continue
    const held = times.get(contact) ?? { wroteAt: null, touchedAt: null }
    if (p.wroteAt !== null && (held.wroteAt === null || p.wroteAt > held.wroteAt)) held.wroteAt = p.wroteAt
    if (p.touchedAt !== null && (held.touchedAt === null || p.touchedAt > held.touchedAt)) held.touchedAt = p.touchedAt
    times.set(contact, held)
  }
  const candidates: (PlacementCandidate & { clientId: number | null })[] = people.map((p) => ({
    contactId: p.id,
    name: p.name,
    clientId: p.clientId,
    addresses: p.emails,
    inside: isInside(p.emails, world.inside),
    wroteAt: times.get(p.id)?.wroteAt ?? null,
    touchedAt: times.get(p.id)?.touchedAt ?? null,
  }))
  const placed = placeConversation(candidates)
  const done: Summary = {
    ...core,
    automated,
    clientIds,
    people,
    placed: {
      everyone: placed.everyone,
      byClient: Object.fromEntries([...placed.byClient].map(([c, id]) => [String(c), id])),
    },
    bulk: false,
  }
  done.bulk = bulkOf(done, kind)
  return done
}

/**
 * What the conversation adds to each count of the menu (the rule is `rowCounts`'s, src/store/row-counts.ts, restated in parts): a person's row in a view is the contact the conversation is listed under; a conversation
 * holds that row in Closed when it is closed, else in Bulk or in the Inbox (and the Inbox of its mailbox), and in Drafts when a draft waits whatever its state. In an open conversation every person on it that is in the Client's
 * list the lists draw (a contact with no Client, or the pick among that Client's people) holds a line, which carries the unread of the whole person, and a contact with a Client holds a place in that Client's count.
 */
export function partsOf(s: Summary): Part[] {
  const out: Part[] = []
  const who = s.placed.everyone
  if (who !== null) {
    if (!s.open) out.push({ dim: 'v:closed', key: who, unread: s.unread })
    else if (s.bulk) out.push({ dim: 'v:bulk', key: who, unread: s.unread })
    else {
      out.push({ dim: 'v:inbox', key: who, unread: s.unread })
      if (s.mailboxId !== null) out.push({ dim: `m:${s.mailboxId}`, key: who, unread: s.unread })
    }
    if (s.drafts > 0) out.push({ dim: 'v:drafts', key: who, unread: s.unread })
  }
  if (s.open)
    for (const p of s.people) {
      const inClient = p.clientId !== null && s.placed.byClient[String(p.clientId)] === p.id
      if (p.clientId === null || inClient) out.push({ dim: 'line', key: p.id, unread: s.unread })
      if (inClient) out.push({ dim: `c:${p.clientId}`, key: p.id, unread: s.unread })
    }
  return out
}

/**
 * Stage one: what the summary says of one conversation, from its row and its messages in the order they were stored (`ORDER BY rowid`). The ORDERS are the SQL's that read them before, spelled out, each held to that SQL by
 * test/summary.test.ts: the list row's message (`conversationsWhere`), the draft it shows, the newest message that is not a draft and `through` (`shape`), `needs_reply`, and the placement's times. The stage-two fields are
 * left empty here and made by `finish`.
 */
export function compute(conv: Conv, messages: readonly Msg[]): { summary: Summary; parties: Party[] } {
  const kind = isMailboxKind(conv.mailboxKind) ? conv.mailboxKind : null
  // The judgment of the sender is made in stage two, from the contact: an empty map says no sender is judged here.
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
      textKind: conv.textKind,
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
      automated: false,
      clientIds: [],
      bulk: false,
      people: [],
      placed: { everyone: null, byClient: {} },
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
  'text_kind',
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
  'automated',
  'client_ids',
  'bulk',
  'people',
  'placed',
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
    s.textKind,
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
    flag(s.automated),
    JSON.stringify(s.clientIds),
    flag(s.bulk),
    JSON.stringify(s.people),
    JSON.stringify(s.placed),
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
    textKind: textOrNull(r.text_kind),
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
    automated: Number(r.automated) === 1,
    clientIds: jsonArray<number>(r.client_ids),
    bulk: Number(r.bulk) === 1,
    people: jsonArray<Person>(r.people),
    placed: JSON.parse(text(r.placed)) as PlacedJson,
    changedNo: Number(r.changed_no ?? 0),
  }
}

const sameSummary = (a: Summary, b: Summary): boolean => JSON.stringify(values(a)) === JSON.stringify(values(b))

const partyOf = (r: Row): Party => ({
  identityId: text(r.identity_id),
  wroteAt: textOrNull(r.wrote_at),
  touchedAt: textOrNull(r.touched_at),
})

/** The conversations of a statement that takes its ids as one JSON value (a Durable Object's SQLite binds at most 100 values). */
const IDS = 'IN (SELECT value FROM json_each(?1))'

/** What the keeper needs of the store it does not own: the judgment of senders (a rule of the contact), the owner's own addresses, the transaction, and the owner's address for the fingerprint. */
export interface KeeperPorts {
  judge: (identityIds: readonly string[]) => ReadonlySet<string>
  ownAddresses: () => ReadonlySet<string>
  transaction: <T>(fn: () => T) => T
  /** A number that is the same at two moments only if nothing wrote `summary_meta` between them (and no transaction was undone): the notes read once are kept while it is. */
  metaVersion: () => number
}

/** How one person stands in each count: whether they are a row in it, and whether the row is unread. */
type Flags = Map<string, [present: number, unread: number]>

/** The flags of one person from their `menu_ref` rows: a Client's count has the person unread when the person's line is (the whole person's, over every conversation of theirs that the lists keep). */
function flagsOf(rows: readonly { dim: string; n: number; u: number }[]): Flags {
  const line = rows.find((r) => r.dim === 'line')
  const lineUnread = line !== undefined && line.u > 0
  const out: Flags = new Map()
  for (const r of rows) {
    if (r.dim === 'line' || r.n <= 0) continue
    out.set(r.dim, [1, r.dim.startsWith('c:') ? Number(lineUnread) : Number(r.u > 0)])
  }
  return out
}

export class SummaryKeeper {
  constructor(
    private readonly sql: InboxSql,
    private readonly ports: KeeperPorts,
  ) {}

  /** The addresses of the team the placement ranks behind outsiders, lower case: the install's, given by the reads that have them. Kept, so the object's own settles after a restart use them; a difference is noticed by the next settle (`checkRules`). */
  setTeam(team: readonly string[]): void {
    const next = [...new Set(team.map((a) => a.trim().toLowerCase()))].sort()
    const json = JSON.stringify(next)
    if (this.meta('team') !== json) this.meta('team', json)
  }

  /** The teammates' address sets as the menu joins them (each teammate's company and sign-in address), kept for the daily comparison with the fold. */
  setTeamSets(sets: readonly (readonly string[])[]): void {
    const next = JSON.stringify(sets)
    if (this.meta('team_sets') !== next) this.meta('team_sets', next)
  }

  /** The address sets last given to `setTeamSets`; none before the first menu read. */
  teamSets(): string[][] {
    return jsonArray<string[]>(this.meta('team_sets') ?? '[]')
  }

  /**
   * A note of the summary's (`summary_meta`). Every settle asks for four (the rules, the team, the addresses inside and whether a build is under way) and a page's read settles a dozen times, so a menu read asked for them 40 times.
   * A note is read once and kept while nothing has written the table (`ports.metaVersion`), so a note another part of the store wrote is read again: it is never answered from before a write.
   */
  private notes = new Map<string, string | null>()
  private notesAt = Number.NaN

  private meta(key: string, value?: string): string | null {
    if (value === undefined) {
      const at = this.ports.metaVersion()
      if (at !== this.notesAt) {
        this.notes.clear()
        this.notesAt = at
      }
      if (this.notes.has(key)) return this.notes.get(key) ?? null
      const r = this.sql.exec(`SELECT value FROM summary_meta WHERE key = ?1`, key).toArray()[0]
      const found = r === undefined ? null : text(r.value)
      this.notes.set(key, found)
      return found
    }
    this.sql.exec(
      `INSERT INTO summary_meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2`,
      key,
      value,
    )
    return value
  }

  // ── THE BUILD ──────────────────────────────────────────────────────────
  // A summary that has to be made for conversations that have none (the first start after migration 24) or remade at stage two for all of them (a rule changed) is made in steps, a bounded number of conversations at a
  // time, in id order, with the cursor kept (`summary_meta` `backfill`). The migration itself marks nothing and reads nothing. While a build is under way the lists, the counts and the menu answer the old way, from the messages
  // (`LeadStore.readsSummary`), so no screen is ever shown a conversation that has no summary yet or a stale one; a write meanwhile is marked by its triggers and settled as ever. A step is idempotent: a conversation made
  // twice is written once.

  /** What the kept summary is doing, for a person to read on a real store (`SummaryState`). Reads a few rows and writes none. */
  state(reads: boolean, switchedOn: boolean, running: boolean): SummaryState {
    const count = (table: string) => Number(this.sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n)
    const have = new Set(
      this.sql
        .exec(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .toArray()
        .map((r) => text(r.name)),
    )
    const missing = SUMMARY_TRIGGERS.filter((t) => !have.has(t))
    const last = this.meta('last_check')
    const clock = this.sql.exec(`SELECT n FROM summary_clock WHERE id = 'n'`).toArray()[0]
    return {
      reads: reads ? 'summary' : 'messages',
      because: reads ? null : switchedOn ? 'building' : 'switched off',
      building: this.build(),
      rules: this.meta('rules'),
      inside: jsonArray<string>(this.meta('inside') ?? '[]').length,
      marked: { conversations: count('summary_dirty'), people: count('summary_people_dirty') },
      clock: clock === undefined ? 0 : Number(clock.n),
      triggers: { expected: SUMMARY_TRIGGERS.length, found: SUMMARY_TRIGGERS.length - missing.length, missing },
      check: { running, last: last === null ? null : JSON.parse(last) },
    }
  }

  /** Keep the result of a daily check that has ended, with when, for `state`. */
  noteCheck(found: SummaryCheck & { facts: number; menu: number }, at: string): void {
    this.meta('last_check', JSON.stringify({ ...found, at }))
  }

  /** Whether the summary of some conversation is yet to be made (a build is under way). */
  building(): boolean {
    return this.meta('backfill') !== null
  }

  private build(): { level: 'all' | 'people'; after: string; holds: boolean } | null {
    const v = this.meta('backfill')
    return v === null ? null : (JSON.parse(v) as { level: 'all' | 'people'; after: string; holds: boolean })
  }

  /** Begin a build at `level`, or widen one already under way (stage two alone is the narrower). */
  private startBuilding(level: 'all' | 'people'): void {
    const have = this.build()
    // One already under way starts again from the first conversation (a rule that changed makes what was made under the old one stale, behind the cursor too), at the wider of the two levels.
    if (have === null) this.meta('backfill', JSON.stringify({ level, after: '', holds: true }))
    else
      this.meta(
        'backfill',
        JSON.stringify({ level: have.level === 'all' ? 'all' : level, after: '', holds: have.holds }),
      )
  }

  /**
   * Make the summary of up to `limit` more conversations (in whole batches), moving the cursor in the same transaction, and answer whether more remain. The counts of what each mailbox holds are set from the tables in the first
   * step of a build that comes from the migration (one read of each table, no per-row work; the triggers have been counting from zero until then, and this sets them absolute in one transaction).
   */
  backfill(limit: number): boolean {
    this.checkRules()
    let left = limit
    for (;;) {
      const state = this.build()
      if (state === null) return false
      if (left <= 0) return true
      if (!state.holds) {
        this.ports.transaction(() => {
          this.writeHolds(this.tableHolds())
          this.meta('backfill', JSON.stringify({ ...state, holds: true }))
        })
        continue
      }
      const ids = this.sql
        .exec(
          `SELECT id FROM conversation WHERE id > ?1 ORDER BY id LIMIT ${Math.min(BATCH, Math.max(1, left))}`,
          state.after,
        )
        .toArray()
        .map((r) => text(r.id))
      if (ids.length === 0) {
        this.sql.exec(`DELETE FROM summary_meta WHERE key = 'backfill'`)
        return false
      }
      this.ports.transaction(() => {
        this.make(ids, state.level)
        this.meta('backfill', JSON.stringify({ ...state, after: ids[ids.length - 1] }))
      })
      left -= ids.length
    }
  }

  /** The addresses stage two ranks behind outsiders: the owner's own and the team's. */
  private inside(): Set<string> {
    // Read each time: another keeper over the same store (the daily pass, a test's check) may have been given a team since.
    const team = jsonArray<string>(this.meta('team') ?? '[]')
    return new Set([...[...this.ports.ownAddresses()].map((a) => a.trim().toLowerCase()), ...team])
  }

  /**
   * What stage two reads that no trigger watches, compared on every settle. The rules' constants (a version of the Bulk rule and the classifier's threshold) differ only on a deploy: every conversation is remade at
   * stage two, in steps (`backfill`). The addresses ranked inside (the owner's own and the team's) differ when the owner connects an account or the install's people change: the conversations of the contacts that hold an address that
   * came or went are marked, and no others, so what it costs is those conversations.
   */
  private checkRules(): void {
    const rules = JSON.stringify([RULES_VERSION, CLEF_JUNK_THRESHOLD])
    const keptRules = this.meta('rules')
    if (keptRules !== rules) {
      this.meta('rules', rules)
      // Every conversation is remade at stage two, in steps (`backfill`), not marked in one statement and settled in one read. The first time the rules are kept there is nothing made under others: a store with mail in
      // it was marked to be built by the migration.
      if (keptRules !== null) this.startBuilding('people')
    }
    const now = [...this.inside()].sort()
    const kept = this.meta('inside')
    if (kept === JSON.stringify(now)) return
    this.meta('inside', JSON.stringify(now))
    // The first time it is kept, every conversation is yet to be made (or remade) under it by the build.
    if (kept === null && this.building()) return
    const had = new Set(kept === null ? [] : jsonArray<string>(kept))
    const have = new Set(now)
    const moved = [...new Set([...had, ...have])].filter((a) => had.has(a) !== have.has(a))
    if (moved.length === 0) return
    // `+kind`: the plain test would let the planner walk the (kind, address) index of every email identity; the address is compared lower case and trimmed, as placement reads it.
    this.sql.exec(
      `INSERT OR IGNORE INTO summary_people_dirty (conversation_id)
       SELECT DISTINCT p.conversation_id FROM identity i JOIN participant p ON p.identity_id = i.id
        WHERE +i.kind = 'email' AND lower(trim(i.address)) IN (SELECT value FROM json_each(?1))`,
      JSON.stringify(moved),
    )
  }

  /**
   * Bring the summary of every marked conversation up to date, and remove the marks. Answers how many were settled. Nothing marked: one read of each of two empty tables.
   * A conversation whose summary comes out as it already is is not written (a change that did not change what the screens show, such as a notification mark, writes nothing and takes no change number).
   */
  settle(): number {
    this.checkRules()
    let settled = 0
    for (;;) {
      const ids = this.sql
        .exec(`SELECT conversation_id FROM summary_dirty ORDER BY conversation_id LIMIT ${BATCH}`)
        .toArray()
        .map((r) => text(r.conversation_id))
      if (ids.length === 0) break
      this.ports.transaction(() => this.make(ids, 'all'))
      settled += ids.length
    }
    for (;;) {
      const ids = this.sql
        .exec(`SELECT conversation_id FROM summary_people_dirty ORDER BY conversation_id LIMIT ${BATCH}`)
        .toArray()
        .map((r) => text(r.conversation_id))
      if (ids.length === 0) return settled
      this.ports.transaction(() => this.make(ids, 'people'))
      settled += ids.length
    }
  }

  /**
   * Every conversation's summary, the newest activity first: the order every list reads (`ORDER BY last_activity_at DESC, rowid DESC`). Settle first. The table is read once and sorted here: read by the activity index
   * it would cost a second read of every row (the index entry, then the row).
   */
  everyone(): Kept[] {
    return this.sql
      .exec(`SELECT * FROM conversation_summary`)
      .toArray()
      .map(summaryOf)
      .sort((a, b) =>
        a.lastActivityAt === b.lastActivityAt ? b.seq - a.seq : a.lastActivityAt < b.lastActivityAt ? 1 : -1,
      )
  }

  /** The summaries of these conversations, as they are stored. Settle first: the keeper never answers from a conversation it has been told changed. */
  read(ids: readonly string[]): Kept[] {
    if (ids.length === 0) return []
    return this.sql
      .exec(`SELECT * FROM conversation_summary WHERE conversation_id ${IDS}`, JSON.stringify(ids))
      .toArray()
      .map(summaryOf)
  }

  /** Stage one for these conversations, from their messages. Nothing written. */
  private stageOne(ids: readonly string[]): Map<string, { summary: Summary; parties: Party[]; kind: string | null }> {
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
    const out = new Map<string, { summary: Summary; parties: Party[]; kind: string | null }>()
    for (const [id, conv] of convs) {
      const made = compute(conv, messages.get(id) ?? [])
      out.set(id, { ...made, kind: isMailboxKind(conv.mailboxKind) ? conv.mailboxKind : null })
    }
    return out
  }

  /** What stage two reads of the world for these conversations: the people on them, each identity's contact, and which of the senders are automated. */
  private world(ids: readonly string[], senders: readonly string[], partyIdentities: readonly string[]): World {
    const json = JSON.stringify(ids)
    const rows = this.sql
      .exec(
        `SELECT p.conversation_id AS conversation_id, ct.id AS contact_id, ct.name AS name, ct.client_id AS client_id, i.kind AS kind, i.address AS address
           FROM participant p
           JOIN identity i ON i.id = p.identity_id
           JOIN contact ct ON ct.id = i.contact_id
          WHERE p.conversation_id ${IDS}
          ORDER BY ct.rowid, i.rowid`,
        json,
      )
      .toArray()
    const contacts = [...new Set(rows.map((r) => text(r.contact_id)))]
    const emails = new Map<string, string[]>()
    if (contacts.length > 0)
      // `+kind`: with the plain test the planner walks every email identity of the store by (kind, address) instead of the few contacts asked for.
      for (const r of this.sql
        .exec(
          `SELECT contact_id, address FROM identity WHERE +kind = 'email' AND contact_id IN (SELECT value FROM json_each(?1)) ORDER BY rowid`,
          JSON.stringify(contacts),
        )
        .toArray()) {
        const held = emails.get(text(r.contact_id)) ?? []
        held.push(text(r.address))
        emails.set(text(r.contact_id), held)
      }
    const people = new Map<string, Person[]>()
    const byConversation = new Map<string, Map<string, Person>>()
    for (const r of rows) {
      const conversation = text(r.conversation_id)
      const contact = text(r.contact_id)
      const held = byConversation.get(conversation) ?? new Map<string, Person>()
      const person = held.get(contact) ?? {
        id: contact,
        name: text(r.name),
        clientId: r.client_id === null ? null : Number(r.client_id),
        kind: text(r.kind),
        here: null,
        emails: emails.get(contact) ?? [],
      }
      if (person.here === null && r.kind === 'email') person.here = text(r.address)
      held.set(contact, person)
      byConversation.set(conversation, held)
    }
    for (const [conversation, held] of byConversation) people.set(conversation, [...held.values()])
    const contactOf = new Map<string, string>()
    const named = [...new Set(partyIdentities)]
    if (named.length > 0)
      for (const r of this.sql
        .exec(
          `SELECT id, contact_id FROM identity WHERE id IN (SELECT value FROM json_each(?1))`,
          JSON.stringify(named),
        )
        .toArray())
        contactOf.set(text(r.id), text(r.contact_id))
    return { people, contactOf, judged: this.ports.judge([...new Set(senders)]), inside: this.inside() }
  }

  /** The whole of a summary for these conversations, as it should be: stage one from the messages, then stage two. Nothing written. */
  expected(ids: readonly string[]): Map<string, { summary: Summary; parties: Party[] }> {
    const one = this.stageOne(ids)
    const senders = [...one.values()].flatMap((o) =>
      o.summary.inboundIdentityId === null ? [] : [o.summary.inboundIdentityId],
    )
    const identities = [...one.values()].flatMap((o) => o.parties.map((p) => p.identityId))
    const world = this.world(ids, senders, identities)
    const out = new Map<string, { summary: Summary; parties: Party[] }>()
    for (const [id, o] of one) out.set(id, { summary: finish(o.summary, o.parties, o.kind, world), parties: o.parties })
    return out
  }

  /** Stage two alone, over the stored stage one of these conversations (a change of who is on them reads no message). */
  private expectedPeople(kept: readonly Kept[]): Map<string, { summary: Summary; parties: Party[] }> {
    const ids = kept.map((k) => k.conversationId)
    const parties = this.partiesOf(ids)
    const kinds = new Map(
      this.sql
        .exec(
          `SELECT c.id AS id, mb.kind AS kind FROM conversation c LEFT JOIN mailbox mb ON mb.id = c.mailbox_id WHERE c.id ${IDS}`,
          JSON.stringify(ids),
        )
        .toArray()
        .map((r) => [text(r.id), textOrNull(r.kind)] as const),
    )
    const senders = kept.flatMap((k) => (k.inboundIdentityId === null ? [] : [k.inboundIdentityId]))
    const identities = [...parties.values()].flatMap((l) => l.map((p) => p.identityId))
    const world = this.world(ids, senders, identities)
    const out = new Map<string, { summary: Summary; parties: Party[] }>()
    for (const k of kept) {
      const kind = kinds.get(k.conversationId) ?? null
      out.set(k.conversationId, {
        summary: finish(k, parties.get(k.conversationId) ?? [], isMailboxKind(kind) ? kind : null, world),
        parties: parties.get(k.conversationId) ?? [],
      })
    }
    return out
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

  private partsOfConversations(ids: readonly string[]): Map<string, Part[]> {
    const out = new Map<string, Part[]>()
    for (const r of this.sql
      .exec(
        `SELECT conversation_id, dim, row_key, unread FROM menu_part WHERE conversation_id ${IDS}`,
        JSON.stringify(ids),
      )
      .toArray()) {
      const id = text(r.conversation_id)
      const list = out.get(id) ?? []
      list.push({ dim: text(r.dim), key: text(r.row_key), unread: Number(r.unread) === 1 })
      out.set(id, list)
    }
    return out
  }

  /**
   * Write the parts of these conversations and bring `menu_ref` and `menu_total` to match, from the difference between each conversation's old and new parts. The people whose rows change are looked at before and after
   * (`flagsOf`), and each count moves by what they gained or lost, so no count is recounted. `next` holds the new parts of every conversation named; a conversation gone has none.
   */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass that moves every count by what a part gained or lost; split, the old and new parts would be walked twice
  private applyParts(next: Map<string, Part[]>): void {
    const ids = [...next.keys()]
    const old = this.partsOfConversations(ids)
    const same = (a: Part, b: Part): boolean => a.dim === b.dim && a.key === b.key
    const added: [string, Part][] = []
    const removed: [string, Part][] = []
    const flipped: [string, Part][] = []
    for (const id of ids) {
      const was = old.get(id) ?? []
      const now = next.get(id) ?? []
      for (const p of was) {
        const kept = now.find((q) => same(p, q))
        if (kept === undefined) removed.push([id, p])
        else if (kept.unread !== p.unread) flipped.push([id, kept])
      }
      for (const q of now) if (!was.some((p) => same(p, q))) added.push([id, q])
    }
    if (added.length + removed.length + flipped.length === 0) return
    const keys = [...new Set([...added, ...removed, ...flipped].map(([, p]) => p.key))]
    const before = this.refsOf(keys)
    const delta = new Map<string, { n: number; u: number }>()
    const bump = (p: Part, n: number, u: number): void => {
      const k = `${p.key}\u0000${p.dim}`
      const held = delta.get(k) ?? { n: 0, u: 0 }
      held.n += n
      held.u += u
      delta.set(k, held)
    }
    for (const [id, p] of removed) {
      this.sql.exec(`DELETE FROM menu_part WHERE conversation_id = ?1 AND dim = ?2 AND row_key = ?3`, id, p.dim, p.key)
      bump(p, -1, p.unread ? -1 : 0)
    }
    for (const [id, p] of added) {
      this.sql.exec(
        `INSERT INTO menu_part (conversation_id, dim, row_key, unread) VALUES (?1, ?2, ?3, ?4)`,
        id,
        p.dim,
        p.key,
        flag(p.unread),
      )
      bump(p, 1, p.unread ? 1 : 0)
    }
    for (const [id, p] of flipped) {
      this.sql.exec(
        `UPDATE menu_part SET unread = ?4 WHERE conversation_id = ?1 AND dim = ?2 AND row_key = ?3`,
        id,
        p.dim,
        p.key,
        flag(p.unread),
      )
      bump(p, 0, p.unread ? 1 : -1)
    }
    for (const [k, d] of delta) {
      const [key, dim] = k.split('\u0000') as [string, string]
      const has = before.get(key)?.find((r) => r.dim === dim) ?? { dim, n: 0, u: 0 }
      const n = has.n + d.n
      const u = has.u + d.u
      if (n <= 0) this.sql.exec(`DELETE FROM menu_ref WHERE row_key = ?1 AND dim = ?2`, key, dim)
      else
        this.sql.exec(
          `INSERT INTO menu_ref (row_key, dim, n, u) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (row_key, dim) DO UPDATE SET n = ?3, u = ?4`,
          key,
          dim,
          n,
          u,
        )
    }
    const after = this.refsOf(keys)
    const totals = new Map<string, [number, number]>()
    for (const key of keys) {
      const was = flagsOf(before.get(key) ?? [])
      const now = flagsOf(after.get(key) ?? [])
      for (const dim of new Set([...was.keys(), ...now.keys()])) {
        const a = was.get(dim) ?? [0, 0]
        const b = now.get(dim) ?? [0, 0]
        const held = totals.get(dim) ?? [0, 0]
        held[0] += b[0] - a[0]
        held[1] += b[1] - a[1]
        totals.set(dim, held)
      }
    }
    for (const [dim, [rows, unread]] of totals) {
      if (rows === 0 && unread === 0) continue
      this.sql.exec(
        `INSERT INTO menu_total (dim, rows, unread_rows) VALUES (?1, ?2, ?3) ON CONFLICT (dim) DO UPDATE SET rows = rows + ?2, unread_rows = unread_rows + ?3`,
        dim,
        rows,
        unread,
      )
    }
  }

  /** The `menu_ref` rows of these people. */
  private refsOf(keys: readonly string[]): Map<string, { dim: string; n: number; u: number }[]> {
    const out = new Map<string, { dim: string; n: number; u: number }[]>()
    if (keys.length === 0) return out
    for (const r of this.sql
      .exec(
        `SELECT row_key, dim, n, u FROM menu_ref WHERE row_key IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(keys),
      )
      .toArray()) {
      const key = text(r.row_key)
      const list = out.get(key) ?? []
      list.push({ dim: text(r.dim), n: Number(r.n), u: Number(r.u) })
      out.set(key, list)
    }
    return out
  }

  /** While a build is under way, the conversations among `ids` (`json` is the same as a JSON array) that have no mark in either table; none otherwise (outside a build a missing summary is a drift, a change like any other). */
  private unmarkedWhileBuilding(ids: readonly string[], json: string): Set<string> {
    if (!this.building()) return new Set()
    const marked = new Set(
      this.sql
        .exec(
          `SELECT conversation_id FROM summary_dirty WHERE conversation_id ${IDS}
           UNION SELECT conversation_id FROM summary_people_dirty WHERE conversation_id ${IDS}`,
          json,
        )
        .toArray()
        .map((r) => text(r.conversation_id)),
    )
    return new Set(ids.filter((id) => !marked.has(id)))
  }

  /**
   * Write what is expected of these conversations (those that differ), the parties that differ and the parts, delete what is kept of one that is gone, and remove their marks (of the level asked: `all` settles stage one and
   * two, from the messages; `people` stage two alone, from the kept stage one). The marks go last: a pass cut off before it ends leaves the conversations marked, and the next read settles them again.
   */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass over the conversations that writes what differs, its parties and its parts, and takes a change number only for what a watcher decides from; split, the pass would be walked twice
  private make(ids: readonly string[], level: 'all' | 'people'): void {
    const kept = new Map(this.read(ids).map((s) => [s.conversationId, s] as const))
    if (level === 'people') {
      // A conversation with no summary yet has no stage one to finish: it is made whole.
      const bare = ids.filter((id) => !kept.has(id))
      if (bare.length > 0) {
        this.make(bare, 'all')
        ids = ids.filter((id) => kept.has(id))
        if (ids.length === 0) return
      }
    }
    const json = JSON.stringify(ids)
    let want: Map<string, { summary: Summary; parties: Party[] }>
    if (level === 'all') want = this.expected(ids)
    else want = this.expectedPeople([...kept.values()])
    const keptParties = this.partiesOf(ids)
    const parts = new Map<string, Part[]>()
    const opened = new Map<string, number>()
    const moveOpen = (summary: Summary | undefined, by: 1 | -1): void => {
      if (summary !== undefined) for (const dim of openDims(summary)) opened.set(dim, (opened.get(dim) ?? 0) + by)
    }
    // A summary the BUILD makes for a conversation that has none and no mark (in either mark table) is no change to anyone who watches (`changedSince`, ADR 0001 decision 47): it takes number 0, which no watcher asks after.
    // A marked conversation has been written since the migration, so its first summary is a change like any other. Outside a build a missing summary is a drift that the daily check repairs: the conversation comes back
    // into the lists, and takes a number of its own so that a watcher is told.
    const unwatchable = this.unmarkedWhileBuilding(ids, json)
    let change: number | null = null
    for (const id of ids) {
      const w = want.get(id)
      if (w === undefined) {
        // The conversation is gone (or, at the people level, has no summary yet and is marked for the whole): nothing of a gone one is kept.
        const gone = this.sql.exec(`SELECT 1 FROM conversation WHERE id = ?1`, id).toArray()[0] === undefined
        if (gone) {
          moveOpen(kept.get(id), -1)
          this.sql.exec(`DELETE FROM conversation_summary WHERE conversation_id = ?1`, id)
          this.sql.exec(`DELETE FROM conversation_party WHERE conversation_id = ?1`, id)
          parts.set(id, [])
        }
        continue
      }
      const have = kept.get(id)
      if (have === undefined || !sameSummary(w.summary, have)) {
        moveOpen(have, -1)
        moveOpen(w.summary, 1)
        const unwatched = have === undefined && unwatchable.has(id)
        // Stage two alone (who is on it, whether it is Bulk, where it is placed: a rule that changed, the owner's addresses, a contact's name or Client) changes none of what a watcher decides from (open, unread, drafts,
        // which way the newest message went, who wrote it, the mailbox): the conversation keeps its number, so a rule that remakes a thousand conversations is not a thousand changes told.
        const unchanged = level === 'people' && have !== undefined
        if (!unwatched && !unchanged) change ??= this.nextChange()
        this.sql.exec(
          `INSERT OR REPLACE INTO conversation_summary (${SUMMARY_COLUMNS.join(', ')}, changed_no)
           VALUES (${[...SUMMARY_COLUMNS, 'changed_no'].map((_, n) => `?${n + 1}`).join(', ')})`,
          ...values(w.summary),
          unwatched ? 0 : unchanged ? have.changedNo : change,
        )
      }
      if (level === 'all') this.writeParties(id, w.parties, keptParties.get(id) ?? [])
      parts.set(id, partsOf(w.summary))
    }
    this.applyParts(parts)
    for (const [dim, by] of opened)
      if (by !== 0)
        this.sql.exec(
          `INSERT INTO menu_total (dim, rows, unread_rows) VALUES (?1, ?2, 0) ON CONFLICT (dim) DO UPDATE SET rows = rows + ?2`,
          dim,
          by,
        )
    this.sql.exec(`DELETE FROM summary_dirty WHERE conversation_id ${IDS}`, json)
    this.sql.exec(`DELETE FROM summary_people_dirty WHERE conversation_id ${IDS}`, json)
  }

  /** Write the parties of a conversation that differ from the kept ones, and delete those it no longer has: a new message in a group of many writes the one party it touched. */
  private writeParties(id: string, want: readonly Party[], have: readonly Party[]): void {
    const held = new Map(have.map((p) => [p.identityId, p] as const))
    for (const p of want) {
      const h = held.get(p.identityId)
      held.delete(p.identityId)
      if (h !== undefined && h.wroteAt === p.wroteAt && h.touchedAt === p.touchedAt) continue
      this.sql.exec(
        `INSERT OR REPLACE INTO conversation_party (conversation_id, identity_id, wrote_at, touched_at) VALUES (?1, ?2, ?3, ?4)`,
        id,
        p.identityId,
        p.wroteAt,
        p.touchedAt,
      )
    }
    for (const gone of held.keys())
      this.sql.exec(`DELETE FROM conversation_party WHERE conversation_id = ?1 AND identity_id = ?2`, id, gone)
  }

  /**
   * One window of the daily check: the conversations after `after` (at most `limit`, in id order) that are not marked, recomputed from the messages and the people and compared with the summary, the parties and the parts
   * kept; those that differ are made again when `repair` is set (a marked conversation is allowed to differ: that is what the mark says). Answers the conversations it compared, for the caller to compare with the fold, and the
   * last id it looked at (null when there was nothing after `after`). A window is read and repaired in one turn, so what it compares cannot change under it; nothing is written when it finds nothing.
   */
  checkWindow(
    after: string,
    limit: number,
    repair: boolean,
  ): { last: string | null; ids: string[]; checked: number; missing: number; stale: number } {
    const window = this.sql
      .exec(`SELECT id FROM conversation WHERE id > ?1 ORDER BY id LIMIT ${Math.trunc(limit)}`, after)
      .toArray()
      .map((r) => text(r.id))
    const out = { last: window[window.length - 1] ?? null, ids: [] as string[], checked: 0, missing: 0, stale: 0 }
    if (window.length === 0) return out
    const marked = new Set(
      this.sql
        .exec(
          `SELECT conversation_id FROM summary_dirty WHERE conversation_id ${IDS}
           UNION SELECT conversation_id FROM summary_people_dirty WHERE conversation_id ${IDS}`,
          JSON.stringify(window),
        )
        .toArray()
        .map((r) => text(r.conversation_id)),
    )
    const ids = window.filter((id) => !marked.has(id))
    out.ids = ids
    for (let from = 0; from < ids.length; from += BATCH) {
      const batch = ids.slice(from, from + BATCH)
      const want = this.expected(batch)
      const kept = new Map(this.read(batch).map((s) => [s.conversationId, s] as const))
      const keptParties = this.partiesOf(batch)
      const keptParts = this.partsOfConversations(batch)
      const fix: string[] = []
      for (const id of batch) {
        out.checked += 1
        const w = want.get(id) as { summary: Summary; parties: Party[] }
        const have = kept.get(id)
        if (have === undefined) {
          out.missing += 1
          fix.push(id)
        } else if (
          !sameSummary(w.summary, have) ||
          JSON.stringify(w.parties) !== JSON.stringify(keptParties.get(id) ?? []) ||
          !sameParts(partsOf(w.summary), keptParts.get(id) ?? [])
        ) {
          out.stale += 1
          fix.push(id)
        }
      }
      if (repair && fix.length > 0) this.ports.transaction(() => this.make(fix, 'all'))
    }
    return out
  }

  /**
   * One window of the search for what is kept of a conversation that is gone and was not marked when it went (a marked one is settled by the next read, as any other): the conversations named in `table` after `after` (at
   * most `limit`) that are no longer in `conversation`, made again (that is, deleted) when `repair` is set. Answers the gone ones and the last id it looked at.
   */
  checkGone(
    table: 'conversation_summary' | 'conversation_party' | 'menu_part',
    after: string,
    limit: number,
    repair: boolean,
  ): { last: string | null; gone: string[] } {
    const window = this.sql
      .exec(
        `SELECT DISTINCT conversation_id AS id FROM ${table} WHERE conversation_id > ?1 ORDER BY conversation_id LIMIT ${Math.trunc(limit)}`,
        after,
      )
      .toArray()
      .map((r) => text(r.id))
    if (window.length === 0) return { last: null, gone: [] }
    const gone = this.sql
      .exec(
        `SELECT value AS id FROM json_each(?1)
          WHERE value NOT IN (SELECT id FROM conversation) AND value NOT IN (SELECT conversation_id FROM summary_dirty)`,
        JSON.stringify(window),
      )
      .toArray()
      .map((r) => text(r.id))
    if (repair)
      for (let from = 0; from < gone.length; from += BATCH)
        this.ports.transaction(() => this.make(gone.slice(from, from + BATCH), 'all'))
    return { last: window[window.length - 1] ?? null, gone }
  }

  /** Whether `menu_ref` and `menu_total` are what the parts say; the number of rows that differ, repaired when asked. A conversation still marked is in its parts as it was, which is what the references hold. */
  checkTotals(repair: boolean): number {
    let differ = 0
    const counted = new Map<string, { n: number; u: number }>()
    for (const r of this.sql
      .exec(`SELECT row_key, dim, count(*) AS n, sum(unread) AS u FROM menu_part GROUP BY row_key, dim`)
      .toArray())
      counted.set(`${text(r.row_key)}\u0000${text(r.dim)}`, { n: Number(r.n), u: Number(r.u) })
    const stored = new Map<string, { n: number; u: number }>()
    for (const r of this.sql.exec(`SELECT row_key, dim, n, u FROM menu_ref`).toArray())
      stored.set(`${text(r.row_key)}\u0000${text(r.dim)}`, { n: Number(r.n), u: Number(r.u) })
    for (const k of new Set([...counted.keys(), ...stored.keys()])) {
      const a = counted.get(k)
      const b = stored.get(k)
      if (a !== undefined && b !== undefined && a.n === b.n && a.u === b.u) continue
      differ += 1
    }
    // The counts, from the references: a person is a row of a count when they hold it, unread when it is (a Client's count: when their line is).
    const byKey = new Map<string, { dim: string; n: number; u: number }[]>()
    for (const [k, v] of counted) {
      const [key, dim] = k.split('\u0000') as [string, string]
      const list = byKey.get(key) ?? []
      list.push({ dim, ...v })
      byKey.set(key, list)
    }
    const want = new Map<string, [number, number]>()
    for (const rows of byKey.values())
      for (const [dim, [present, unread]] of flagsOf(rows)) {
        const held = want.get(dim) ?? [0, 0]
        held[0] += present
        held[1] += unread
        want.set(dim, held)
      }
    const have = new Map<string, [number, number]>()
    for (const r of this.sql.exec(`SELECT dim, rows, unread_rows FROM menu_total`).toArray()) {
      const dim = text(r.dim)
      if (dim.startsWith('v:') || dim.startsWith('m:') || dim.startsWith('c:'))
        have.set(dim, [Number(r.rows), Number(r.unread_rows)])
    }
    for (const dim of new Set([...want.keys(), ...have.keys()])) {
      const a = want.get(dim) ?? [0, 0]
      const b = have.get(dim) ?? [0, 0]
      if (a[0] !== b[0] || a[1] !== b[1]) differ += 1
    }
    if (repair && differ > 0)
      this.ports.transaction(() => {
        this.sql.exec(`DELETE FROM menu_ref`)
        for (const [k, v] of counted) {
          const [key, dim] = k.split('\u0000') as [string, string]
          this.sql.exec(`INSERT INTO menu_ref (row_key, dim, n, u) VALUES (?1, ?2, ?3, ?4)`, key, dim, v.n, v.u)
        }
        this.sql.exec(`DELETE FROM menu_total WHERE dim LIKE 'v:%' OR dim LIKE 'm:%' OR dim LIKE 'c:%'`)
        for (const [dim, [rows, unread]] of want)
          this.sql.exec(`INSERT INTO menu_total (dim, rows, unread_rows) VALUES (?1, ?2, ?3)`, dim, rows, unread)
      })
    return differ
  }

  /** The counts the triggers keep, as the tables say them: contacts, and per mailbox the messages, the messages the spam check judged and the conversations. Three reads of the tables, no row written. */
  private tableHolds(): Map<string, number> {
    const want = new Map<string, number>()
    want.set('contacts', Number(this.sql.exec(`SELECT count(*) AS n FROM contact`).one().n))
    for (const r of this.sql
      .exec(
        `SELECT mailbox_id, count(*) AS n, count(clef_junk) AS judged FROM message WHERE mailbox_id IS NOT NULL GROUP BY mailbox_id`,
      )
      .toArray()) {
      want.set(`msgs:${text(r.mailbox_id)}`, Number(r.n))
      if (Number(r.judged) > 0) want.set(`judged:${text(r.mailbox_id)}`, Number(r.judged))
    }
    for (const r of this.sql
      .exec(`SELECT mailbox_id, count(*) AS n FROM conversation WHERE mailbox_id IS NOT NULL GROUP BY mailbox_id`)
      .toArray())
      want.set(`convs:${text(r.mailbox_id)}`, Number(r.n))
    return want
  }

  /** Set the counts the triggers keep to these (the ones `tableHolds` names), in the caller's transaction. */
  private writeHolds(want: ReadonlyMap<string, number>): void {
    this.sql.exec(
      `DELETE FROM menu_total WHERE dim = 'contacts' OR dim LIKE 'msgs:%' OR dim LIKE 'judged:%' OR dim LIKE 'convs:%'`,
    )
    for (const [dim, rows] of want)
      this.sql.exec(`INSERT INTO menu_total (dim, rows, unread_rows) VALUES (?1, ?2, 0)`, dim, rows)
  }

  /** Whether the counts of what each mailbox holds, and of contacts, are the tables'; the number that differ, repaired when asked. */
  checkHolds(repair: boolean): number {
    const want = this.tableHolds()
    // What each mailbox's conversations that are open (and unread, and not Bulk) add up to, from the summaries as they are kept, marked or not: the counts move when a conversation is MADE (`make` takes its kept row's part off and puts the new one on), so a marked conversation is in them as it is kept, and leaving it out here would rewrite the counts without it and have its settle take it off again.
    for (const r of this.sql
      .exec(
        `SELECT s.mailbox_id AS id, count(*) AS co, sum(s.unread) AS cu, sum(1 - s.bulk) AS cn, sum((1 - s.bulk) * s.unread) AS cnu
           FROM conversation_summary s
          WHERE s.open = 1 AND s.mailbox_id IS NOT NULL
          GROUP BY s.mailbox_id`,
      )
      .toArray()) {
      for (const [dim, n] of [
        ['co', r.co],
        ['cu', r.cu],
        ['cn', r.cn],
        ['cnu', r.cnu],
      ] as const)
        if (Number(n) > 0) want.set(`${dim}:${text(r.id)}`, Number(n))
    }
    for (const r of this.sql
      .exec(
        `SELECT j.value AS client, count(*) AS cc, sum(s.open) AS cco
           FROM conversation_summary s, json_each(s.client_ids) j
          GROUP BY j.value`,
      )
      .toArray()) {
      if (Number(r.cc) > 0) want.set(`cc:${Number(r.client)}`, Number(r.cc))
      if (Number(r.cco) > 0) want.set(`cco:${Number(r.client)}`, Number(r.cco))
    }
    const have = new Map<string, number>()
    for (const r of this.sql.exec(`SELECT dim, rows FROM menu_total`).toArray()) {
      const dim = text(r.dim)
      if (dim === 'contacts' || /^(msgs|judged|convs|co|cu|cn|cnu|cc|cco):/.test(dim)) have.set(dim, Number(r.rows))
    }
    let differ = 0
    for (const dim of new Set([...want.keys(), ...have.keys()]))
      if ((want.get(dim) ?? 0) !== (have.get(dim) ?? 0)) differ += 1
    if (repair && differ > 0)
      this.ports.transaction(() => {
        this.sql.exec(
          `DELETE FROM menu_total WHERE dim = 'contacts' OR dim LIKE 'msgs:%' OR dim LIKE 'judged:%' OR dim LIKE 'convs:%' OR dim LIKE 'co:%' OR dim LIKE 'cu:%' OR dim LIKE 'cn:%' OR dim LIKE 'cnu:%' OR dim LIKE 'cc:%' OR dim LIKE 'cco:%'`,
        )
        for (const [dim, rows] of want)
          this.sql.exec(`INSERT INTO menu_total (dim, rows, unread_rows) VALUES (?1, ?2, 0)`, dim, rows)
      })
    return differ
  }

  /** The counts the menu reads, as `rowCounts` says them with no team joined (a person is a contact): for every conversation. */
  totals(): RowCounts {
    const counts = new Map<string, [number, number]>()
    for (const r of this.sql.exec(`SELECT dim, rows, unread_rows FROM menu_total`).toArray())
      counts.set(text(r.dim), [Number(r.rows), Number(r.unread_rows)])
    return shapeTotals(counts, this.mailboxesWithConversations())
  }

  /** The mailboxes that hold a conversation, from the counters. */
  private mailboxesWithConversations(): string[] {
    return this.sql
      .exec(`SELECT dim FROM menu_total WHERE dim LIKE 'convs:%' AND rows > 0`)
      .toArray()
      .map((r) => text(r.dim).slice('convs:'.length))
  }

  /** What a mailbox holds: its messages, its conversations, and the messages the spam check judged. */
  holds(id: string): { messages: number; conversations: number; judged: number } {
    const got = new Map(
      this.sql
        .exec(`SELECT dim, rows FROM menu_total WHERE dim IN (?1, ?2, ?3)`, `msgs:${id}`, `convs:${id}`, `judged:${id}`)
        .toArray()
        .map((r) => [text(r.dim), Number(r.rows)] as const),
    )
    return {
      messages: got.get(`msgs:${id}`) ?? 0,
      conversations: got.get(`convs:${id}`) ?? 0,
      judged: got.get(`judged:${id}`) ?? 0,
    }
  }

  /** The conversations of a mailbox that are open, open and unread, open and not Bulk, and open, not Bulk and unread: what its status says. Four keyed reads. */
  openCounts(id: string): { open: number; unreadOpen: number; inbox: number; unreadInbox: number } {
    const got = new Map(
      this.sql
        .exec(
          `SELECT dim, rows FROM menu_total WHERE dim IN (?1, ?2, ?3, ?4)`,
          `co:${id}`,
          `cu:${id}`,
          `cn:${id}`,
          `cnu:${id}`,
        )
        .toArray()
        .map((r) => [text(r.dim), Number(r.rows)] as const),
    )
    return {
      open: got.get(`co:${id}`) ?? 0,
      unreadOpen: got.get(`cu:${id}`) ?? 0,
      inbox: got.get(`cn:${id}`) ?? 0,
      unreadInbox: got.get(`cnu:${id}`) ?? 0,
    }
  }

  /** For each Client: how many conversations its people are on and how many of those are open. A Client with none is absent. */
  clientCounts(): Map<number, { conversations: number; open: number }> {
    const out = new Map<number, { conversations: number; open: number }>()
    for (const r of this.sql
      .exec(`SELECT dim, rows FROM menu_total WHERE dim LIKE 'cc:%' OR dim LIKE 'cco:%'`)
      .toArray()) {
      const dim = text(r.dim)
      const open = dim.startsWith('cco:')
      const id = Number(dim.slice(open ? 4 : 3))
      const held = out.get(id) ?? { conversations: 0, open: 0 }
      if (open) held.open = Number(r.rows)
      else held.conversations = Number(r.rows)
      out.set(id, held)
    }
    return out
  }

  /** How many contacts there are. */
  contacts(): number {
    const r = this.sql.exec(`SELECT rows FROM menu_total WHERE dim = 'contacts'`).toArray()[0]
    return r === undefined ? 0 : Number(r.rows)
  }

  /**
   * The totals with the team joined: the space puts a teammate known by two contacts in one row, so a count in which two of a teammate's contacts hold a row holds one. Read from the references of the few contacts that
   * have an address of a team (`team`: each teammate's addresses, lower case), and applied to the totals; everyone else's rows are as kept.
   */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass over the references that changes a count by what a joined row gained or lost; split, the counts would be walked twice
  totalsWithTeam(team: readonly (readonly string[])[]): RowCounts {
    const counts = new Map<string, [number, number]>()
    for (const r of this.sql.exec(`SELECT dim, rows, unread_rows FROM menu_total`).toArray())
      counts.set(text(r.dim), [Number(r.rows), Number(r.unread_rows)])
    const teamOf = new Map<string, number>()
    team.forEach((set, n) => {
      for (const a of set) if (!teamOf.has(a)) teamOf.set(a, n)
    })
    if (teamOf.size > 0) {
      // The contacts with an address of a team, and the team each belongs to (the first of their sorted addresses that is a team's, as `rowCounts` decides). An email address is stored in its one spelling
      // (src/store/address.ts), so the (kind, address) index finds these and the identities are not read to look: a read of every identity on each call is what the first version of this did.
      const found = new Map<string, string[]>()
      for (const r of this.sql
        .exec(
          `SELECT contact_id, address FROM identity WHERE kind = 'email' AND address IN (SELECT value FROM json_each(?1))`,
          JSON.stringify([...teamOf.keys()]),
        )
        .toArray()) {
        const held = found.get(text(r.contact_id)) ?? []
        held.push(text(r.address))
        found.set(text(r.contact_id), held)
      }
      // A contact's other addresses can name another team first: read them all.
      const all = new Map<string, string[]>()
      if (found.size > 0)
        for (const r of this.sql
          .exec(
            `SELECT contact_id, address FROM identity WHERE +kind = 'email' AND contact_id IN (SELECT value FROM json_each(?1))`,
            JSON.stringify([...found.keys()]),
          )
          .toArray()) {
          const held = all.get(text(r.contact_id)) ?? []
          held.push(text(r.address))
          all.set(text(r.contact_id), held)
        }
      const groups = new Map<number, string[]>()
      for (const [contact, addresses] of all) {
        for (const a of [...addresses].sort()) {
          const n = teamOf.get(a)
          if (n === undefined) continue
          groups.set(n, [...(groups.get(n) ?? []), contact])
          break
        }
      }
      for (const members of groups.values()) {
        if (members.length < 2) continue
        const refs = this.refsOf(members)
        const flags = members.map((m) => flagsOf(refs.get(m) ?? []))
        const anyLine = members.some((m) => (refs.get(m) ?? []).some((r) => r.dim === 'line' && r.u > 0))
        const dims = new Set(flags.flatMap((f) => [...f.keys()]))
        for (const dim of dims) {
          const held = flags.filter((f) => f.has(dim))
          const mine = counts.get(dim) ?? [0, 0]
          if (dim.startsWith('c:')) {
            // One row for the whole teammate, unread when any of their lines is.
            const was = held.reduce((n, f) => n + (f.get(dim) as [number, number])[1], 0)
            counts.set(dim, [mine[0] - (held.length - 1), mine[1] - was + Number(anyLine)])
          } else {
            const unread = held.filter((f) => (f.get(dim) as [number, number])[1] > 0).length
            counts.set(dim, [mine[0] - (held.length - 1), mine[1] - (unread - Number(unread > 0))])
          }
        }
      }
    }
    return shapeTotals(counts, this.mailboxesWithConversations())
  }

  /**
   * The counts of the conversations of a scope only, from their parts: a person who may not see every mailbox sees rows of those conversations, so no total kept for all of them can say it. Reads the parts of the
   * conversations the scope may see (`scopeWhere`) and the addresses of the people on them for the team's join, so what it costs is those conversations.
   */
  totalsOf(scope: MailScope, team: readonly (readonly string[])[]): RowCounts {
    const where = scopeWhere(scope, 's.mailbox_id', 1)
    // The mailboxes the scope may see that hold a conversation come from the kept counts of what each holds, and are not found by reading the scope's conversations for them.
    const boxes = this.mailboxesWithConversations().filter(
      (id) => scope.mailboxIds === null || scope.mailboxIds.includes(id),
    )
    return this.countOf(
      `SELECT mp.dim AS dim, mp.row_key AS row_key, mp.unread AS unread
         FROM conversation_summary s JOIN menu_part mp ON mp.conversation_id = s.conversation_id
        WHERE ${where.sql}`,
      where.bindings,
      team,
      boxes,
    )
  }

  /** The counts of just these conversations, as `totalsOf` counts a scope's (the daily check holds them to the old way's, window by window). */
  totalsOfIds(ids: readonly string[], team: readonly (readonly string[])[]): RowCounts {
    const boxes = this.sql
      .exec(
        `SELECT DISTINCT s.mailbox_id AS id FROM conversation_summary s WHERE s.mailbox_id IS NOT NULL AND s.conversation_id ${IDS}`,
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => text(r.id))
    return this.countOf(
      `SELECT mp.dim AS dim, mp.row_key AS row_key, mp.unread AS unread
         FROM menu_part mp WHERE mp.conversation_id ${IDS}`,
      [JSON.stringify(ids)],
      team,
      boxes,
    )
  }

  private countOf(
    partsSql: string,
    bindings: unknown[],
    team: readonly (readonly string[])[],
    boxes: readonly string[],
  ): RowCounts {
    const parts: Part[] = []
    for (const r of this.sql.exec(partsSql, ...bindings).toArray())
      parts.push({ dim: text(r.dim), key: text(r.row_key), unread: Number(r.unread) === 1 })
    const emails = this.teamAddressesOf([...new Set(parts.map((p) => p.key))], team)
    return countParts(parts, team, (c) => emails.get(c) ?? [], boxes)
  }

  /**
   * For the contacts among these that have an address of a team, ALL their addresses (lower case): the team's join reads no other. Found by the (kind, address) index from the team's addresses, a few rows, and not by reading the
   * addresses of every contact in the count (the scope's people, which grows with the scope's conversations).
   */
  private teamAddressesOf(contacts: readonly string[], team: readonly (readonly string[])[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    const addresses = [...new Set(team.flat())]
    if (contacts.length === 0 || addresses.length === 0) return out
    const wanted = new Set(contacts)
    const holders = new Set<string>()
    for (const r of this.sql
      .exec(
        `SELECT contact_id FROM identity WHERE kind = 'email' AND address IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(addresses),
      )
      .toArray()) {
      if (wanted.has(text(r.contact_id))) holders.add(text(r.contact_id))
    }
    if (holders.size === 0) return out
    for (const r of this.sql
      .exec(
        `SELECT contact_id, address FROM identity WHERE +kind = 'email' AND contact_id IN (SELECT value FROM json_each(?1))`,
        JSON.stringify([...holders]),
      )
      .toArray()) {
      const held = out.get(text(r.contact_id)) ?? []
      held.push(text(r.address).trim().toLowerCase())
      out.set(text(r.contact_id), held)
    }
    return out
  }
}

/** The menu's counts from the totals table's rows. */
function shapeTotals(counts: ReadonlyMap<string, readonly [number, number]>, mailboxIds: Iterable<string>): RowCounts {
  const at = (dim: string): { count: number; unread: number } => {
    const c = counts.get(dim) ?? [0, 0]
    return { count: c[0], unread: c[1] }
  }
  const inbox = at('v:inbox')
  const mailboxes: Record<string, { count: number; unread: number }> = {}
  const clients: Record<number, { count: number; unread: number }> = {}
  // A mailbox with a conversation has a line, with 0 when none is in its Inbox.
  for (const id of mailboxIds) mailboxes[id] = { count: 0, unread: 0 }
  for (const dim of counts.keys()) {
    if (dim.startsWith('m:')) mailboxes[dim.slice(2)] = at(dim)
    else if (dim.startsWith('c:')) {
      const c = at(dim)
      if (c.count > 0) clients[Number(dim.slice(2))] = c
    }
  }
  return {
    views: {
      inbox,
      unread: { count: inbox.unread, unread: inbox.unread },
      drafts: at('v:drafts'),
      bulk: at('v:bulk'),
      closed: at('v:closed'),
    },
    mailboxes,
    clients,
  }
}

/** The counts from parts directly: the unkept path (a person with a scope, and the tests that hold the kept totals to it). A person is a contact, or the teammate whose address any of theirs is. */
export function countParts(
  parts: readonly Part[],
  team: readonly (readonly string[])[],
  addressesOf: (contact: string) => readonly string[],
  mailboxIds: Iterable<string> = [],
): RowCounts {
  const teamOf = new Map<string, number>()
  team.forEach((set, n) => {
    for (const a of set) if (!teamOf.has(a)) teamOf.set(a, n)
  })
  const keyOf = (contact: string): string => {
    for (const a of [...addressesOf(contact)].sort()) {
      const n = teamOf.get(a)
      if (n !== undefined) return `team:${n}`
    }
    return `contact:${contact}`
  }
  const rows = new Map<string, Map<string, boolean>>()
  const lineUnread = new Map<string, boolean>()
  for (const p of parts) {
    const key = keyOf(p.key)
    if (p.dim === 'line') {
      lineUnread.set(key, (lineUnread.get(key) ?? false) || p.unread)
      continue
    }
    const dim = rows.get(p.dim) ?? new Map<string, boolean>()
    dim.set(key, (dim.get(key) ?? false) || p.unread)
    rows.set(p.dim, dim)
  }
  const counts = new Map<string, [number, number]>()
  for (const [dim, members] of rows) {
    let unread = 0
    for (const [key, u] of members) unread += dim.startsWith('c:') ? Number(lineUnread.get(key) ?? false) : Number(u)
    counts.set(dim, [members.size, unread])
  }
  return shapeTotals(counts, mailboxIds)
}

const sameParts = (a: readonly Part[], b: readonly Part[]): boolean => {
  const k = (p: Part): string => `${p.dim}\u0000${p.key}\u0000${Number(p.unread)}`
  return JSON.stringify(a.map(k).sort()) === JSON.stringify(b.map(k).sort())
}

export type { QueueFact }
