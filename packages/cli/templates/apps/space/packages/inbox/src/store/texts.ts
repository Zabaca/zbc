/**
 * The store's texts half: a mailbox fed by the texts bridge (a separate process paired with the owner's phone, as Messages for web is), and turning what it pushes into rows. Synchronous SQL over the same ports as the rest
 * of the store, so every rule here runs under plain `bun` against a real SQLite; the bridge's door (src/texts/app.ts) calls these in short transactions.
 *
 * ── A SUBCLASS ONLY TO SHARE HELPERS ─────────────────────────────────────
 * `Inbox` → `ArrivalStore` → `TelegramStore` → `TextsStore` → `MailStore`: like telegram.ts, this class sits between so it can use the base's `audit`, `identityFor` and `touchConversation` without making them
 * public, and so mail.ts is not made longer by a fifth kind of mailbox. It is shaped like Telegram's half and shares nothing with it but those helpers: each kind's columns, keys and words are its own.
 *
 * ── THERE IS NO POSITION; THE NEWEST HELD PER CHAT IS THE CATCH-UP'S START ─────────────────────
 * A phone has no account-wide cursor as Telegram has. On every reconnect the bridge asks `work` for `newest` (the newest message held, by time, for every chat), lists the phone's conversations by last activity, and reads each one
 * that is newer back to it. A message is found by (mailbox, arrival key), which is `<chat id>:<the phone's message id>`: a push repeated after a timeout, or a read-back that overlaps what is held, stores one message.
 *
 * ── THE PERSON IS THE TEXT IDENTITY; A BUSINESS SENDER IS NOBODY'S ─────────────────────────────
 * A one-to-one chat's other side is the existing `sms` identity of its number (E.164): the contact that holds the number is that person, else a contact is made, named as the phone names them. Never a join by name. A business
 * sender (a short code, a sender with a name instead of a number, a business chat) is an AUTOMATED sender with an identity of its own (`src/texts/sender.ts`), never joined to a number, and its chat is Bulk by the one rule for
 * automated senders (src/automated.ts), so it is never in the Inbox, Unread or Today's Needs reply and is read in Bulk. Nothing is kept out for being a business sender or looking like a sign-in code (the owner's choice).
 *
 * ── THE LEFT-OUT LIST ──────────────────────────────────────────────
 * The chats the owner left out are one `setting` row each (`texts-left-out:<chat id>`, no table). Leaving a chat out deletes its conversation and its messages from the store (audited); a push of a left-out chat stores nothing
 * and says so; Bring back removes the row and owes the bridge a read of the chat's last 30 days (`texts-fill:<chat id>`), settled by the bridge's outcome. The owner may do both; Claude's script may leave a chat out and never bring one back.
 *
 * ── READ AND CLOSED ARE THE INBOX'S OWN STAMPS, AND NOTHING RINGS ─────────────────────────────────
 * As for Telegram: a message from the other side arrives with neither stamp (unread, open), so a new text reopens a closed conversation; the owner's own is filed read and closed. In a `mirror` (history only: the first fill and a Bring back; a catch-up of a gap is pushed as live) a message is filed with the phone's read state and does not reopen a conversation the owner closed. The phone's own read marks come as events and stamp the messages read, and never owe anything back (a mark that came from the phone is not sent to it again). The one thing the space writes to the phone is
 * the read mark the OWNER's opening of a conversation owes (decision 40, `textsReadToOwe`, below). No text owes a notification: the owner's phone already rings for it, and it is the same phone.
 */

import { SNIPPET_CHARS } from '../cloudflare/parse'
import { textsLoginEnded } from '../owner-words'
import { ALL_MAIL, type MailScope } from '../queue'
import { attachmentOf, MEDIA_OWED_FOR_MS, mediaKey, planTextsFile } from '../telegram/media'
import { TELEGRAM_PICTURE_TYPES } from '../telegram/wire'
import { textGroupAddress, textSenderAddress } from '../texts/sender'
import type {
  EventsResult,
  OutcomesResult,
  PushResult,
  TextsChat,
  TextsCopiedKind,
  TextsEvents,
  TextsFile,
  TextsMediaRefusal,
  TextsMessage,
  TextsOutcome,
  TextsOutcomes,
  TextsOwed,
  TextsPictureQuery,
  TextsPush,
  TextsRead,
  TextsState,
  TextsStatusReport,
  TextsWork,
  TextsWorkRequest,
} from '../texts/wire'
import {
  E164,
  LIMITS,
  TEXTS_COPIED_KINDS,
  TEXTS_FILL_DAYS,
  TEXTS_PICTURE_IN_FLIGHT_MS,
  TEXTS_READ_OFFER_MS,
  TEXTS_SEND_IN_FLIGHT_MS,
  TEXTS_SEND_NOT_OFFERED_MS,
  TEXTS_SENDS_PER_WORK,
} from '../texts/wire'
import {
  type AttachmentInfo,
  type MessageRow,
  TEXTS_ACTOR,
  type TelegramFile,
  type TextsLeftOut,
  type TextsMailboxStatus,
} from '../types'
import { prefixRange } from './prefix-range'
import { jsonArray, text, textOrNull } from './rows'
import { probeSettings, type SettingLook, type SettingProbe } from './setting-probe'
import { fail, ok, PENDING, type Result } from './store'
import {
  BRIDGE_FILES_LOOKED_AT_MS,
  CHECK_IN_EVERY_MS,
  NOT_CHECKED_IN_AFTER_MS,
  type PictureFacts,
  SEND_CLOCK_SKEW_MS,
  SEND_FAILED_PREFIX,
  TelegramStore,
} from './telegram'

/** The names of the looks a texts work request takes at the settings in one statement (`probeSettings`); the Telegram side's are the base class's (`unofferedSendLooks`). */
const TEXTS_SENDS = 'texts-sends'
const TEXTS_FILES = 'texts-files'
const TEXTS_READS = 'texts-reads'
const TEXTS_FILLS = 'texts-fills'
const TEXTS_LEFT_OUT = 'texts-left-out'

/** The texts mailbox's pill. */
export const TEXTS_MAILBOX_NAME = 'Texts'

/** `texts-left-out:<chat id>`: a chat the owner left out; the value is a `LeftOutRow`. No table and no column. */
export const LEFT_OUT_PREFIX = 'texts-left-out:'
/** `texts-fill:<chat id>`: the owner brought a chat back and the bridge is owed a read of its last 30 days; the value is the time it was asked. Deleted by the bridge's outcome. */
export const FILL_PREFIX = 'texts-fill:'
/** The `setting` row that says since when the phone has not been answering, while it is the bridge's reported state. */
export const PHONE_SINCE_KEY = 'texts-phone-since'

/**
 * The `setting` rows that say the bridge is owed a SEND: `texts-send:<message id>`, the value a small JSON object (`OwedTextSend`): the repeat key made once with the claim, where it goes (a chat, or a number), who pressed Send,
 * when it was claimed and when the bridge was offered it. No table and no column. A send is offered ONCE (`textsSendsToOffer`) and never again: whether Google stores a repeat once is not proven. An outcome, or the owner's own
 * answer about a send that stayed unknown, deletes the row. Why a refused send went back to being a draft is kept in the same `setting` row Telegram uses for it (`telegram-send-failed:<message id>`: one row per draft, whichever bridge).
 */
export const TEXTS_SEND_OWED_PREFIX = 'texts-send:'

/**
 * The `setting` rows that say the bridge is owed the bytes of a text's file: `texts-media-owed:<message id>`, the value a small JSON object (the chat, the phone's message id and the kind of file). One row per message, deleted when the
 * file is kept, refused, or its message gone. No table and no column, so no migration.
 */
export const TEXTS_MEDIA_OWED_PREFIX = 'texts-media-owed:'

/**
 * The `setting` rows that say a chat's last 30 days were read again for their FILES (`TextsPush.mediaRead`): `texts-media-read:<chat id>`. Decisions 36 to 38 stored a text with only a bracketed label for its file, so every message stored
 * before decision 39 says nothing of its file; this is how they are given it, once per chat. No table and no column.
 */
export const TEXTS_MEDIA_READ_PREFIX = 'texts-media-read:'

/**
 * The `setting` rows that say the phone is owed a READ MARK: `texts-read-owed:<chat id>`, the value a small JSON object (`OwedTextsRead`): the phone's id of the newest incoming message the owner's opening of the chat stamped read, when
 * it was sent, and when the mark was owed. One row per chat, and a later mark replaces it. Written ONLY by the owner's own read through the space (`applyConversationChange`), never by a push, an event, a mirror, a catch-up or Claude.
 * Deleted by the bridge's outcome, or after `TEXTS_READ_OFFER_MS` whether or not a bridge asked. No table and no column, so no migration.
 */
export const TEXTS_READ_OWED_PREFIX = 'texts-read-owed:'

interface OwedTextsRead {
  /** The phone's own message id, as the wire spells it: what the bridge marks the chat read up to. */
  upTo: string
  /** When that message was sent (ISO): a later mark only replaces an earlier one. */
  sentAt: string
  /** When the owner's reading owed the mark (ISO): the mark is dropped `TEXTS_READ_OFFER_MS` after it. */
  at: string
}

const parseOwedTextsRead = (value: unknown): OwedTextsRead | null => {
  try {
    const v = JSON.parse(text(value)) as Record<string, unknown>
    return typeof v.upTo === 'string' && typeof v.sentAt === 'string' && typeof v.at === 'string'
      ? { upTo: v.upTo, sentAt: v.sentAt, at: v.at }
      : null
  } catch {
    return null
  }
}

/** The words of a message that is only a picture the owner sent, as the phone's own copy of one reads. */
const PICTURE_ALONE = '[Photo]'

/** What the card says of a send the bridge was never offered in five minutes (it was not running, or cannot send): plain, and nothing to check. */
export const TEXTS_SEND_NOT_OFFERED_NOTE =
  'Not sent: the texts bridge was not running, or does not send yet. Press Send again.'

/**
 * The phone's short answers to a send, in words for the person. Anything not listed is said as the code, which is all the bridge gave: never a message's text. A code is reported only where nothing was sent.
 */
const TEXT_SEND_REFUSALS: Record<string, string> = {
  PHONE_REFUSED: 'The phone would not send it.',
  NO_SIM: 'The phone has no SIM to send from.',
  NUMBER_NOT_TEXTABLE: 'The phone would not open a conversation with that number.',
  NUMBER_OPENED_A_GROUP: 'The phone answered that number with a group conversation, so nothing was sent.',
  UNKNOWN_CHAT: 'The phone does not know this chat.',
  BUSINESS_SENDER: 'A business sender’s chat cannot be answered by text from here.',
  LEFT_OUT: 'This chat is left out of the space, so nothing is sent into it.',
  EMPTY: 'There was nothing to send.',
  TOO_LONG: 'The text is too long to send.',
  TOO_LATE: 'The bridge was busy with other texts and did not get to it in time, so nothing was sent.',
  NOT_DEFAULT_APP: 'Google Messages is not the phone’s default texting app, so the phone will not send it.',
  PHONE_NOT_ANSWERING: 'The phone did not answer.',
  PHONE_UNREACHABLE: 'The bridge could not reach the phone.',
  // A picture. The first three are the bridge's own, certain before anything is sent; the rest are what the phone said to a send that carried one.
  PICTURE_NOT_FETCHED: 'The bridge could not get the picture from the space, so nothing was sent.',
  PICTURE_NOT_UPLOADED: 'Google would not take the picture, so nothing was sent.',
  BAD_PICTURE: 'The picture is not one the bridge will send, so nothing was sent.',
}
const textRefusalWords = (code: string): string => TEXT_SEND_REFUSALS[code] ?? `The phone said ${code}.`

/** What a `texts-send:` row holds. */
export interface OwedTextSend {
  /** The repeat key (a UUID) made when the draft was claimed: the phone's temporary id for the message, which its copy carries back. */
  key: string
  /** The bridge's chat id when the draft is in a text chat; null for a send to a number. */
  chatId: string | null
  /** The number (E.164) of a send with no chat yet; null for a send into a chat. */
  to: string | null
  /** Who pressed Send (the owner's address, or Claude's actor on their recorded instruction): the sent message is filed as theirs. */
  by: string
  claimedAt: string
  /** When the bridge was first (and only) offered it; null while it has not asked. */
  offeredAt: string | null
  /** Only on a send that goes out with a picture: the picture as it was when the draft was claimed (a claimed draft cannot be edited, so this is also what the bucket holds). */
  picture?: PictureFacts
}

const parseOwedTextSend = (value: unknown): OwedTextSend | null => {
  try {
    const v = JSON.parse(text(value)) as Partial<OwedTextSend>
    const p = v.picture
    const pictureOk =
      p === undefined ||
      (TELEGRAM_PICTURE_TYPES.includes(p.type) && Number.isSafeInteger(p.size) && typeof p.sha256 === 'string')
    return typeof v.key === 'string' &&
      (v.chatId === null || typeof v.chatId === 'string') &&
      (v.to === null || typeof v.to === 'string') &&
      typeof v.by === 'string' &&
      typeof v.claimedAt === 'string' &&
      (v.offeredAt === null || typeof v.offeredAt === 'string') &&
      pictureOk
      ? (v as OwedTextSend)
      : null
  } catch {
    return null
  }
}

/** The row that owes a file: the chat, the phone's message id and the kind; null for anything that is not that. */
function parseOwedTextsMedia(value: unknown): { chatId: string; id: string; kind: TextsCopiedKind } | null {
  if (typeof value !== 'string') return null
  try {
    const v = JSON.parse(value) as Record<string, unknown>
    if (typeof v.chatId !== 'string' || typeof v.id !== 'string') return null
    if (!(TEXTS_COPIED_KINDS as readonly unknown[]).includes(v.kind)) return null
    return { chatId: v.chatId, id: v.id, kind: v.kind as TextsCopiedKind }
  } catch {
    return null
  }
}

/** The text chat a conversation is, and the texts mailbox it is in. */
export interface TextsChatFacts {
  mailboxId: string
  /** The bridge's account id for the phone (the mailbox's address). */
  account: string
  chatId: string
  kind: string
}

/** Where a text draft goes: into a text chat the space holds, or to a number it holds no conversation of. */
export type TextsTarget =
  | { kind: 'chat'; chat: TextsChatFacts }
  | { kind: 'number'; to: string; mailboxId: string; account: string }

/** What a left-out row holds: the name the chat had when it was left out, when, and by whom. */
interface LeftOutRow {
  name: string
  at: string
  by: string
  /** Only on a `texts-fill:` row whose read the phone refused: when, the short answer, and how many times it has been tried. */
  failed?: { at: string; reason: string; tries: number }
}

/** A refused read of a chat brought back is offered again after this long, and given up after this many tries (the card then says so, and Bring back tries again from the start). */
export const FILL_RETRY_AFTER_MS = 10 * 60_000
export const FILL_TRIES_MAX = 5

/** What the Texts card says of a refused read: plain words, with the phone's short answer, and whether it will try again. */
const fillFailureWords = (f: { reason: string; tries: number }): string =>
  `The phone would not give this chat's last ${TEXTS_FILL_DAYS} days (${f.reason}).${f.tries < FILL_TRIES_MAX ? ' It will try again.' : ' It gave up; press Bring back to try again.'}`

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim()

/** A phone gives a chat with no contact its number as its name; that is no name to learn. */
const NUMBER_SHAPED = /^[+\d\s().-]*$/

/** The setting row that says the one-time pass over the text groups stored before their titles and rows followed the contacts' names was done (`TextsStore.healTextGroups`). */
const TEXT_GROUPS_HEALED = 'text_groups_healed'

/** The number a phone shows ("(555) 010-0100", "+44 20 7946 0958") as an `sms` identity holds it (E.164), or null when its digits do not say one. A bare 10 digits, or 11 with a leading 1, is a US number. */
const phoneAddress = (shown: string): string | null => {
  const digits = shown.replace(/\D/g, '')
  if (shown.trim().startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`
  return null
}

/** What one push has settled so far, shared by its messages. */
interface Filing {
  mailboxId: string
  at: string
  mirror: boolean
  /** One identity and one conversation per chat in the push, found or made the first time a message needs it. */
  conversations: Map<string, ConversationFound>
  /** Whether a conversation is open as the messages filed so far leave it: a mirror's message must not reopen one the owner closed. */
  openNow: Map<string, boolean>
  /** A group's senders, once each per push, by number. */
  senders: Map<string, { id: string; name: string }>
  touched: Set<string>
}

/** A conversation a push is filing into: found or made, with its one other side. */
interface ConversationFound {
  conversationId: string
  identityId: string
  name: string
  isNew: boolean
}

const leftOutOf = (value: unknown): LeftOutRow | null => {
  try {
    const v = JSON.parse(text(value)) as Partial<LeftOutRow>
    if (!(typeof v.name === 'string' && typeof v.at === 'string' && typeof v.by === 'string')) return null
    const f = v.failed
    const failed =
      f && typeof f.at === 'string' && typeof f.reason === 'string' && typeof f.tries === 'number' ? { failed: f } : {}
    return { name: v.name, at: v.at, by: v.by, ...failed }
  } catch {
    return null
  }
}

export class TextsStore extends TelegramStore {
  // ─── the mailbox ─────────────────────────────────────────────────────

  /**
   * The row of the owner's phone, made by the first thing the bridge says (a push, a work request or a status), and kept after. One row for one phone: the bridge paired with another phone is refused (a 409), because its chats
   * would be filed in a mailbox that is not theirs.
   */
  private textsRow(accountId: string): Result<Record<string, unknown>> {
    const rows = this.sql.exec(`SELECT * FROM mailbox WHERE kind = 'texts' ORDER BY rowid`).toArray()
    const found = rows[0]
    if (found) {
      if (text(found.address) !== accountId) {
        return fail(
          409,
          `This inbox holds the texts of the phone ${text(found.address)}; the bridge is paired with ${accountId}. Nothing was stored.`,
        )
      }
      return ok(found)
    }
    const id = this.ports.newId()
    this.sql.exec(
      `INSERT INTO mailbox (id, kind, address, display_name, connected_at, connected_by) VALUES (?1, 'texts', ?2, ?3, ?4, ?5)`,
      id,
      accountId,
      TEXTS_MAILBOX_NAME,
      this.now(),
      TEXTS_ACTOR,
    )
    this.seatMailbox(id, 'texts', accountId, null)
    this.audit(TEXTS_ACTOR, 'mailbox.create', `mailbox:${id}`, null, {
      kind: 'texts',
      address: accountId,
      name: TEXTS_MAILBOX_NAME,
    })
    return ok(this.sql.exec(`SELECT * FROM mailbox WHERE id = ?1`, id).one())
  }

  // ─── the left-out list ───────────────────────────────────────────────

  /** Every chat id on the list, oldest first. */
  private leftOutIds(): string[] {
    return this.sql
      .exec(
        `SELECT key FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`,
        ...prefixRange(LEFT_OUT_PREFIX),
      )
      .toArray()
      .map((r) => text(r.key).slice(LEFT_OUT_PREFIX.length))
  }

  /** The chats left out, as the list shows them, with whether a Bring back of each is waiting for the bridge. Newest first. */
  textsLeftOutList(): TextsLeftOut[] {
    const owed = new Set(
      this.sql
        .exec(`SELECT key FROM setting WHERE key >= ?1 AND key < ?2`, ...prefixRange(FILL_PREFIX))
        .toArray()
        .map((r) => text(r.key).slice(FILL_PREFIX.length)),
    )
    const left = this.sql
      .exec(
        `SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at DESC, key`,
        ...prefixRange(LEFT_OUT_PREFIX),
      )
      .toArray()
      .flatMap((r) => {
        const row = leftOutOf(r.value)
        return row
          ? [
              {
                chatId: text(r.key).slice(LEFT_OUT_PREFIX.length),
                name: row.name,
                at: row.at,
                by: row.by,
                fillOwed: false,
                failure: null,
              },
            ]
          : []
      })
    // A chat brought back is off the list and owed a read: it is shown with the owed read until the bridge reports it, so Bring back is seen to be working.
    const brought = [...owed]
      .filter((id) => !left.some((l) => l.chatId === id))
      .map((chatId) => {
        const r = this.sql.exec(`SELECT value, updated_at FROM setting WHERE key = ?1`, `${FILL_PREFIX}${chatId}`).one()
        const row = leftOutOf(r.value)
        return {
          chatId,
          name: row?.name ?? chatId,
          at: row?.at ?? text(r.updated_at),
          by: row?.by ?? TEXTS_ACTOR,
          // Still being tried until it has failed as many times as it may.
          fillOwed: row?.failed === undefined || row.failed.tries < FILL_TRIES_MAX,
          failure: row?.failed ? fillFailureWords(row.failed) : null,
        }
      })
    return [...left, ...brought]
  }

  /**
   * Leave one chat out, by its conversation: the conversation, its messages and the drafts on it are deleted from the store, the chat's id goes on the list so nothing of it is stored again, and the removal is audited (who, the
   * chat, how many messages). A contact this door made for the chat, with nothing else on it, goes with it. `by` is the owner's address, or Claude's actor, which records `words`, the owner's own words as Claude received them. A chat already left out answers ok.
   */
  leaveOutTextChat(conversationId: string, by: string, words?: string): Result<{ chatId: string; removed: number }> {
    return this.ports.transaction(() => {
      const conv = this.sql
        .exec(
          `SELECT id, mailbox_id, text_chat_id FROM conversation WHERE id = ?1 AND text_chat_id IS NOT NULL`,
          conversationId,
        )
        .toArray()[0]
      if (!conv) return fail(404, 'That is not a text conversation, so there is nothing to leave out.')
      const chatId = text(conv.text_chat_id)
      const name = this.chatName(conversationId)
      const at = this.now()
      const removed = Number(
        this.sql.exec(`SELECT count(*) AS n FROM message WHERE conversation_id = ?1`, conversationId).one().n,
      )
      const identities = this.sql
        .exec(`SELECT DISTINCT identity_id FROM participant WHERE conversation_id = ?1`, conversationId)
        .toArray()
        .map((r) => text(r.identity_id))
      this.sql.exec(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        `${LEFT_OUT_PREFIX}${chatId}`,
        JSON.stringify({ name, at, by } satisfies LeftOutRow),
        at,
        by,
      )
      this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${FILL_PREFIX}${chatId}`)
      this.audit(
        by,
        'texts.left-out',
        `conversation:${conversationId}`,
        { chatId, name, messages: removed },
        words === undefined ? null : { words },
      )
      this.deleteTextConversation(conversationId)
      for (const identityId of identities) this.dropIdentityMadeForText(identityId, by)
      // The bridge's list of chats to leave out changed: it is told now and not at its next ask.
      this.oweBridge('texts')
      return ok({ chatId, removed })
    })
  }

  /**
   * Bring a chat back: it comes off the list and the bridge is owed a read of its last 30 days. The owner's alone (Claude's script has no way to call it). A chat whose read the phone refused and that was given up on is
   * brought back the same way, and its tries start again.
   */
  bringBackTextChat(chatId: string, by: string): Result<{ chatId: string }> {
    return this.ports.transaction(() => {
      let row = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, `${LEFT_OUT_PREFIX}${chatId}`).toArray()[0]
      if (!row) {
        const gaveUp = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, `${FILL_PREFIX}${chatId}`).toArray()[0]
        const held = gaveUp && leftOutOf(gaveUp.value)
        if (!held?.failed || held.failed.tries < FILL_TRIES_MAX)
          return fail(404, 'That chat is not on the left-out list.')
        row = { value: JSON.stringify({ name: held.name, at: held.at, by: held.by } satisfies LeftOutRow) }
      }
      const at = this.now()
      // The fill row keeps the name the chat had, so the list can show it while the read is owed.
      this.sql.exec(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        `${FILL_PREFIX}${chatId}`,
        text(row.value),
        at,
        by,
      )
      this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${LEFT_OUT_PREFIX}${chatId}`)
      this.audit(by, 'texts.brought-back', `chat:${chatId}`, null, { days: TEXTS_FILL_DAYS })
      this.oweBridge('texts')
      return ok({ chatId })
    })
  }

  /** The name a chat is shown under: its one other side's contact. */
  private chatName(conversationId: string): string {
    const r = this.sql
      .exec(
        `SELECT ct.name AS name FROM participant p JOIN identity i ON i.id = p.identity_id JOIN contact ct ON ct.id = i.contact_id
          WHERE p.conversation_id = ?1 ORDER BY p.rowid LIMIT 1`,
        conversationId,
      )
      .toArray()[0]
    return r ? text(r.name) : ''
  }

  /** A conversation, its messages and what hangs on them, gone. */
  private deleteTextConversation(conversationId: string): void {
    // A text still owed to the bridge for a draft on this chat goes with the draft: nothing is offered for a draft that is gone.
    this.sql.exec(
      `DELETE FROM setting WHERE key IN (SELECT ?2 || id FROM message WHERE conversation_id = ?1)`,
      conversationId,
      TEXTS_SEND_OWED_PREFIX,
    )
    // So is a file still owed for one of its messages, and the objects of the files already kept (and of the pictures the drafts carried) are left to the sweep: "leave this chat out" removes what the space holds of it, files included.
    this.sql.exec(
      `DELETE FROM setting WHERE key IN (SELECT ?2 || id FROM message WHERE conversation_id = ?1)`,
      conversationId,
      TEXTS_MEDIA_OWED_PREFIX,
    )
    // And a read mark still owed for the chat: a chat left out is never touched on the phone, in or out.
    this.sql.exec(
      `DELETE FROM setting WHERE key IN (SELECT ?2 || text_chat_id FROM conversation WHERE id = ?1 AND text_chat_id IS NOT NULL)`,
      conversationId,
      TEXTS_READ_OWED_PREFIX,
    )
    const keys = this.sql
      .exec(`SELECT DISTINCT raw_key FROM message WHERE conversation_id = ?1 AND raw_key LIKE 'tg/%'`, conversationId)
      .toArray()
      .map((r) => text(r.raw_key))
    this.sql.exec(
      `DELETE FROM assist_owed WHERE message_id IN (SELECT id FROM message WHERE conversation_id = ?1) OR conversation_id = ?1`,
      conversationId,
    )
    this.sql.exec(`DELETE FROM message WHERE conversation_id = ?1`, conversationId)
    // After the messages are gone: a key some other message still names is not dropped.
    for (const key of keys) this.releasePicture(key)
    this.sql.exec(`DELETE FROM participant WHERE conversation_id = ?1`, conversationId)
    this.sql.exec(`DELETE FROM conversation WHERE id = ?1`, conversationId)
    this.forgetChatsToReadAgain()
  }

  /**
   * A contact the texts door made for a chat, with nothing else on it, is removed with the chat: it holds a name and a number and nothing the owner added. A contact with any other identity, any other conversation or message,
   * a Client, notes or a business is the owner's and stays, as does one the owner made or renamed before.
   */
  private dropIdentityMadeForText(identityId: string, by: string): void {
    const identity = this.sql.exec(`SELECT contact_id FROM identity WHERE id = ?1`, identityId).toArray()[0]
    if (!identity) return
    const contactId = text(identity.contact_id)
    const contact = this.sql
      .exec(`SELECT created_by, client_id, business, role, notes, profile_rev FROM contact WHERE id = ?1`, contactId)
      .toArray()[0]
    if (!contact || text(contact.created_by) !== TEXTS_ACTOR) return
    const untouched =
      contact.client_id === null &&
      text(contact.business) === '' &&
      text(contact.role) === '' &&
      text(contact.notes) === '' &&
      Number(contact.profile_rev) === 0
    const alone =
      Number(this.sql.exec(`SELECT count(*) AS n FROM identity WHERE contact_id = ?1`, contactId).one().n) === 1
    const used =
      this.sql.exec(`SELECT 1 FROM participant WHERE identity_id = ?1 LIMIT 1`, identityId).toArray().length > 0 ||
      this.sql.exec(`SELECT 1 FROM message WHERE identity_id = ?1 LIMIT 1`, identityId).toArray().length > 0 ||
      // A lead is on its contact (made from the side panel, or matched to the number by a site's request): the contact outlives the chat.
      this.sql.exec(`SELECT 1 FROM lead WHERE contact_id = ?1 LIMIT 1`, contactId).toArray().length > 0
    if (!untouched || !alone || used) return
    this.sql.exec(`DELETE FROM identity WHERE id = ?1`, identityId)
    this.sql.exec(`DELETE FROM contact WHERE id = ?1`, contactId)
    this.audit(by, 'contact.delete', `contact:${contactId}`, { madeBy: TEXTS_ACTOR }, null)
  }

  // ─── people ──────────────────────────────────────────────────────────

  /**
   * The identity of a chat's other side, made when it is new. A person is the `sms` identity of their number: the contact that holds the number is them, and a number no contact holds is a new contact named as the phone names it. A
   * business sender is an automated sender's identity of its own, joined to nobody's number. A name the phone gives later replaces a contact's name only while that name is still the number it was made under: a rename by the owner stands.
   */
  private textsIdentity(chat: TextsChat): { id: string; contactId: string } {
    // A group is one contact that stands for it, named by the group (as a Telegram group's is): a `manual` identity of its own that is nobody's number and no business sender's, so People leaves it out and the Bulk rule
    // never files it. Nobody is joined to it.
    if (chat.kind === 'group') {
      const made = this.identityFor(
        { kind: 'manual', address: textGroupAddress(chat.id) },
        this.groupName(chat),
        TEXTS_ACTOR,
      )
      return { id: made.id, contactId: made.contactId }
    }
    const address = chat.address as string
    const classified =
      chat.kind === 'person'
        ? { kind: 'sms' as const, address }
        : {
            kind: 'manual' as const,
            address: textSenderAddress(chat.kind as 'short-code' | 'named-sender' | 'business', address),
          }
    const name = collapse(chat.name) || address
    const made = this.identityFor(classified, name, TEXTS_ACTOR)
    this.learnTextName(made, address, collapse(chat.name))
    return { id: made.id, contactId: made.contactId }
  }

  /** A contact made under the number (or the sender as the phone gives it) takes the name the phone gives later, once. */
  private learnTextName(identity: { id: string; contactId: string }, address: string, learned: string): void {
    if (learned === '' || NUMBER_SHAPED.test(learned)) return
    const current = text(this.sql.exec(`SELECT name FROM contact WHERE id = ?1`, identity.contactId).one().name)
    if (current !== address || learned === current) return
    this.sql.exec(
      `UPDATE contact SET name = ?2, profile_rev = profile_rev + 1 WHERE id = ?1`,
      identity.contactId,
      learned,
    )
    this.sql.exec(
      `UPDATE message SET from_header = ?2 WHERE identity_id = ?1 AND from_header = ?3`,
      identity.id,
      learned,
      current,
    )
    this.audit(
      TEXTS_ACTOR,
      'contact.name-learned',
      `contact:${identity.contactId}`,
      { name: current },
      { name: learned },
    )
    // A group that lists this person by their number now has a name to show.
    this.contactNamed(identity.contactId, [current])
  }

  // ─── filing ──────────────────────────────────────────────────────────

  /**
   * File what the bridge pushed, in ONE transaction: the people, the conversations and the messages. A message already held (the same chat and the phone's id) stores nothing. A message of a chat on the left-out list is
   * refused and counted; a group's messages are filed as any chat's (one conversation under the contact that stands for the group, each message under its sender); the answer names the left-out chats so a bridge that missed the list learns it.
   */
  pushTexts(push: TextsPush): Result<PushResult> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(push.account.id)
      if (!mailbox.ok) return mailbox
      const mailboxId = text(mailbox.value.id)
      const at = this.now()
      const left = new Set(this.leftOutIds())
      const chats = new Map(push.chats.map((c) => [c.id, c]))
      const result: PushResult = { stored: 0, repeated: 0, leftOut: 0, groups: 0, skipped: 0, leftOutChats: [] }
      const filing: Filing = {
        mailboxId,
        at,
        mirror: push.mirror === true,
        conversations: new Map(),
        openNow: new Map(),
        senders: new Map(),
        touched: new Set(),
      }
      // Oldest first, so the conversation's first message is its oldest and rowid order follows time.
      for (const m of [...push.messages].sort(
        (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id),
      )) {
        const chat = chats.get(m.chatId)
        if (left.has(m.chatId)) {
          result.leftOut += 1
          if (!result.leftOutChats.includes(m.chatId)) result.leftOutChats.push(m.chatId)
        } else if (!chat) result.skipped += 1
        else if (this.fileTextsMessage(filing, chat, m)) result.stored += 1
        else result.repeated += 1
      }
      for (const id of filing.touched) this.touchConversation(id)
      // Chats the bridge has now read again for their files are marked, in the same write as what it found there: a chat is asked for once (a chat with nothing to give is marked too).
      for (const id of push.mediaRead ?? []) {
        this.sql.exec(
          `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO NOTHING`,
          `${TEXTS_MEDIA_READ_PREFIX}${id}`,
          at,
          at,
          TEXTS_ACTOR,
        )
      }
      this.stamp(`UPDATE mailbox SET last_push_at = ?2, last_arrival_at = ?2 WHERE id = ?1`, mailboxId, at)
      return ok(result)
    })
  }

  /** File one message of a push: false when the inbox already holds it (a push repeated after a timeout, or a read-back that overlaps what is held). */
  private fileTextsMessage(f: Filing, chat: TextsChat, m: TextsMessage): boolean {
    const key = `${m.chatId}:${m.id}`
    const held = this.sql
      .exec(
        `SELECT id, conversation_id, deleted_at, attachments FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2`,
        f.mailboxId,
        key,
      )
      .toArray()[0]
    if (held) {
      // A message held with no file that is pushed again WITH one (the bridge's re-read for files, `mediaRead`) is given the file; nothing else of a held message changes.
      if (m.file) this.adoptTextsFile(held, { ...m, file: m.file }, f.at)
      return false
    }
    // The copy of a text the space sent, whose draft was already filed under a provisional key when the phone took it: it takes the phone's id and nothing is stored twice.
    if (m.out && this.givePhoneId(f.mailboxId, m, key)) return false
    let conv = f.conversations.get(chat.id)
    if (!conv) {
      conv = this.textsConversation(f.mailboxId, chat, f.at)
      f.conversations.set(chat.id, conv)
      f.openNow.set(chat.id, conv.isNew ? true : this.conversationState(conv.conversationId).open)
    }
    // In a mirror a message must not reopen a conversation the owner closed: it is filed closed too. A live message from the other side is filed open, which reopens it, a group's as a one-to-one chat's.
    const group = chat.kind === 'group'
    const closedOnArrival = f.mirror && f.openNow.get(chat.id) === false
    // A message in a group is filed under whoever wrote it (the person of their number, the same as their one-to-one chat); every other message under the chat's one identity.
    const who =
      group && !m.out
        ? this.groupSender(f, conv, m)
        : { identityId: conv.identityId, from: m.out ? this.owner.mailName : conv.name }
    this.insertTextsMessage({ f, conv, chat, m, key, closedOnArrival, ...who })
    if (!m.out && !closedOnArrival) f.openNow.set(chat.id, true)
    f.touched.add(conv.conversationId)
    // The copy of a text that is still waiting as a claimed draft settles it, whichever of the bridge's outcome and this copy comes first.
    if (m.out) this.adoptTextsSendCopy(f.mailboxId, chat, m)
    return true
  }

  /**
   * Who a message in a group is filed under: the `sms` identity of the sender's number (a contact that holds the number is them; otherwise one is made, named as the phone names them), made once per push. A sender with no
   * number the phone knows is filed under the group's own contact, as a message with no sender. The sender is NOT a participant of the group's conversation, so their own history (their one-to-one conversation) never holds
   * a group message: it holds only what passed between the two of them. The row header is the name the phone gives the sender, else the name of their contact, never the number when there is a name.
   */
  private groupSender(f: Filing, conv: ConversationFound, m: TextsMessage): { identityId: string; from: string } {
    const address = m.sender?.address
    if (address === undefined) return { identityId: conv.identityId, from: collapse(m.sender?.name ?? '') || conv.name }
    const learned = collapse(m.sender?.name ?? '')
    let sender = f.senders.get(address)
    if (!sender) {
      const made = this.identityFor({ kind: 'sms', address }, learned || address, TEXTS_ACTOR)
      this.learnTextName(made, address, learned)
      const named = text(this.sql.exec(`SELECT name FROM contact WHERE id = ?1`, made.contactId).one().name)
      sender = { id: made.id, name: named }
      f.senders.set(address, sender)
    }
    // The contact's name heads the row whenever it is a name (an owner's rename stands over the phone's); the phone's own name only while the contact is still just the number.
    const from = !NUMBER_SHAPED.test(sender.name) ? sender.name : !NUMBER_SHAPED.test(learned) ? learned : sender.name
    return { identityId: sender.id, from }
  }

  /**
   * The name a group is shown under: the phone's, else its members' names, as many as fit, else a plain one. A name the phone made by listing the members (Google Messages does, with the number of each member it has no name
   * for) is shown with each member under the name of their contact in the space, where the contact has a name that is not just the number (`listedTitle`). A name the phone was given is the group's own and stays.
   */
  private groupName(chat: TextsChat): string {
    const named = collapse(chat.name)
    if (named !== '') {
      const members = (chat.members ?? []).map((x) => ({ address: x.address ?? null, names: [collapse(x.name)] }))
      return this.listedTitle(named, members) ?? named
    }
    const shown = (chat.members ?? [])
      .map((x) => this.contactShownAs(x.address ?? null) ?? collapse(x.name))
      .filter((n) => n !== '' && !NUMBER_SHAPED.test(n))
      .slice(0, 3)
    return shown.length > 0 ? shown.join(', ') : 'Group text'
  }

  /** The name of the contact that holds a number (an `sms` identity) when it is a name and not just a number; else null. */
  private contactShownAs(address: string | null): string | null {
    if (address === null) return null
    const r = this.sql
      .exec(
        `SELECT ct.name AS name FROM identity i JOIN contact ct ON ct.id = i.contact_id WHERE i.kind = 'sms' AND i.address = ?1`,
        address,
      )
      .toArray()[0]
    const name = r ? collapse(text(r.name)) : ''
    return name === '' || NUMBER_SHAPED.test(name) ? null : name
  }

  /**
   * A group title the phone made by listing its members ("Ana Lee, (555) 010-0100"), written again with each member under the name of their contact; null when the title is not such a list (a name the phone was given, or
   * a list with a part that is nobody known: left exactly as it is) or when nothing in it would change. A part is a member by the number it shows (the phone shows `(555) 010-0100` where the identity holds `+15550100100`: a
   * number is joined by its digits and never by a name) or by a name the member went by: `people` gives those (the name the phone gave them, the names on their rows in this group, the names a contact had just before a rename).
   * Two parts at least: a title of one word is a name, not a list.
   */
  private listedTitle(title: string, people: { address: string | null; names: string[] }[]): string | null {
    const parts = title.split(',').map(collapse)
    if (parts.length < 2 || parts.some((p) => p === '')) return null
    const shown: string[] = []
    for (const part of parts) {
      if (NUMBER_SHAPED.test(part)) {
        shown.push(this.contactShownAs(phoneAddress(part)) ?? part)
        continue
      }
      const who = people.find((p) => p.names.some((n) => n !== '' && n.toLowerCase() === part.toLowerCase()))
      if (!who) return null
      shown.push(this.contactShownAs(who.address) ?? part)
    }
    const listed = shown.join(', ')
    return listed === collapse(title) ? null : listed
  }

  /**
   * A contact's name changed (a rename, or a merge into it): the text groups that contact is in (it wrote there, or the title shows its number) take its name, in the title when the title lists the members and on every row it
   * wrote, for past messages as for new ones. `was` is the names the contact went by until now, which a title may still show; they count only for the group's own writer of that number, so a name two people share is never
   * taken for the wrong one. A contact with no number is in no text group, and nothing is read for it.
   */
  protected override contactNamed(contactId: string, was: string[]): void {
    const own = this.sql
      .exec(`SELECT address FROM identity WHERE contact_id = ?1 AND kind = 'sms'`, contactId)
      .toArray()
      .map((r) => text(r.address))
    if (own.length === 0) return
    this.renewTextGroups({ contactId, addresses: new Set(own), was: was.map(collapse) })
  }

  /** Whether the owner named a contact by hand (a rename, or a merge into it): a name given so is never rewritten from the phone's list. */
  private namedByOwner(contactId: string): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM audit WHERE subject = ?1 AND action IN ('contact.rename', 'contact.merge') LIMIT 1`,
          `contact:${contactId}`,
        )
        .toArray().length > 0
    )
  }

  /**
   * Make text groups' titles and rows agree with the space's contacts: the title when it lists its members (`listedTitle`) and the owner did not name the group, then each row a member wrote, headed by their contact's name when
   * that is a name. `only` limits it to the groups one contact is in (see `contactNamed`); without it every group is looked at. Writes nothing for a group already so. Answers how many groups changed.
   */
  private renewTextGroups(only?: { contactId: string; addresses: Set<string>; was: string[] }): number {
    let changed = 0
    const wroteIn = new Set(
      only
        ? this.sql
            .exec(
              `SELECT DISTINCT m.conversation_id AS id FROM message m JOIN identity i ON i.id = m.identity_id WHERE i.contact_id = ?1`,
              only.contactId,
            )
            .toArray()
            .map((r) => text(r.id))
        : [],
    )
    const groups = this.sql
      .exec(
        `SELECT c.id AS id, i.id AS identity_id, ct.id AS contact_id, ct.name AS title
           FROM conversation c
           JOIN participant p ON p.conversation_id = c.id
           JOIN identity i ON i.id = p.identity_id AND i.kind = 'manual' AND substr(i.address, 1, 11) = 'text-group:'
           JOIN contact ct ON ct.id = i.contact_id
          WHERE c.text_kind = 'group' AND c.text_chat_id IS NOT NULL`,
      )
      .toArray()
      .filter(
        (g) =>
          !only ||
          wroteIn.has(text(g.id)) ||
          text(g.title)
            .split(',')
            .some((part) => {
              const shown = phoneAddress(collapse(part))
              return NUMBER_SHAPED.test(part) && shown !== null && only.addresses.has(shown)
            }),
      )
    for (const g of groups) {
      const conversationId = text(g.id)
      const writers = this.sql
        .exec(
          `SELECT i.address AS address, ct.name AS contact_name,
                  (SELECT json_group_array(DISTINCT m.from_header) FROM message m WHERE m.conversation_id = ?1 AND m.identity_id = i.id) AS headers
             FROM identity i JOIN contact ct ON ct.id = i.contact_id
            WHERE i.kind = 'sms' AND i.id IN (SELECT DISTINCT identity_id FROM message WHERE conversation_id = ?1)`,
          conversationId,
        )
        .toArray()
      // Who a name may be taken for: this group's own writers, by the names on their rows and their contact's name, and (a name the contact went by until now) the writer of that very number. A member who never wrote is
      // told by the number the title shows and by nothing else.
      const people = writers.map((w) => ({
        address: text(w.address),
        names: [
          collapse(text(w.contact_name)),
          ...(JSON.parse(text(w.headers)) as string[]).map(collapse),
          ...(only?.addresses.has(text(w.address)) ? only.was : []),
        ],
      }))
      const title = text(g.title)
      const retitled = this.namedByOwner(text(g.contact_id)) ? null : this.listedTitle(title, people)
      let did = false
      if (retitled !== null) {
        this.sql.exec(
          `UPDATE contact SET name = ?2, profile_rev = profile_rev + 1 WHERE id = ?1`,
          text(g.contact_id),
          retitled,
        )
        this.sql.exec(
          `UPDATE message SET from_header = ?2 WHERE conversation_id = ?1 AND identity_id = ?3 AND from_header = ?4`,
          conversationId,
          retitled,
          text(g.identity_id),
          title,
        )
        this.audit(
          TEXTS_ACTOR,
          'contact.name-learned',
          `contact:${text(g.contact_id)}`,
          { name: title },
          { name: retitled },
        )
        did = true
      }
      for (const w of writers) {
        const name = this.contactShownAs(text(w.address))
        if (name === null) continue
        const moved = this.sql.exec(
          `UPDATE message SET from_header = ?3 WHERE conversation_id = ?1 AND from_header <> ?3
              AND identity_id IN (SELECT id FROM identity WHERE kind = 'sms' AND address = ?2)`,
          conversationId,
          text(w.address),
          name,
        )
        if (moved.rowsWritten > 0) did = true
      }
      if (did) {
        this.touchConversation(conversationId)
        changed += 1
      }
    }
    return changed
  }

  /** The one-time pass over the groups stored before a title and a row followed the contact's name: done once (a setting row says so). Answers how many groups changed. */
  healTextGroups(): number {
    if (this.sql.exec(`SELECT 1 FROM setting WHERE key = ?1`, TEXT_GROUPS_HEALED).toArray()[0] !== undefined) return 0
    return this.ports.transaction(() => {
      const changed = this.renewTextGroups()
      this.sql.exec(
        `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, 'done', ?2, ?3) ON CONFLICT(key) DO NOTHING`,
        TEXT_GROUPS_HEALED,
        this.now(),
        TEXTS_ACTOR,
      )
      return changed
    })
  }

  /** The conversation of a chat, made when it is new, with the chat's one other side (made when new) as its only participant; a group's is the contact that stands for it. */
  private textsConversation(mailboxId: string, chat: TextsChat, at: string): ConversationFound {
    const identity = this.textsIdentity(chat)
    const name = chat.kind === 'group' ? this.groupName(chat) : collapse(chat.name) || (chat.address as string)
    const existing = this.sql
      .exec(`SELECT id FROM conversation WHERE mailbox_id = ?1 AND text_chat_id = ?2`, mailboxId, chat.id)
      .toArray()[0]
    const conversationId = existing ? text(existing.id) : this.ports.newId()
    if (!existing) {
      this.sql.exec(
        `INSERT INTO conversation (id, created_at, last_activity_at, mailbox_id, text_chat_id, text_kind) VALUES (?1, ?2, ?2, ?3, ?4, ?5)`,
        conversationId,
        at,
        mailboxId,
        chat.id,
        chat.kind,
      )
      // A chat with no conversation yet is a chat to read for its files: the bridge is asked for it (`textsChatsToReadForFiles`).
      this.oweBridge('texts')
    }
    this.sql.exec(
      `INSERT OR IGNORE INTO participant (conversation_id, identity_id, role) VALUES (?1, ?2, 'from')`,
      conversationId,
      identity.id,
    )
    return { conversationId, identityId: identity.id, name, isNew: !existing }
  }

  /**
   * One message row. Read: the owner's own message always, and another's when the phone has it read. Closed: the owner's own, and (in a mirror) one on a conversation the owner closed. It is filed under the chat's one
   * identity, with the name the phone gives the chat as its sender.
   */
  private insertTextsMessage(a: {
    f: Filing
    conv: ConversationFound
    chat: TextsChat
    m: TextsMessage
    key: string
    closedOnArrival: boolean
    /** Who the message is filed under, and the name its row is headed by: the chat's one identity, or in a group the sender's. */
    identityId: string
    from: string
  }): void {
    const { f, conv, m } = a
    const id = this.ports.newId()
    const read = m.out || m.read
    const closed = m.out || a.closedOnArrival
    const stampAt = m.out ? m.at : f.at
    // The file the message carries is named in the same write as its words (the bytes are owed to the bridge below): a file that is not copied is named with its size and left on the phone, with a line that says so.
    const file = m.file ? planTextsFile(m.file) : null
    this.sql.exec(
      `INSERT INTO message (id, conversation_id, identity_id, direction, status, subject, body, why,
                            created_at, created_by, updated_at, updated_by, sent_at, sent_by, source_ref,
                            mailbox_id, from_header, to_header, sender_date, snippet, read_at, read_by, closed_at, closed_by,
                            arrival_key, attachments)
       VALUES (?1, ?2, ?3, ?4, 'sent', '', ?5, '', ?6, ?7, ?6, ?7, ?8, ?9, NULL,
               ?10, ?11, '', ?8, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
      id,
      conv.conversationId,
      a.identityId,
      m.out ? 'out' : 'in',
      m.text,
      f.at,
      TEXTS_ACTOR,
      m.at,
      m.out ? TEXTS_ACTOR : null,
      f.mailboxId,
      a.from,
      collapse(m.text).slice(0, SNIPPET_CHARS),
      read ? stampAt : null,
      read ? TEXTS_ACTOR : null,
      closed ? stampAt : null,
      closed ? TEXTS_ACTOR : null,
      a.key,
      JSON.stringify(m.file && file ? [attachmentOf(m.file, file)] : []),
    )
    if (m.file && file?.copy === 'owed') this.oweTextsMedia(id, m.chatId, m.id, file.kind, f.at)
  }

  /**
   * A message the space already holds, pushed again with a file the space never recorded: it gets the file's entry and, when it is one to copy, the bytes are owed as for any message. A message that already names a file, or was
   * deleted, is left as it is.
   */
  private adoptTextsFile(held: Record<string, unknown>, m: TextsMessage & { file: TextsFile }, at: string): void {
    if (held.deleted_at !== null && held.deleted_at !== undefined) return
    if (jsonArray<AttachmentInfo>(held.attachments).length > 0) return
    const plan = planTextsFile(m.file)
    const messageId = text(held.id)
    this.sql.exec(
      `UPDATE message SET attachments = ?2, updated_at = ?3, updated_by = ?4 WHERE id = ?1`,
      messageId,
      JSON.stringify([attachmentOf(m.file, plan)]),
      at,
      TEXTS_ACTOR,
    )
    if (plan.copy === 'owed') this.oweTextsMedia(messageId, m.chatId, m.id, plan.kind, at)
    this.touchConversation(text(held.conversation_id))
  }

  /**
   * Edits, deletions and read marks the phone told the bridge of. An edit replaces the text and stamps when; a deletion is counted (`ignored`) and changes nothing. A read mark stamps the incoming messages sent at or before it read, as the phone has them. Never written back to the phone. A name of a message or chat the inbox does
   * not hold (older than the first fill, never carried, or left out) is counted.
   */
  textsEvents(events: TextsEvents): Result<EventsResult> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(events.account.id)
      if (!mailbox.ok) return mailbox
      const mailboxId = text(mailbox.value.id)
      const at = this.now()
      const out: EventsResult = { edited: 0, ignored: 0, read: 0, unknown: 0 }
      const touched = new Set<string>()
      const found = (chatId: string, id: string) =>
        this.sql
          .exec(
            `SELECT id, conversation_id FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2`,
            mailboxId,
            `${chatId}:${id}`,
          )
          .toArray()[0]
      for (const e of events.edits) {
        const row = found(e.chatId, e.id)
        const changed =
          row &&
          this.sql.exec(
            `UPDATE message SET body = ?2, snippet = ?3, edited_at = ?4, updated_at = ?5, updated_by = ?6 WHERE id = ?1 AND deleted_at IS NULL`,
            text(row.id),
            e.text,
            collapse(e.text).slice(0, SNIPPET_CHARS),
            e.at,
            at,
            TEXTS_ACTOR,
          ).rowsWritten > 0
        if (row && changed) {
          out.edited += 1
          touched.add(text(row.conversation_id))
        } else out.unknown += 1
      }
      // Deleting a text is not carried: the inbox's copy is the only one the owner may have of it. A deletion is heard, counted and changes nothing.
      for (const d of events.deletions) out.ignored += d.ids.length
      const marked = this.applyTextsReads(mailboxId, events.reads ?? [], at, touched)
      out.read += marked.read
      out.unknown += marked.unknown
      for (const id of touched) this.touchConversation(id)
      return ok(out)
    })
  }

  /** The owner read a chat on the phone: the incoming messages of that chat sent at or before the mark are read. Only ever reads; a mark below what is read changes nothing; a chat the inbox does not hold is counted. */
  private applyTextsReads(
    mailboxId: string,
    reads: readonly TextsRead[],
    at: string,
    touched: Set<string>,
  ): { read: number; unknown: number } {
    const out = { read: 0, unknown: 0 }
    for (const r of reads) {
      const conversation = this.sql
        .exec(`SELECT id FROM conversation WHERE mailbox_id = ?1 AND text_chat_id = ?2`, mailboxId, r.chatId)
        .toArray()[0]
      if (!conversation) {
        out.unknown += 1
        continue
      }
      const changed = this.sql.exec(
        `UPDATE message SET read_at = ?3, read_by = ?4, updated_at = ?3, updated_by = ?4
          WHERE conversation_id = ?1 AND direction = 'in' AND status NOT IN ${PENDING}
            AND sender_date <= ?2 AND read_at IS NULL
        RETURNING id`,
        text(conversation.id),
        r.upTo,
        at,
        TEXTS_ACTOR,
      )
      // The rows it changed, counted from what it returned: `rowsWritten` also counts what a trigger wrote (migration 24's marks) and the index entries.
      const marked = changed.toArray().length
      if (marked > 0) {
        out.read += marked
        touched.add(text(conversation.id))
      }
    }
    return out
  }

  // ─── what the bridge is owed, and how it is ──────────────────────────

  /**
   * The bridge's work request, and its heartbeat. It answers the whole left-out list, the newest message held per chat when asked, and what the space owes the bridge (the reads of chats brought back, each offered until its
   * outcome settles it). The "checked in" stamp is written at most once a minute: this is asked every few seconds. Work that needs a capability flag (`sends`, `media`, `pictures`, `reads`) is offered only to a bridge that says it
   * has it.
   */
  textsWork(request: TextsWorkRequest): Result<TextsWork> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(request.account.id)
      if (!mailbox.ok) return mailbox
      const mailboxId = text(mailbox.value.id)
      const now = this.ports.now()
      // A stamp: it is the bridge's own heartbeat, once a minute, and no page shows it (the call is not one that tells the pages, src/live.ts).
      this.stamp(
        `UPDATE mailbox SET checked_in_at = ?2 WHERE id = ?1 AND (checked_in_at IS NULL OR checked_in_at <= ?3)`,
        mailboxId,
        now.toISOString(),
        new Date(now.getTime() - CHECK_IN_EVERY_MS).toISOString(),
      )
      const takesMedia = request.media === true
      const asked = `texts:${mailboxId}`
      // What there is to look at, in one statement (src/store/setting-probe.ts): a family with no row in it is not read again, and the chats left out (the list the answer is made of) come with it. Nothing in this request
      // writes a row into a family it found empty, adds a chat, or changes the list, so what it found is as true at the end of the request as at the start.
      const looked = probeSettings(this.sql, [
        // The sends owed, Telegram's and the texts side's (`TEXTS_SENDS` is the second look of this list): those to expire, and those to offer.
        ...this.unofferedSendLooks(),
        { name: TEXTS_FILES, look: 'any', prefix: TEXTS_MEDIA_OWED_PREFIX },
        { name: TEXTS_READS, look: 'any', prefix: TEXTS_READ_OWED_PREFIX },
        { name: TEXTS_FILLS, look: 'any', prefix: FILL_PREFIX },
        { name: TEXTS_LEFT_OUT, look: 'rows', prefix: LEFT_OUT_PREFIX },
        ...(takesMedia ? this.looksForReadAgain(asked) : []),
      ])
      // A send the bridge was not asked for in its five minutes is not offered now, whenever it came back.
      this.expireUnofferedSendsFound(looked)
      if (looked.holds(TEXTS_FILES)) this.expireOwedTextsMedia(now)
      const reads = looked.holds(TEXTS_READS) ? this.owedTextsReads(mailboxId, now) : []
      let newest: TextsWork['newest']
      if (request.newest) {
        newest = {}
        // The key's own chat prefix is stripped: what is answered is the phone's id for the message. SQLite's bare column beside max() takes the row that holds the maximum.
        for (const r of this.sql
          .exec(
            `SELECT c.text_chat_id AS chat, m.arrival_key AS key, max(m.sender_date) AS at
               FROM message m JOIN conversation c ON c.id = m.conversation_id
              WHERE m.mailbox_id = ?1 AND c.text_chat_id IS NOT NULL AND m.arrival_key IS NOT NULL AND m.status NOT IN ${PENDING}
              GROUP BY c.text_chat_id`,
            mailboxId,
          )
          .toArray()) {
          const chat = text(r.chat)
          newest[chat] = { id: text(r.key).slice(chat.length + 1), at: text(r.at) }
        }
      }
      // A read the phone refused is offered again after a pause, and given up after a few tries (the card says so).
      const owed: TextsOwed[] = (
        looked.holds(TEXTS_FILLS)
          ? this.sql
              .exec(
                `SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`,
                ...prefixRange(FILL_PREFIX),
              )
              .toArray()
          : []
      )
        .filter((r) => {
          const failed = leftOutOf(r.value)?.failed
          return (
            failed === undefined ||
            (failed.tries < FILL_TRIES_MAX && now.getTime() - Date.parse(failed.at) >= FILL_RETRY_AFTER_MS)
          )
        })
        .slice(0, LIMITS.owedPerWork)
        .map((r) => ({ kind: 'fill' as const, chatId: text(r.key).slice(FILL_PREFIX.length), days: TEXTS_FILL_DAYS }))
      // The read marks the owner's opening of a chat owed, only to a bridge that says it marks reads (anything older than the offer window is already dropped, said or not).
      if (request.reads === true) {
        for (const r of reads.slice(0, Math.max(0, LIMITS.owedPerWork - owed.length))) {
          owed.push({ kind: 'read', chatId: r.chatId, upTo: r.upTo })
        }
      }
      // The texts the owner sent, each offered once and only to a bridge that says it sends (one that carries a picture, only to a bridge that says it sends pictures too).
      if (request.sends === true && looked.holds(TEXTS_SENDS))
        owed.push(...this.textsSendsToOffer(request.pictures === true))
      // The files the space wants and the chats to read again for the files of what it stored before, only to a bridge that says it copies files.
      if (takesMedia && looked.holds(TEXTS_FILES)) owed.push(...this.owedTextsMedia())
      const mediaRead = takesMedia ? this.textsChatsToReadForFiles(mailboxId, looked) : []
      return ok({
        leftOut: looked
          .rows(TEXTS_LEFT_OUT)
          .map((r) => r.key.slice(LEFT_OUT_PREFIX.length))
          .slice(0, LIMITS.leftOut),
        ...(newest && { newest }),
        owed,
        ...(mediaRead.length > 0 && { mediaRead }),
      })
    })
  }

  // ─── read marks the space owes the phone ─────────────────────────────

  /**
   * Opening a text conversation in the space is the one thing that owes the phone a read mark, and it is the OWNER's alone: this is called by `applyConversationChange` for a read made by the owner (the space's own mark-read),
   * never for Claude (whose script has no read, and whose actor is not the owner's), never for another person of the install, and never for the phone's own read marks or a push (`textsEvents` and `pushTexts` stamp without it).
   * A read mark is seen by the other side (read receipts), which is why it is held to the owner's own act.
   *
   * What is owed is exact. It is read BEFORE the stamps are written: the newest incoming message among the messages this very read is about to stamp read, which are the unread ones, which the caller has checked are no newer than
   * what the page showed (`planStampChange`: an unread message stored beyond `through` refuses the read, so nothing unseen is ever among them). Never the newest message the chat has. A conversation with nothing unread owes
   * nothing (it was read on the phone, or already here), and neither does one with no phone id to name.
   */
  protected textsReadToOwe(conversationId: string): { chatId: string; upTo: string; sentAt: string } | null {
    const r = this.sql
      .exec(
        `SELECT c.text_chat_id AS chat, m.arrival_key AS key, m.sender_date AS sent_at
           FROM message m JOIN conversation c ON c.id = m.conversation_id
          WHERE m.conversation_id = ?1 AND m.direction = 'in' AND m.read_at IS NULL AND m.status NOT IN ${PENDING}
            AND m.arrival_key IS NOT NULL AND m.sender_date IS NOT NULL AND c.text_chat_id IS NOT NULL
          ORDER BY m.sender_date DESC, m.rowid DESC
          LIMIT 1`,
        conversationId,
      )
      .toArray()[0]
    if (!r || r.chat === null || r.key === null || r.sent_at === null) return null
    const chatId = text(r.chat)
    const key = text(r.key)
    if (!key.startsWith(`${chatId}:`)) return null
    return { chatId, upTo: key.slice(chatId.length + 1), sentAt: text(r.sent_at) }
  }

  /** Owe the phone a read mark up to a message in a chat: one row per chat, and a later mark replaces an earlier one (never the other way). */
  protected oweTextsRead(mark: { chatId: string; upTo: string; sentAt: string }, actor: string): void {
    const key = `${TEXTS_READ_OWED_PREFIX}${mark.chatId}`
    const held = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, key).toArray()[0]
    const was = held ? parseOwedTextsRead(held.value) : null
    if (was && was.sentAt > mark.sentAt) return
    this.sql.exec(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      key,
      JSON.stringify({ upTo: mark.upTo, sentAt: mark.sentAt, at: this.now() } satisfies OwedTextsRead),
      this.now(),
      actor,
    )
    this.oweBridge('texts')
  }

  /** What became of a read mark: it settles only the mark that still holds that very message (a newer one replaced it otherwise and is still offered). A refusal is put on record with the short reason. */
  private settleTextsRead(mailboxId: string, o: Extract<TextsOutcome, { kind: 'read' }>): boolean {
    const key = `${TEXTS_READ_OWED_PREFIX}${o.chatId}`
    const held = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, key).toArray()[0]
    if (!held || parseOwedTextsRead(held.value)?.upTo !== o.upTo) return false
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, key)
    if (!o.ok) {
      this.audit(
        TEXTS_ACTOR,
        'texts.read-mark-failed',
        `mailbox:${mailboxId}`,
        { chatId: o.chatId, upTo: o.upTo },
        { reason: o.reason },
      )
    }
    return true
  }

  /**
   * The read marks still owed, oldest first. A mark older than `TEXTS_READ_OFFER_MS` is dropped here, on every work request whether or not the bridge says `reads` (and audited): a late mark could clear on the phone texts
   * that arrived since and that the owner has not seen. A row that is not a mark is dropped too.
   */
  private owedTextsReads(mailboxId: string, now: Date): Array<{ chatId: string; upTo: string }> {
    const live: Array<{ chatId: string; upTo: string }> = []
    const marks = this.sql
      .exec(
        `SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`,
        ...prefixRange(TEXTS_READ_OWED_PREFIX),
      )
      .toArray()
    // The left-out list is read only when a mark is owed: most asks owe none, and the list is the owner's, as long as they have made it.
    const leftOut = marks.length === 0 ? new Set<string>() : new Set(this.leftOutIds())
    for (const r of marks) {
      const chatId = text(r.key).slice(TEXTS_READ_OWED_PREFIX.length)
      const owed = parseOwedTextsRead(r.value)
      if (owed && !leftOut.has(chatId) && now.getTime() - Date.parse(owed.at) < TEXTS_READ_OFFER_MS) {
        live.push({ chatId, upTo: owed.upTo })
        continue
      }
      this.sql.exec(`DELETE FROM setting WHERE key = ?1`, text(r.key))
      if (owed) {
        this.audit(
          TEXTS_ACTOR,
          'texts.read-mark-expired',
          `mailbox:${mailboxId}`,
          { chatId, upTo: owed.upTo },
          { reason: 'not made within the offer window' },
        )
      }
    }
    return live
  }

  // ─── files the bridge is asked for ───────────────────────────────────

  /**
   * Write the row that says the bridge is owed the bytes of this message's file: one row per message, deleted when the file is kept, refused, or its message gone. `id` is the phone's own message id, which with the chat's is what
   * the bridge names the file by.
   */
  private oweTextsMedia(messageId: string, chatId: string, id: string, kind: TelegramFile['kind'], at: string): void {
    const row = this.sql.exec(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO NOTHING`,
      `${TEXTS_MEDIA_OWED_PREFIX}${messageId}`,
      JSON.stringify({ chatId, id, kind }),
      at,
      TEXTS_ACTOR,
    )
    if (row.rowsWritten > 0) this.oweBridge('texts')
  }

  /** The files the bridge is asked for now, newest first, a few at a time. Offered by every work request until the upload (or an outcome) settles each. */
  private owedTextsMedia(): TextsOwed[] {
    return this.sql
      .exec(
        `SELECT value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at DESC, key LIMIT ?3`,
        ...prefixRange(TEXTS_MEDIA_OWED_PREFIX),
        LIMITS.mediaPerWork,
      )
      .toArray()
      .flatMap((r) => {
        const v = parseOwedTextsMedia(r.value)
        return v ? [{ kind: 'media' as const, chatId: v.chatId, id: v.id, mediaKind: v.kind }] : []
      })
  }

  /** A file asked for and not got in a week is given up on, so a bridge that is down for good does not leave "Copying from your phone" on a message for ever. */
  private expireOwedTextsMedia(now: Date): void {
    const before = new Date(now.getTime() - MEDIA_OWED_FOR_MS).toISOString()
    for (const r of this.sql
      .exec(
        `SELECT key FROM setting WHERE key >= ?1 AND key < ?2 AND updated_at < ?3 LIMIT 50`,
        ...prefixRange(TEXTS_MEDIA_OWED_PREFIX),
        before,
      )
      .toArray()) {
      this.settleTextsMediaRow(text(r.key).slice(TEXTS_MEDIA_OWED_PREFIX.length), { copy: 'left', why: 'failed' })
    }
  }

  /**
   * The chats the bridge is asked to read again for their files (`TextsWork.mediaRead`): every chat that has a conversation and no marker yet, a few at a time, the most recently active first. A chat with nothing to give still gets
   * its marker from the bridge's push, so it is asked once. A chat that was left out has no conversation and is never asked for.
   */
  private textsChatsToReadForFiles(mailboxId: string, looked: SettingProbe): string[] {
    const asked = `texts:${mailboxId}`
    if (this.nothingToReadAgain(asked, looked)) return []
    const chats = this.sql
      .exec(
        `SELECT c.text_chat_id AS chat FROM conversation c
          WHERE c.mailbox_id = ?1 AND c.text_chat_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM setting s WHERE s.key = ?2 || c.text_chat_id)
          ORDER BY c.last_activity_at DESC LIMIT ?3`,
        mailboxId,
        TEXTS_MEDIA_READ_PREFIX,
        LIMITS.mediaReadPerWork,
      )
      .toArray()
      .map((r) => text(r.chat))
    this.noteChatsToReadAgain(asked, chats.length, TEXTS_ACTOR)
    return chats
  }

  /** The message a bridge call names, when the space is still waiting on its file's bytes; null when it is not (never asked, or already settled). */
  textsMediaOwedFor(
    account: string,
    chatId: string,
    id: string,
  ): Result<{ messageId: string; kind: TextsCopiedKind } | null> {
    const mailbox = this.textsRow(account)
    if (!mailbox.ok) return mailbox
    const row = this.sql
      .exec(
        `SELECT id FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2 AND deleted_at IS NULL`,
        text(mailbox.value.id),
        `${chatId}:${id}`,
      )
      .toArray()[0]
    if (!row) return ok(null)
    const owed = this.sql
      .exec(`SELECT value FROM setting WHERE key = ?1`, `${TEXTS_MEDIA_OWED_PREFIX}${text(row.id)}`)
      .toArray()[0]
    const v = owed ? parseOwedTextsMedia(owed.value) : null
    return ok(v ? { messageId: text(row.id), kind: v.kind } : null)
  }

  /**
   * The file is in the bucket under `key`: the message's `raw_key` names it, its entry says it is kept and how many bytes it is, and the row that owed it goes. False (and nothing changed) when the message is gone or nothing was
   * owed for it any more, so the caller deletes the object it just wrote.
   */
  finishTextsMedia(account: string, chatId: string, id: string, key: string, size: number): Result<boolean> {
    return this.ports.transaction(() => {
      const owed = this.textsMediaOwedFor(account, chatId, id)
      if (!owed.ok) return owed
      if (owed.value === null) return ok(false)
      const row = this.sql
        .exec(`SELECT attachments, conversation_id FROM message WHERE id = ?1`, owed.value.messageId)
        .toArray()[0]
      const files = jsonArray<AttachmentInfo>(row?.attachments)
      const file = files[0]
      if (!row || !file?.tg) return ok(false)
      const { why: _why, ...tg } = file.tg
      files[0] = { ...file, size, tg: { ...tg, copy: 'kept' } }
      this.sql.exec(
        `UPDATE message SET attachments = ?2, raw_key = ?3, updated_at = ?4, updated_by = ?5 WHERE id = ?1`,
        owed.value.messageId,
        JSON.stringify(files),
        key,
        this.now(),
        TEXTS_ACTOR,
      )
      this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_MEDIA_OWED_PREFIX}${owed.value.messageId}`)
      this.touchConversation(text(row.conversation_id))
      return ok(true)
    })
  }

  /** The bridge could not get this message's file for the reason given, or it was larger than the limit once downloaded: the space stops asking and the line says why. False when nothing was owed. */
  refuseTextsMedia(account: string, chatId: string, id: string, why: TextsMediaRefusal): Result<boolean> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(account)
      if (!mailbox.ok) return mailbox
      return ok(this.refuseTextsMediaIn(text(mailbox.value.id), chatId, id, why))
    })
  }

  private refuseTextsMediaIn(mailboxId: string, chatId: string, id: string, why: TextsMediaRefusal): boolean {
    const row = this.sql
      .exec(`SELECT id FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2`, mailboxId, `${chatId}:${id}`)
      .toArray()[0]
    if (!row) return false
    const settled = this.settleTextsMediaRow(text(row.id), { copy: 'left', why })
    if (settled) this.audit(TEXTS_ACTOR, 'texts.media-left', `message:${text(row.id)}`, null, { why })
    return settled
  }

  /** Mark a message's owed file as left on the phone for a reason and delete the row that owed it. False when no row owed it. */
  private settleTextsMediaRow(messageId: string, to: { copy: 'left'; why: NonNullable<TelegramFile['why']> }): boolean {
    const key = `${TEXTS_MEDIA_OWED_PREFIX}${messageId}`
    if (!this.sql.exec(`SELECT 1 FROM setting WHERE key = ?1`, key).toArray()[0]) return false
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, key)
    const row = this.sql.exec(`SELECT attachments, conversation_id FROM message WHERE id = ?1`, messageId).toArray()[0]
    const files = jsonArray<AttachmentInfo>(row?.attachments)
    const file = files[0]
    if (!row || !file?.tg) return true
    files[0] = { ...file, tg: { ...file.tg, ...to } }
    this.sql.exec(
      `UPDATE message SET attachments = ?2, updated_at = ?3, updated_by = ?4 WHERE id = ?1`,
      messageId,
      JSON.stringify(files),
      this.now(),
      TEXTS_ACTOR,
    )
    this.touchConversation(text(row.conversation_id))
    return true
  }

  /**
   * What became of what the bridge was owed: the read of a chat brought back, done or refused. A done one settles it. A refused one is audited and KEPT: it is offered again after `FILL_RETRY_AFTER_MS` (the bridge's memory does not
   * survive a restart, so the space is the one that remembers), up to `FILL_TRIES_MAX` tries, and the Texts card shows the failure in words; after the last the owner's Bring back tries again from the start. An outcome that names nothing owed is counted.
   */
  textsOutcomes(report: TextsOutcomes): Result<OutcomesResult> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(report.account.id)
      if (!mailbox.ok) return mailbox
      const mailboxId = text(mailbox.value.id)
      const out: OutcomesResult = { settled: 0, unknown: 0 }
      for (const o of report.outcomes) {
        if (o.kind === 'send') {
          // Both answers settle a send; one that names nothing waiting (the owner already answered for it, or it was settled) is counted and changes nothing.
          if (this.settleTextsSendOutcome(mailboxId, o)) out.settled += 1
          else out.unknown += 1
          continue
        }
        if (o.kind === 'read') {
          if (this.settleTextsRead(mailboxId, o)) out.settled += 1
          else out.unknown += 1
          continue
        }
        if (o.kind === 'media') {
          // A file the bridge will never copy (too large once downloaded, gone from the phone, or not got): the space stops asking and the line says why.
          if (this.refuseTextsMediaIn(mailboxId, o.chatId, o.id, o.reason)) out.settled += 1
          else out.unknown += 1
          continue
        }
        const key = `${FILL_PREFIX}${o.chatId}`
        const held = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, key).toArray()[0]
        if (!held) {
          out.unknown += 1
          continue
        }
        out.settled += 1
        if (o.ok) this.sql.exec(`DELETE FROM setting WHERE key = ?1`, key)
        else {
          const row = leftOutOf(held.value) ?? { name: o.chatId, at: this.now(), by: TEXTS_ACTOR }
          const tries = (row.failed?.tries ?? 0) + 1
          this.sql.exec(
            `UPDATE setting SET value = ?2, updated_at = ?3 WHERE key = ?1`,
            key,
            JSON.stringify({ ...row, failed: { at: this.now(), reason: o.reason, tries } } satisfies LeftOutRow),
            this.now(),
          )
          this.audit(
            TEXTS_ACTOR,
            'texts.fill-failed',
            `mailbox:${mailboxId}`,
            { chatId: o.chatId },
            { reason: o.reason },
          )
        }
      }
      return ok(out)
    })
  }

  /**
   * What the bridge says of itself. `signed-out` records that Google ended the pairing as the mailbox's last error (only the owner can sign in again); `phone-not-answering` keeps since when; any other state clears an error
   * that was only that.
   */
  textsStatus(report: TextsStatusReport): Result<{ state: TextsState }> {
    return this.ports.transaction(() => {
      const mailbox = this.textsRow(report.account.id)
      if (!mailbox.ok) return mailbox
      const mailboxId = text(mailbox.value.id)
      const at = this.now()
      this.sql.exec(
        `UPDATE mailbox SET bridge_state = ?2, bridge_state_at = ?3, checked_in_at = ?3 WHERE id = ?1`,
        mailboxId,
        report.state,
        at,
      )
      if (report.state === 'phone-not-answering' && report.since) {
        this.sql.exec(
          `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          PHONE_SINCE_KEY,
          report.since,
          at,
          TEXTS_ACTOR,
        )
      } else this.sql.exec(`DELETE FROM setting WHERE key = ?1`, PHONE_SINCE_KEY)
      if (report.state === 'signed-out') {
        this.sql.exec(
          `UPDATE mailbox SET last_error = ?2, last_error_at = ?3 WHERE id = ?1`,
          mailboxId,
          `Google ended the bridge's sign-in${report.reason ? ` (${report.reason})` : ''}`,
          at,
        )
        if (text(mailbox.value.bridge_state) !== 'signed-out')
          this.audit(TEXTS_ACTOR, 'mailbox.signed-out', `mailbox:${mailboxId}`, null, { reason: report.reason ?? null })
      } else {
        this.sql.exec(`UPDATE mailbox SET last_error = NULL, last_error_at = NULL WHERE id = ?1`, mailboxId)
      }
      return ok({ state: report.state })
    })
  }

  // ─── sending ─────────────────────────────────────────────────────────

  /**
   * THE SEND, AS TELEGRAM'S IS (src/store/telegram.ts) BUT OFFERED ONCE. The owner's press (or Claude's stored draft on the owner's recorded instruction under their switch) is planned and claimed by the Mailroom's one path
   * (`planSend`, `claimSend`); the claim OWES the bridge the text (`oweTextsSend`: a repeat key made once, kept with it, in the same transaction), the bridge takes it with its next work request that says `sends: true` and reports
   * what the phone said, which files the draft as the sent message or puts it back with the reason. Nothing here talks to the phone. A text the phone may still send is never offered again (whether Google stores a repeat
   * once is not proven): an offer with no answer becomes "check your phone" after `TEXTS_SEND_IN_FLIGHT_MS`, settled only by the owner.
   *
   * The sent message takes the phone's own id from its copy in the bridge's stream, matched by the repeat key, which the phone's copy carries back; until then it is filed under a provisional arrival key
   * (`<chat id>:sent:<key>`, which no phone id can spell: ids never hold a colon), so the copy that arrives is the same message and never a second one, whichever of the outcome and the copy comes first.
   */

  /** The text chat a conversation is, and the texts mailbox it is in; null for a conversation that is not one. */
  protected textsChatOf(conversationId: string): TextsChatFacts | null {
    const r = this.sql
      .exec(
        `SELECT c.text_chat_id AS chat, c.text_kind AS kind, mb.id AS mailbox, mb.address AS account
           FROM conversation c JOIN mailbox mb ON mb.id = c.mailbox_id AND mb.kind = 'texts'
          WHERE c.id = ?1 AND c.text_chat_id IS NOT NULL`,
        conversationId,
      )
      .toArray()[0]
    return r ? { mailboxId: text(r.mailbox), account: text(r.account), chatId: text(r.chat), kind: text(r.kind) } : null
  }

  /** The one texts mailbox, or null while the bridge has said nothing. */
  private textsMailboxRow(): { id: string; address: string } | null {
    const r = this.sql.exec(`SELECT id, address FROM mailbox WHERE kind = 'texts' ORDER BY rowid LIMIT 1`).toArray()[0]
    return r ? { id: text(r.id), address: text(r.address) } : null
  }

  /**
   * Where an `sms` draft goes if the bridge can send it: into the one-to-one text chat it is on, or, for a draft on no conversation, to its number (E.164) through the texts mailbox. Null for anything else (a draft of
   * another kind, one on an email conversation or on a business sender's chat, a number the phone cannot be asked about, no texts mailbox yet): that draft is sent by hand, as before.
   */
  protected textsTargetOf(msg: MessageRow): TextsTarget | null {
    if (msg.direction !== 'out') return null
    if (msg.conversationId) {
      // A person's chat is answered by an `sms` draft (its participant is their number); a group's by the draft on the contact that stands for it (a `manual` identity).
      const chat = this.textsChatOf(msg.conversationId)
      const goes =
        chat && ((chat.kind === 'person' && msg.kind === 'sms') || (chat.kind === 'group' && msg.kind === 'manual'))
      return chat && goes ? { kind: 'chat', chat } : null
    }
    if (msg.kind !== 'sms') return null
    const mailbox = this.textsMailboxRow()
    return mailbox && E164.test(msg.address)
      ? { kind: 'number', to: msg.address, mailboxId: mailbox.id, account: mailbox.address }
      : null
  }

  /** The send owed for a claimed draft, or null. */
  protected textsSendOwed(messageId: string): OwedTextSend | null {
    const r = this.sql
      .exec(`SELECT value FROM setting WHERE key = ?1`, `${TEXTS_SEND_OWED_PREFIX}${messageId}`)
      .toArray()[0]
    return r ? parseOwedTextSend(r.value) : null
  }

  /**
   * Whether the send may still land: the bridge was offered it and `TEXTS_SEND_IN_FLIGHT_MS` (its sends one after another, each with its timeout, and a margin) have not passed since. The owner may not answer for it
   * until they have: a "did not go out" before then could be followed by the send.
   */
  protected textsSendInFlight(owed: OwedTextSend): boolean {
    // A send that carries a picture has the fetch and the upload to get through first (`TEXTS_PICTURE_IN_FLIGHT_MS`); a text's bound is unchanged.
    const bound = owed.picture === undefined ? TEXTS_SEND_IN_FLIGHT_MS : TEXTS_PICTURE_IN_FLIGHT_MS
    return owed.offeredAt !== null && this.ports.now().getTime() - Date.parse(owed.offeredAt) <= bound
  }

  /** Whether the person is shown "sending" and not "check your phone": it may still land, or the bridge has not been offered it yet and it was claimed less than five minutes ago. */
  private textsSendWaiting(owed: OwedTextSend): boolean {
    if (owed.offeredAt !== null) return this.textsSendInFlight(owed)
    return this.ports.now().getTime() - Date.parse(owed.claimedAt) <= TEXTS_SEND_NOT_OFFERED_MS
  }

  /** A draft as read, with `textable` on a text the bridge can send and `sendingOnPhone` on one that is still going out. */
  private withTextsState(m: MessageRow): MessageRow {
    if (
      m.direction !== 'out' ||
      (m.kind !== 'sms' && m.kind !== 'manual') ||
      (m.status !== 'draft' && m.status !== 'sending')
    )
      return m
    const target = this.textsTargetOf(m)
    if (target === null) return m
    // A draft in a group is a text like any other to everything that reads it: its identity is the group's own contact (a `manual` one), which is no kind a person would send as.
    const text: MessageRow = target.kind === 'chat' && target.chat.kind === 'group' ? { ...m, kind: 'sms' } : m
    if (m.status === 'draft') return { ...text, textable: true }
    const owed = this.textsSendOwed(m.id)
    return owed && this.textsSendWaiting(owed) ? { ...text, sendingOnPhone: true } : text
  }

  override listDrafts(scope: MailScope = ALL_MAIL): MessageRow[] {
    return super.listDrafts(scope).map((m) => this.withTextsState(m))
  }

  override messageById(id: string): MessageRow | null {
    const m = super.messageById(id)
    return m ? this.withTextsState(m) : m
  }

  /**
   * A draft has been claimed for sending (`MailStore.claimSend`, inside its transaction): owe the bridge the text, under a repeat key made now and kept with it. A fresh claim drops the note about an earlier refusal.
   * `target` is the chat it goes into or the number it goes to (exactly one).
   */
  protected oweTextsSend(
    messageId: string,
    target: { chatId: string | null; to: string | null },
    by: string,
    picture: PictureFacts | null = null,
  ): void {
    const at = this.now()
    const owed: OwedTextSend = {
      key: crypto.randomUUID(),
      chatId: target.chatId,
      to: target.to,
      by,
      claimedAt: at,
      offeredAt: null,
      ...(picture && { picture: { type: picture.type, size: picture.size, sha256: picture.sha256 } }),
    }
    this.sql.exec(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      `${TEXTS_SEND_OWED_PREFIX}${messageId}`,
      JSON.stringify(owed),
      at,
      by,
    )
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${SEND_FAILED_PREFIX}${messageId}`)
    this.oweBridge('texts')
  }

  /**
   * The texts to offer now, at most `TEXTS_SENDS_PER_WORK`, oldest first. The first offer is stamped and is the only one: a send that was offered is never offered again, so what happens to it is the bridge's outcome or the owner's answer.
   * A row whose draft is gone or no longer waiting is left for the outcome or the owner's answer to clear, and never offered.
   */
  private textsSendsToOffer(takesPictures: boolean): TextsOwed[] {
    const out: TextsOwed[] = []
    for (const r of this.sql
      .exec(
        `SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`,
        ...prefixRange(TEXTS_SEND_OWED_PREFIX),
      )
      .toArray()) {
      if (out.length >= TEXTS_SENDS_PER_WORK) break
      const messageId = text(r.key).slice(TEXTS_SEND_OWED_PREFIX.length)
      const owed = parseOwedTextSend(r.value)
      if (!owed || owed.offeredAt !== null) continue
      // A send that carries a picture is offered only to a bridge that says it sends pictures: an older one would send the words alone. It is not stamped as offered, so it waits its five minutes from its claim and then
      // goes back to being a draft with its picture (`expireUnofferedSends`).
      if (owed.picture !== undefined && !takesPictures) continue
      const draft = this.message(messageId)
      if (draft?.status !== 'sending') continue
      this.sql.exec(
        `UPDATE setting SET value = ?2 WHERE key = ?1`,
        r.key,
        JSON.stringify({ ...owed, offeredAt: this.now() } satisfies OwedTextSend),
      )
      out.push({
        kind: 'send',
        messageId,
        key: owed.key,
        text: draft.body.trim(),
        ...(owed.chatId !== null ? { chatId: owed.chatId } : { to: owed.to as string }),
        ...(owed.picture !== undefined && { picture: { type: owed.picture.type, size: owed.picture.size } }),
      })
    }
    return out
  }

  /**
   * The `picture` call of the bridge's door: the picture of a send the bridge is being offered, and only that. Named by the send's id and the repeat key it was offered under (both of which only a bridge that was offered the
   * send knows), answered only while the send is still owed, carries a picture, was offered, and may still land (`textsSendInFlight`: the picture is fetched inside the send's own bound, so it is never given out after the
   * space would let the owner answer for the send). Anything else is a refusal, and the bridge sends nothing. The bytes themselves are read by the keeper (the bucket is the Durable Object's), which checks the object is the
   * length and the fingerprint recorded here. The same call is unfollowed: it changes nothing.
   */
  textsPictureFor(query: TextsPictureQuery): Result<{ key: string; facts: PictureFacts }> {
    const mailbox = this.textsRow(query.account)
    if (!mailbox.ok) return mailbox
    const refused = fail(409, 'The space is not offering that picture.')
    const owed = this.textsSendOwed(query.messageId)
    if (!owed || owed.key !== query.key || owed.picture === undefined || owed.offeredAt === null) return refused
    if (!this.textsSendInFlight(owed)) return refused
    const draft = this.message(query.messageId)
    if (draft?.status !== 'sending') return refused
    const held = jsonArray<AttachmentInfo>(
      this.sql.exec(`SELECT attachments FROM message WHERE id = ?1`, query.messageId).toArray()[0]?.attachments,
    )[0]
    const key = mediaKey(query.messageId)
    // The row must still name the picture the claim recorded: the object, its fingerprint and its key.
    if (draft.rawKey !== key || held?.tg?.copy !== 'kept' || held.tg.sha256 !== owed.picture.sha256) return refused
    return ok({ key, facts: owed.picture })
  }

  /**
   * A send the bridge was never offered within five minutes of its claim must not go out whenever the bridge comes back, possibly an hour later: it is returned to a draft with a plain note, and its owed row goes.
   * Nothing can have gone out (only the bridge sends, and it was never offered this), so no question is asked of the owner. Run before every read of drafts and every work request.
   */
  protected override expireUnofferedSends(): void {
    super.expireUnofferedSends()
    this.expireUnofferedTextSends()
  }

  protected override unofferedSendLooks(): SettingLook[] {
    return [...super.unofferedSendLooks(), { name: TEXTS_SENDS, look: 'any', prefix: TEXTS_SEND_OWED_PREFIX }]
  }

  protected override expireUnofferedSendsFound(looked: SettingProbe): void {
    super.expireUnofferedSendsFound(looked)
    if (looked.holds(TEXTS_SENDS)) this.expireUnofferedTextSends()
  }

  private expireUnofferedTextSends(): void {
    const now = this.ports.now().getTime()
    for (const r of this.sql
      .exec(`SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2`, ...prefixRange(TEXTS_SEND_OWED_PREFIX))
      .toArray()) {
      const owed = parseOwedTextSend(r.value)
      if (!owed || owed.offeredAt !== null || now - Date.parse(owed.claimedAt) <= TEXTS_SEND_NOT_OFFERED_MS) continue
      const draft = this.message(text(r.key).slice(TEXTS_SEND_OWED_PREFIX.length))
      if (draft?.status !== 'sending') continue
      this.returnTextSendToDraft(draft, owed, TEXTS_SEND_NOT_OFFERED_NOTE, 'the texts bridge was not running')
    }
  }

  /** The texts side's timers beside Telegram's (`expireBridgeTimers`): the files given up on after a week, and the read marks dropped after `TEXTS_READ_OFFER_MS`. The unoffered sends are `expireUnofferedSends`', above. */
  protected override runBridgeTimers(now: Date): void {
    super.runBridgeTimers(now)
    this.expireOwedTextsMedia(now)
    // A mark with no texts mailbox is not a state the store makes; it is still dropped, so such a row could never keep the alarm coming back.
    const mailbox = this.sql.exec(`SELECT id FROM mailbox WHERE kind = 'texts' ORDER BY rowid LIMIT 1`).toArray()[0]
    this.owedTextsReads(mailbox ? text(mailbox.id) : '', now)
  }

  protected override bridgeTimerTimes(): number[] {
    const out = super.bridgeTimerTimes()
    for (const r of this.sql
      .exec(`SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2`, ...prefixRange(TEXTS_SEND_OWED_PREFIX))
      .toArray()) {
      const owed = parseOwedTextSend(r.value)
      if (!owed || owed.offeredAt !== null) continue
      if (this.message(text(r.key).slice(TEXTS_SEND_OWED_PREFIX.length))?.status !== 'sending') continue
      out.push(Date.parse(owed.claimedAt) + TEXTS_SEND_NOT_OFFERED_MS + 1)
    }
    // A read mark is dropped when `TEXTS_READ_OFFER_MS` has passed since it was owed; a row that is no mark at all is dropped at the next run.
    for (const r of this.sql
      .exec(`SELECT value FROM setting WHERE key >= ?1 AND key < ?2`, ...prefixRange(TEXTS_READ_OWED_PREFIX))
      .toArray()) {
      const owed = parseOwedTextsRead(r.value)
      out.push(owed ? Date.parse(owed.at) + TEXTS_READ_OFFER_MS : this.ports.now().getTime())
    }
    const filesOwed =
      this.sql
        .exec(
          `SELECT 1 AS n FROM setting WHERE key >= ?1 AND key < ?2 LIMIT 1`,
          ...prefixRange(TEXTS_MEDIA_OWED_PREFIX),
        )
        .toArray().length > 0
    if (filesOwed) out.push(this.ports.now().getTime() + BRIDGE_FILES_LOOKED_AT_MS)
    return out
  }

  /** The claim undone: a draft again with no instruction on it, the owed row gone, `note` kept on the draft for the person to read, and the audit saying why. */
  private returnTextSendToDraft(draft: MessageRow, owed: OwedTextSend, note: string, auditReason: string): void {
    this.sql.exec(
      `UPDATE message SET status = 'draft', instruction_text = NULL, instruction_where = NULL, instruction_at = NULL WHERE id = ?1 AND status = 'sending'`,
      draft.id,
    )
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_SEND_OWED_PREFIX}${draft.id}`)
    this.sql.exec(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      `${SEND_FAILED_PREFIX}${draft.id}`,
      note,
      this.now(),
      TEXTS_ACTOR,
    )
    if (draft.conversationId) this.touchConversation(draft.conversationId)
    this.audit(owed.by, 'message.send-refused', `message:${draft.id}`, null, { reason: auditReason })
  }

  /** The bridge's answer about a send: the phone took it (`ok`), or refused it for good. True when it settled a claim that was waiting on it. */
  private settleTextsSendOutcome(mailboxId: string, o: Extract<TextsOutcome, { kind: 'send' }>): boolean {
    const owed = this.textsSendOwed(o.messageId)
    // The claim that holds THIS key: a late answer for a send the owner took back and sent again names the old key and settles nothing.
    if (!owed || owed.key !== o.key) return false
    const draft = this.message(o.messageId)
    if (draft?.status !== 'sending') return false
    if (!o.ok) {
      this.returnTextSendToDraft(
        draft,
        owed,
        `The phone would not take this, so nothing was sent. ${textRefusalWords(o.reason)}`,
        `texts: ${o.reason}`,
      )
      return true
    }
    return this.completeTextsSend(mailboxId, draft, owed, { at: o.at, chat: o.chat ?? null, id: null })
  }

  /**
   * The send went out: the claimed draft becomes the sent message, filed as the owner's (or Claude's, on the owner's instruction), read and closed as every message the owner sends from anywhere. For a send to a number
   * with no conversation, the draft joins the conversation the phone opened or found (`found.chat`), made when the space holds none. The arrival key is the phone's own id when the copy in the stream is known (`found.id`), else
   * the provisional key; if the copy is already held, that message IS the sent one: it takes the draft's sender and instruction and the draft goes, so the conversation never shows it twice. False when it could not be filed.
   */
  private completeTextsSend(
    mailboxId: string,
    draft: MessageRow,
    owed: OwedTextSend,
    found: { at: string; chat: TextsChat | null; id: string | null },
  ): boolean {
    let conversationId = draft.conversationId
    let chatId = owed.chatId
    if (conversationId === null) {
      const chat = found.chat
      if (!chat || chat.kind === 'group') return false
      if (this.leftOutIds().includes(chat.id)) {
        // The chat the number opened is one the owner left out: the text went out, and nothing of it is kept here.
        this.sql.exec(`DELETE FROM message WHERE id = ?1 AND status = 'sending'`, draft.id)
        this.releasePicture(draft.rawKey)
        this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_SEND_OWED_PREFIX}${draft.id}`)
        this.audit(owed.by, 'message.send', `message:${draft.id}`, null, { chat: chat.id, filed: false })
        return true
      }
      conversationId = this.textsConversation(mailboxId, chat, found.at).conversationId
      chatId = chat.id
    }
    if (chatId === null) return false
    const key = found.id === null ? `${chatId}:sent:${owed.key}` : `${chatId}:${found.id}`
    const held = this.sql
      .exec(`SELECT id FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2`, mailboxId, key)
      .toArray()[0]
    if (held) {
      this.sql.exec(
        `UPDATE message SET sent_by = ?2, instruction_text = ?3, instruction_where = ?4, instruction_at = ?5
          WHERE id = ?1 AND direction = 'out'`,
        held.id,
        owed.by,
        draft.instruction?.text ?? null,
        draft.instruction?.where ?? null,
        draft.instruction?.at ?? null,
      )
      // A picture the draft carried goes to the copy in the stream, which has not kept a file of its own (its download is dropped, and there is one object, not two); a copy that already kept its own object keeps it, and the
      // draft's is deleted with the draft.
      if (owed.picture !== undefined) this.givePictureToTextsCopy(draft, text(held.id))
      this.sql.exec(`DELETE FROM message WHERE id = ?1 AND status = 'sending'`, draft.id)
      this.releasePicture(draft.rawKey)
    } else {
      // A picture with no words under it reads as the phone's own copy of one does.
      const words = owed.picture !== undefined && draft.body.trim() === '' ? PICTURE_ALONE : draft.body.trim()
      this.sql.exec(
        `UPDATE message SET status = 'sent', conversation_id = ?8, mailbox_id = ?2, arrival_key = ?3, body = ?9, from_header = ?4, to_header = '', sender_date = ?5,
                snippet = ?6, sent_at = ?5, sent_by = ?7, read_at = ?5, read_by = ?7, closed_at = ?5, closed_by = ?7
          WHERE id = ?1 AND status = 'sending'`,
        draft.id,
        mailboxId,
        key,
        this.owner.mailName,
        found.at,
        collapse(words).slice(0, SNIPPET_CHARS),
        owed.by,
        conversationId,
        words,
      )
    }
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_SEND_OWED_PREFIX}${draft.id}`)
    this.touchConversation(conversationId)
    // Which picture went out on the owner's word is kept with the send (its fingerprint; the sent message's own file entry holds it too).
    this.audit(owed.by, 'message.send', `message:${draft.id}`, null, {
      chat: chatId,
      ...(owed.picture !== undefined && { picture: owed.picture.sha256 }),
    })
    return true
  }

  /**
   * The phone's copy of a sent picture that arrived in a push first takes the draft's picture (its key and its kept entry, with the true length and the fingerprint), unless it has already kept an object of its own. Either way
   * its own owed download is dropped: there is one object, and no second download.
   */
  private givePictureToTextsCopy(draft: MessageRow, heldId: string): void {
    const copy = this.sql.exec(`SELECT raw_key FROM message WHERE id = ?1`, heldId).toArray()[0]
    if (!copy || draft.rawKey === undefined) return
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_MEDIA_OWED_PREFIX}${heldId}`)
    if (textOrNull(copy.raw_key) !== null) return
    this.sql.exec(
      `UPDATE message SET attachments = ?2, raw_key = ?3, updated_at = ?4, updated_by = ?5 WHERE id = ?1`,
      heldId,
      JSON.stringify(draft.attachments),
      draft.rawKey,
      this.now(),
      TEXTS_ACTOR,
    )
  }

  /**
   * The phone's copy of a text the space sent has arrived in a push and a message with its own id is held now: if a draft of the owner's is waiting as `sending` for exactly this, it IS that send, and it is settled
   * (the draft goes, the copy is the message). Matched by the repeat key the copy carries; failing that, by the same words in the same chat when the send was offered and may still land (`textsSendInFlight`) and
   * was claimed no more than a clock's skew after the copy is stamped. A send never offered is NOT settled by a phone message (nothing has tried to send it).
   */
  private adoptTextsSendCopy(mailboxId: string, chat: TextsChat, m: TextsMessage): void {
    for (const r of this.sql
      .exec(
        `SELECT key, value FROM setting WHERE key >= ?1 AND key < ?2 ORDER BY updated_at, key`,
        ...prefixRange(TEXTS_SEND_OWED_PREFIX),
      )
      .toArray()) {
      const owed = parseOwedTextSend(r.value)
      const draft = owed ? this.message(text(r.key).slice(TEXTS_SEND_OWED_PREFIX.length)) : null
      if (!owed || !draft || draft.status !== 'sending') continue
      const byKey = m.key !== undefined && m.key === owed.key
      if (!byKey && !this.sameSendByWords(owed, draft.body.trim(), chat, m)) continue
      this.completeTextsSend(mailboxId, draft, owed, { at: m.at, chat, id: m.id })
      return
    }
  }

  /**
   * Whether a phone message with no key is the send waiting in `owed`, by what it says: the same chat (or the number's), the send may still land, the same words exactly and the same kind of message, claimed no more than a
   * clock's skew after the copy is stamped. A send that carries a picture is settled by a picture with its words (never the phone's own label for one), a send of words by a message with no file. A picture with NO words is
   * never settled from the stream: the only words its copy has are the label, which any picture he sent from his phone in that chat meanwhile also has, so it waits for the key or the bridge's outcome.
   */
  private sameSendByWords(owed: OwedTextSend, words: string, chat: TextsChat, m: TextsMessage): boolean {
    const sameChat = owed.chatId !== null ? owed.chatId === chat.id : owed.to !== null && owed.to === chat.address
    if (!sameChat || !this.textsSendInFlight(owed)) return false
    if (owed.picture !== undefined) {
      const shownPicture = m.file?.kind === 'photo' || m.file?.kind === 'image'
      if (words === '' || !shownPicture || m.text !== words) return false
    } else if (m.file !== undefined || words !== m.text) return false
    return Date.parse(m.at) >= Date.parse(owed.claimedAt) - SEND_CLOCK_SKEW_MS
  }

  /**
   * The copy of a send that was already filed under its provisional key arrives with the phone's own id: that message takes it (and the phone's time), and nothing is stored. Matched by the repeat key the copy carries; failing
   * that, by the same words in the same chat, filed as sent in the last ten minutes. A copy that carries a file matches only a picture sent with words under it, and one without a file only a send of words (a picture
   * with no words is never matched by its label: any picture he sent from his phone meanwhile reads the same). True when a message took it.
   */
  private givePhoneId(mailboxId: string, m: TextsMessage, key: string): boolean {
    const prefix = `${m.chatId}:sent:`
    let found: Record<string, unknown> | undefined
    if (m.key !== undefined) {
      found = this.sql
        .exec(`SELECT id FROM message WHERE mailbox_id = ?1 AND arrival_key = ?2`, mailboxId, `${prefix}${m.key}`)
        .toArray()[0]
    }
    if (!found) {
      found = this.sql
        .exec(
          `SELECT id FROM message WHERE mailbox_id = ?1 AND direction = 'out' AND substr(arrival_key, 1, length(?2)) = ?2 AND body = ?3 AND sender_date >= ?4 AND sender_date <= ?5
              AND ((?6 = 1 AND attachments != '[]' AND body != ?7) OR (?6 = 0 AND attachments = '[]')) ORDER BY rowid LIMIT 1`,
          mailboxId,
          prefix,
          m.text,
          new Date(Date.parse(m.at) - 10 * 60_000).toISOString(),
          new Date(Date.parse(m.at) + 10 * 60_000).toISOString(),
          m.file === undefined ? 0 : 1,
          PICTURE_ALONE,
        )
        .toArray()[0]
    }
    if (!found) return false
    this.sql.exec(
      `UPDATE message SET arrival_key = ?2, sender_date = ?3, sent_at = ?3, updated_at = ?4, updated_by = ?5 WHERE id = ?1`,
      found.id,
      key,
      m.at,
      this.now(),
      TEXTS_ACTOR,
    )
    return true
  }

  /** The conversation the space holds for a number, or null: the one text chat whose other side is that number. */
  private textConversationOfNumber(to: string): string | null {
    const r = this.sql
      .exec(
        `SELECT c.id AS id FROM conversation c JOIN participant p ON p.conversation_id = c.id JOIN identity i ON i.id = p.identity_id
          WHERE c.text_chat_id IS NOT NULL AND i.kind = 'sms' AND i.address = ?1 ORDER BY c.rowid LIMIT 1`,
        to,
      )
      .toArray()[0]
    return r ? text(r.id) : null
  }

  /**
   * Whether the phone's own copy of this claimed draft is held: a message of the owner's, in the same chat, with exactly its words, sent after the draft was claimed. Used only to refuse "it did not go out" when the
   * copy is already here. A picture with no words reads as the phone's own copy of one does (`[Photo]`) and its copy must carry a file, so a picture that did go out is never answered "did not go out" and sent twice.
   */
  protected textsHoldsCopyOf(draft: { id: string; conversationId: string | null; body: string }): boolean {
    const owed = this.textsSendOwed(draft.id)
    if (!owed) return false
    const conversationId = draft.conversationId ?? (owed.to === null ? null : this.textConversationOfNumber(owed.to))
    if (conversationId === null) return false
    const words = draft.body.trim()
    const picture = owed.picture !== undefined
    return (
      this.sql
        .exec(
          `SELECT 1 FROM message WHERE conversation_id = ?1 AND direction = 'out' AND status = 'sent' AND arrival_key IS NOT NULL
              AND body = ?2 AND coalesce(sent_at, created_at) >= ?3 AND id != ?4 AND (?5 = 0 OR attachments != '[]')`,
          conversationId,
          picture && words === '' ? PICTURE_ALONE : words,
          new Date(Date.parse(owed.claimedAt) - SEND_CLOCK_SKEW_MS).toISOString(),
          draft.id,
          picture ? 1 : 0,
        )
        .toArray()[0] !== undefined
    )
  }

  /** The owner has said how a send that stayed unknown went: the owed row goes, so nothing is offered again. */
  protected clearTextsSend(messageId: string): void {
    this.sql.exec(`DELETE FROM setting WHERE key = ?1`, `${TEXTS_SEND_OWED_PREFIX}${messageId}`)
  }

  /** The texts mailbox, as the script shows it: at most one. Counts come from the same facts as the queue's. */
  textsMailboxes(): TextsMailboxStatus[] {
    return this.sql
      .exec(`SELECT * FROM mailbox WHERE kind = 'texts' ORDER BY rowid`)
      .toArray()
      .map((r) => this.textsStatusOf(r))
  }

  private textsStatusOf(r: Record<string, unknown>): TextsMailboxStatus {
    const id = text(r.id)
    const held = this.mailboxHolds(id)
    const open = this.mailboxOpen(id, 'left out')
    const checkedInAt = textOrNull(r.checked_in_at)
    const reportedState = textOrNull(r.bridge_state) as TextsState | null
    const stale = checkedInAt === null || this.ports.now().getTime() - Date.parse(checkedInAt) > NOT_CHECKED_IN_AFTER_MS
    // A signed-out bridge has stopped asking by design, so it is told as signed out and not as silent.
    const state: TextsMailboxStatus['state'] =
      reportedState === 'signed-out' ? 'signed-out' : stale ? 'not-checked-in' : (reportedState ?? 'live')
    const reasons: string[] = []
    if (state === 'signed-out') {
      reasons.push(textsLoginEnded(this.owner.name))
    } else if (state === 'not-checked-in') {
      reasons.push(
        checkedInAt === null
          ? 'The texts bridge has not checked in yet.'
          : `The texts bridge has not checked in since ${checkedInAt}.`,
      )
    }
    const since = this.sql.exec(`SELECT value FROM setting WHERE key = ?1`, PHONE_SINCE_KEY).toArray()[0]
    return {
      id,
      kind: 'texts',
      address: text(r.address),
      name: text(r.display_name),
      createdAt: text(r.connected_at),
      state,
      reported: reportedState === null ? null : { state: reportedState, at: text(r.bridge_state_at) },
      phoneSince: reportedState === 'phone-not-answering' && since ? text(since.value) : null,
      checkedInAt,
      lastPushAt: textOrNull(r.last_push_at),
      lastError: textOrNull(r.last_error),
      lastErrorAt: textOrNull(r.last_error_at),
      leftOut: this.leftOutIds().length,
      fillsOwed: Number(
        this.sql
          .exec(`SELECT count(*) AS n FROM setting WHERE key >= ?1 AND key < ?2`, ...prefixRange(FILL_PREFIX))
          .one().n,
      ),
      messages: held.messages,
      conversations: held.conversations,
      open: open.open,
      unreadOpen: open.unreadOpen,
      health: { amber: reasons.length > 0, reasons },
    }
  }
}
