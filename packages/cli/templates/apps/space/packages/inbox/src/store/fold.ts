/**
 * THE RULES that say whether a conversation is read and open, and which message its Bulk is judged from, in one place: every caller (one conversation's read, the kept summary of every conversation, and the old fold
 * of the whole store that stays as the oracle) goes through `foldConversation`. Pure over the message rows it is given, so they cannot disagree.
 */

import { inPlay, LABEL } from '../gmail/types'
import type { ConversationState, Envelope, MessageStatus, SenderJudgment, SpamCall } from '../types'
import { ASSISTANT_ACTOR, isAgent, isPending } from '../types'
import { labelsAreTruth, type MailboxKind, ownsItsStamps } from './kinds'
import { jsonArray, type Row, text, textOrNull } from './rows'

/** The columns the read and open rules need of a message, as `FOLD_SELECT` reads them. */
export const FOLD_SELECT = `
  SELECT m.id, m.conversation_id, m.identity_id, m.gmail_id, m.jmap_id, m.status, m.direction, m.labels, m.list_unsubscribe, m.clef_junk,
         m.read_at, m.read_by, m.closed_at, m.closed_by, coalesce(m.sent_at, m.created_at) AS at
    FROM message m`

export interface FoldRow {
  id: string
  identityId: string | null
  clefJunk: number | null
  /** The server holds it (it has a Gmail or a JMAP id): a message marked sent by hand, or a draft, has neither and takes no part in a labelled conversation. */
  server: boolean
  draft: boolean
  inbound: boolean
  labels: string[]
  listUnsubscribe: boolean
  readAt: string | null
  readBy: string | null
  closedAt: string | null
  closedBy: string | null
  at: string
}

export const foldRow = (r: Row): FoldRow => ({
  id: text(r.id),
  identityId: textOrNull(r.identity_id),
  clefJunk: typeof r.clef_junk === 'number' ? r.clef_junk : null,
  server: r.gmail_id !== null || r.jmap_id !== null,
  draft: isPending(text(r.status) as MessageStatus),
  inbound: text(r.direction) === 'in',
  labels: jsonArray<string>(r.labels),
  listUnsubscribe: Number(r.list_unsubscribe) === 1,
  readAt: textOrNull(r.read_at),
  readBy: textOrNull(r.read_by),
  closedAt: textOrNull(r.closed_at),
  closedBy: textOrNull(r.closed_by),
  at: text(r.at),
})

/**
 * THE RULES for whether a conversation is read and open, in one place (every
 * caller, one conversation or the whole queue, goes through here).
 *
 * An email conversation (`viaGmail`: it has a mailbox) counts only the messages
 * that came from Gmail, and reads Gmail's labels: unread while any carries UNREAD,
 * open while any carries INBOX. A message in the trash or spam, or a draft, is
 * NOT COUNTED: Gmail keeps it out of the Inbox and out of the unread count, and
 * one thread deleted in Gmail would otherwise stay open here for ever. A message
 * marked sent by hand on an email thread has no Gmail id and takes no part. A
 * manual conversation reads the stamps: unread while a message that is not a draft
 * has no read stamp, open while one has no closed stamp.
 *
 * `readBy` and `closedBy` come from the newest stamp, and only while the state
 * they describe is true of the whole conversation (read, closed), so an unread or
 * open conversation shows nobody. The envelope is the newest message that came IN
 * from Gmail and is counted.
 */
export function foldConversation(
  kind: MailboxKind | null,
  all: FoldRow[],
  automated: ReadonlyMap<string, SenderJudgment> = new Map(),
): { state: ConversationState; newestInbound: Envelope | null; newestInboundRow: FoldRow | null } {
  // The labels are the truth for Gmail and for JMAP (the server's, mirrored); a Cloudflare, Telegram or manual conversation reads the stamps.
  const viaGmail = labelsAreTruth(kind)
  const counted = all.filter((r) => (viaGmail ? r.server && inPlay(r.labels) : !r.draft))
  const unread = counted.some((r) => (viaGmail ? r.labels.includes(LABEL.unread) : r.readAt === null))
  const open = counted.some((r) => (viaGmail ? r.labels.includes(LABEL.inbox) : r.closedAt === null))

  const newest = (pick: (r: FoldRow) => { at: string | null; by: string | null }) => {
    let found: { at: string | null; by: string | null } = { at: null, by: null }
    for (const r of counted) {
      const stamp = pick(r)
      if (stamp.at !== null && (found.at === null || stamp.at >= found.at)) found = stamp
    }
    return found
  }
  const read = unread ? { at: null, by: null } : newest((r) => ({ at: r.readAt, by: r.readBy }))
  const closed = open ? { at: null, by: null } : newest((r) => ({ at: r.closedAt, by: r.closedBy }))

  // The newest message that came in: from Gmail for a Gmail conversation, and any inbound one for a Cloudflare conversation (which
  // has no Gmail id). Its envelope is what Bulk is judged from; a Cloudflare one adds its sender's judgment and the spam classifier's score.
  let inbound: FoldRow | null = null
  for (const r of counted) {
    const comes = viaGmail ? r.server && r.inbound : ownsItsStamps(kind) && r.inbound
    if (comes && (inbound === null || r.at >= inbound.at)) inbound = r
  }
  // Every kind carries the sender's judgment; only a Cloudflare message has a score, and only a Gmail one has labels (a Telegram message has neither: a bot is Bulk by the sender's judgment alone).
  const envelope = (r: FoldRow): Envelope => {
    const automatedSender = r.identityId !== null && automated.has(r.identityId)
    return kind === 'cloudflare'
      ? { labels: [], listUnsubscribe: r.listUnsubscribe, automated: automatedSender, clefJunk: r.clefJunk }
      : { labels: r.labels, listUnsubscribe: r.listUnsubscribe, automated: automatedSender }
  }

  return {
    state: { unread, open, readBy: read.by, readAt: read.at, closedBy: closed.by, closedAt: closed.at },
    newestInbound: inbound ? envelope(inbound) : null,
    // The message the envelope is read from, for the kept summary (src/store/summary.ts), which stores who wrote it and judges the sender when it is read.
    newestInboundRow: inbound,
  }
}

/**
 * A person's call on spam, from the two columns migration 11 explains: `sort_by` is whoever set it, and a row the old assistant
 * wrote (its actor, or none) is no call at all. A call is Bulk when `sort` holds one of the words that meant Bulk.
 */
export function spamCallOf(sort: string | null, sortBy: string | null): SpamCall | undefined {
  if (sortBy === null || sortBy === ASSISTANT_ACTOR) return undefined
  return {
    spam: sort === 'spam' || sort === 'promotional' || sort === 'newsletter',
    by: isAgent(sortBy) ? 'claude' : 'owner',
  }
}
