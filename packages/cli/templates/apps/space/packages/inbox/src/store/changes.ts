/**
 * WHAT CHANGED SINCE A NUMBER (ADR 0001 decision 47): the read a watcher of Claude's asks on a frame, and what a flag for a reply that came in is made on.
 *
 * ── WHY IT IS CHEAP ──────────────────────────────────────────────────────
 * Every conversation's kept summary (src/store/summary.ts) carries the number of the change that last altered it, and every mailbox that can lapse its state's (migration 25). One clock numbers both (`summary_clock`), and
 * both are indexed by that number, so "since N" is a search of an index from N: what it costs is the rows that changed and not the conversations the store holds. A read that finds nothing changed reads the clock and the
 * empty ends of two indexes (and the mark table `settle` looks at first).
 *
 * ── WHAT THE ANSWER HOLDS, AND WHAT IT NEVER HOLDS ───────────────────────
 * The facts of a conversation's summary, its subject, its mailbox and the address of the newest message that came in (`ChangedConversation`): never a message's words. A watcher prints a line for each and decides from it
 * whether to read the conversation, which is the call that shows the words and is Claude's own.
 *
 * ── HOW A PAGE IS CUT ────────────────────────────────────────────────────
 * Oldest change first, at most `CHANGES_PAGE` conversations; a change number is shared by every conversation one settling pass altered, so the cut is made after the last conversation of the number it falls in
 * (a page may hold a pass's few hundred), and the answer's `number` is that one. Asking again from `number` then reads the rest and loses none. A page that is not cut answers where the clock stands.
 * Rows the owner may not read are left out AFTER the cut, so a hidden mailbox's change moves the number on and tells nothing of itself.
 *
 * Pure over the SQL it is given and the scope it is handed, so it runs under plain `bun` against the real migrations.
 */

import { canSee, type MailScope } from '../queue'
import {
  AGENT_PREFIX,
  CHANGES_PAGE,
  type ChangedConversation,
  type ChangedMailbox,
  type Changes,
  type MailboxStateWord,
} from '../types'
import { isMailboxKind } from './kinds'
import { type Row, text, textOrNull } from './rows'
import type { InboxSql } from './schema'

const stateWord = (raw: unknown): MailboxStateWord => (raw === 'lapsed' || raw === 'disconnected' ? raw : 'connected')

/** The conversations that changed after `since` and up to `through`, from the index of change numbers, each with its mailbox, the message it shows and who wrote the newest message that came in: one read of each by its key. */
const CONVERSATIONS = `
  SELECT s.conversation_id, s.changed_no, s.mailbox_id, s.open, s.unread, s.drafts, s.last_activity_at, s.latest_direction, s.inbound_at,
         mb.display_name AS mailbox_name, mb.address AS mailbox_address, mb.kind AS mailbox_kind,
         p.subject AS subject,
         (p.status = 'sent' AND p.direction = 'out' AND p.sent_by LIKE '${AGENT_PREFIX}%' AND p.instruction_text IS NOT NULL) AS from_claude,
         i.address AS from_address
    FROM conversation_summary s
    LEFT JOIN mailbox mb ON mb.id = s.mailbox_id
    LEFT JOIN message p ON p.id = s.newest_id
    LEFT JOIN identity i ON i.id = s.inbound_identity_id`

function changedConversation(r: Row): ChangedConversation {
  const address = text(r.mailbox_address)
  return {
    id: text(r.conversation_id),
    changedNo: Number(r.changed_no),
    mailbox: isMailboxKind(r.mailbox_kind)
      ? { id: text(r.mailbox_id), name: text(r.mailbox_name) || address, address }
      : null,
    open: Number(r.open) === 1,
    unread: Number(r.unread) === 1,
    drafts: Number(r.drafts),
    lastActivityAt: text(r.last_activity_at),
    newestDirection: r.latest_direction === 'in' || r.latest_direction === 'out' ? r.latest_direction : null,
    newestFromClaude: Number(r.from_claude) === 1,
    inbound: typeof r.inbound_at === 'string' ? { from: text(r.from_address), at: r.inbound_at } : null,
    subject: text(r.subject),
  }
}

/**
 * What changed after `since` (null: a watcher's first ask, which lists nothing and answers where the clock stands). `settle` brings the summary up to date first, as every read of it does; `scope` is whose eyes the answer
 * is cut to. The caller has settled nothing, and this reads nothing it has not settled.
 */
export function readChanges(sql: InboxSql, settle: () => void, since: number | null, scope: MailScope): Changes {
  settle()
  const now = Number(sql.exec(`SELECT n FROM summary_clock WHERE id = 'n'`).one().n)
  if (since === null) return { since, number: now, more: false, reset: false, conversations: [], mailboxes: [] }
  // A number beyond the clock cannot be ours: the store was restored to an earlier point since the watcher read it. It is told so, and starts again from where the store stands.
  if (since > now) return { since, number: now, more: false, reset: true, conversations: [], mailboxes: [] }
  if (since === now) return { since, number: now, more: false, reset: false, conversations: [], mailboxes: [] }

  let rows = sql
    .exec(`${CONVERSATIONS} WHERE s.changed_no > ?1 ORDER BY s.changed_no, s.seq LIMIT ${CHANGES_PAGE + 1}`, since)
    .toArray()
  let through = now
  let more = false
  if (rows.length > CHANGES_PAGE) {
    more = true
    through = Number((rows[CHANGES_PAGE - 1] as Row).changed_no)
    // A number is shared by every conversation one pass altered: a page never ends inside one, or the rest of it would be skipped by asking from `through`.
    if (Number((rows[CHANGES_PAGE] as Row).changed_no) === through)
      rows = sql
        .exec(
          `${CONVERSATIONS} WHERE s.changed_no > ?1 AND s.changed_no <= ?2 ORDER BY s.changed_no, s.seq`,
          since,
          through,
        )
        .toArray()
    else rows = rows.slice(0, CHANGES_PAGE)
  }
  const mailboxes = sql
    .exec(
      `SELECT ms.mailbox_id, ms.state, ms.changed_no, mb.kind, mb.display_name, mb.address
         FROM mailbox_state ms JOIN mailbox mb ON mb.id = ms.mailbox_id
        WHERE ms.changed_no > ?1 AND ms.changed_no <= ?2 ORDER BY ms.changed_no, ms.mailbox_id`,
      since,
      through,
    )
    .toArray()
  return {
    since,
    number: through,
    more,
    reset: false,
    conversations: rows.filter((r) => canSee(scope, textOrNull(r.mailbox_id))).map(changedConversation),
    mailboxes: mailboxes
      .filter((r) => canSee(scope, text(r.mailbox_id)))
      .map(
        (r): ChangedMailbox => ({
          id: text(r.mailbox_id),
          kind: r.kind === 'jmap' ? 'jmap' : 'gmail',
          name: text(r.display_name) || text(r.address),
          address: text(r.address),
          state: stateWord(r.state),
          changedNo: Number(r.changed_no),
        }),
      ),
  }
}
