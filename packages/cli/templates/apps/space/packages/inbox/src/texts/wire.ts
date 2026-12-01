/**
 * What the texts bridge and the inbox say to each other: the one contract, owned by the inbox. The bridge (a program of the install's own, on a machine of its own, paired with the
 * owner's phone) restates it in its own language and a test of the install's holds the two to one parser. Zero dependencies and no I/O, so a Worker bundles it and the bridge's tests drive it.
 * The prose version, with an example of every call, is `docs/texts-bridge-wire.md`.
 *
 * ── THE CALLS ─────────────────────────────────────────────────────────────
 * The bridge's door serves five calls of JSON, and since decision 39 two that carry a file, and nothing else (src/texts/app.ts), each a POST to `/api/<name>` under the door's path:
 *
 *   push      messages the phone told the bridge of (live) or the bridge read out of the phone's history (a first fill, a catch-up, a Bring back), with the chats they are in
 *   events    edits, deletions (counted, never applied) and read marks the phone told the bridge of
 *   work      what the bridge is owed: the chats left out, the newest message held per chat on request, the reads the space asks for and the texts the owner sent. It is also the heartbeat: the space
 *             stamps "checked in" from it at most once a minute
 *   outcomes  what became of the work it was owed (the read of a chat brought back, a text the phone took or refused), so the space stops offering it
 *   status    what the bridge says of itself: live, catching up, the phone not answering since a time, signed out, or another browser took the session
 *   media     (decision 39) one file the space asked for (an `owed` item of kind `media`): the file's bytes, at most `textsFileMax(kind)`; the body carries a Content-Length and the query names the account, the chat and the message
 *   picture   (decision 39) the one picture of a send the bridge is being offered: bytes out, the only call that gives a file out
 *
 * Sends are a kind of work (`owed` items of kind `send`, reported back as `send` outcomes), asked for with the capability flag `sends` on the work request. Files are asked for with `media` (the bridge copies a message's
 * photo, voice note, picture or video, and reads a chat again for the files of messages the space stored before) and a send that carries a picture is offered only with `pictures`. A read mark to the phone (decision 40) is
 * asked for with `reads`. A flag this space does not know is ignored, so a newer bridge on an older space (or the reverse) is harmless: an older space answers none of the file work and an older bridge says
 * neither flag. Items of a kind a bridge does not know it ignores and never reports.
 *
 * ── A READ MARK IS AN OUTWARD SIGNAL ──────────────────────────────────────
 * Marking a chat read on the owner's phone is seen by the other side (a person with read receipts sees "Read"), so the space owes one only when the OWNER opens that conversation in the space (their own mark-read through
 * the space), never for a mirror, a catch-up, a push, Claude's script or a person of the install other than the owner. What is owed is exact: the newest incoming message that read stamped (`upTo`, the phone's own message id
 * as the wire spells it), never the newest message the chat has. The phone's own read state comes the other way, as an `events` read mark and the `read` of a pushed message, and a read mark that came from the phone is never
 * sent back. A mark is offered for `TEXTS_READ_OFFER_MS` and then dropped, whether or not a bridge asked: a phone that clears a whole conversation could otherwise clear messages the owner has not seen, hours later.
 *
 * ── A SEND IS OFFERED ONCE ────────────────────────────────────────────────
 * The space offers a send to the bridge by the first work request that carries `sends: true` after the owner pressed Send (or Claude sent a stored draft on the owner's recorded instruction), and NEVER AGAIN:
 * whether Google stores a text sent twice under one repeat key once is not proven, so a send that was offered and has no answer is shown as "check your phone" and is never repeated. `key` is the repeat key,
 * made once with the claim; the bridge gives it to the phone as the message's own temporary id, and the phone's copy of the sent text carries it back (`TextsMessage.key`), which is how the space tells
 * its own send from a text the owner typed on the phone.
 *
 * ── A MESSAGE IS UNTRUSTED INPUT ──────────────────────────────────────────
 * Every string here is something a stranger wrote or a phone's contact list says. The parser bounds every size, checks every shape and keeps only the fields below (a field it does not
 * know is dropped, not refused, so a bridge may send more than the space reads yet). Nothing is interpreted. NOTHING IS KEPT OUT FOR ITS KIND: a business sender's text and a sign-in
 * code are carried like any other (the owner chose it), and a chat the owner left out is refused by the store, not here.
 */

/** How long a stranger's chat is read back when it is brought back to the space, and for the first fill: thirty days. */
export const TEXTS_FILL_DAYS = 30

/**
 * The most one text may carry: 4,000 characters, a bound of ours. The phone splits a long SMS by itself and an RCS message takes more, so nothing is cut by the phone below this; the inbox refuses a longer send
 * before it is claimed, so a send the bridge is offered is always one it may make.
 */
export const TEXTS_SEND_MAX = 4_000

/**
 * The most words a picture may go out with: 1,024 characters, a bound of ours (the same as the page's for a Telegram caption). Whether the phone takes words under a picture in every chat is a hand-test question (a caption
 * is reported rejected in some RCS chats); the phone's refusal is certain and puts the draft back, so nothing is lost by trying. The words alone stay at `TEXTS_SEND_MAX`.
 */
export const TEXTS_CAPTION_MAX = 1_024

/** The most a picture the owner sends may weigh: 10 MB, the same number as Telegram's (`TELEGRAM_PICTURE_MAX_BYTES`), written here as its own constant: the send checks use this one for a text and Telegram's for Telegram. */
export const TEXTS_PICTURE_MAX_BYTES = 10 * 1024 * 1024

/**
 * HOW LONG A SEND MAY STILL BE GOING OUT, in one place (the bridge and the inbox both read it). A send is offered once. The bridge makes the sends it is offered one after another and gives each
 * `TEXTS_SEND_TIMEOUT_MS` (its chat's lookup included) to be answered, and it BEGINS NONE later than `TEXTS_SEND_BEGIN_WITHIN_MS` after it received the offer: a send that waited longer behind slow ones is refused
 * (`TOO_LATE`, nothing was sent), so no number of sends claimed while the phone is slow can push one past the bound below. At most `TEXTS_SENDS_PER_WORK` are offered by one work request.
 * Until `TEXTS_SEND_IN_FLIGHT_MS` after its offer (the time to begin, the time to answer, and a minute for the offer to reach the bridge) the send may still land and is shown as sending; after that its outcome is unknown
 * ("check your phone") and only the owner settles it.
 * A send never offered within `TEXTS_SEND_NOT_OFFERED_MS` of its claim (the bridge is down, or is one that cannot send) goes back to being a draft with a plain note: nothing can have gone out.
 */
export const TEXTS_SEND_TIMEOUT_MS = 60_000
export const TEXTS_SEND_BEGIN_WITHIN_MS = 4 * 60_000
export const TEXTS_SENDS_PER_WORK = 5
export const TEXTS_SEND_NOT_OFFERED_MS = 5 * 60_000
export const TEXTS_SEND_IN_FLIGHT_MS = TEXTS_SEND_BEGIN_WITHIN_MS + TEXTS_SEND_TIMEOUT_MS + 60_000

/**
 * A send that carries a picture has two more steps before the one request that sends it, each given its own bound by the bridge: getting the picture from the space (`picture`) and putting it up to Google. The send's own
 * `TEXTS_SEND_TIMEOUT_MS` then starts, so a picture's send may still land `2 * TEXTS_PICTURE_STEP_TIMEOUT_MS` later than a text's: `TEXTS_PICTURE_IN_FLIGHT_MS` is its in-flight bound, and the only send it changes.
 * (A picture that cannot be fetched or put up is certain: nothing was sent, and the bridge says so.)
 */
export const TEXTS_PICTURE_STEP_TIMEOUT_MS = 60_000
export const TEXTS_PICTURE_IN_FLIGHT_MS = TEXTS_SEND_IN_FLIGHT_MS + 2 * TEXTS_PICTURE_STEP_TIMEOUT_MS

/**
 * How long a read mark the owner's opening of a chat owed is offered to the bridge: two minutes. After that it is dropped (audited), whether or not a bridge asked for it. The phone's read state is the conversation's, not one
 * message's, so a mark that went out late (the bridge was down, the phone was off) could clear on the phone texts that arrived since and that the owner has not seen. The bridge itself marks only what it finds
 * still unread and still ending at `upTo`, so this bound is the second lock, and the one that holds when the bridge's own check cannot be made.
 */
export const TEXTS_READ_OFFER_MS = 2 * 60_000

/** A send's repeat key: a UUID, as the phone's own app makes its temporary message ids. Lower case. */
export const TEXTS_SEND_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The most a photo, a voice note or a picture sent as a file may weigh to be copied, and the most a video may: 10 MB and 50 MB, the limits the owner set for Telegram's files and for texts' alike. The same numbers as
 * `telegramFileMax` on purpose, written here so the bridge restates one contract. Business senders' files are copied too, within the same limits.
 */
export const TEXTS_SMALL_FILE_MAX_BYTES = 10 * 1024 * 1024
export const TEXTS_VIDEO_MAX_BYTES = 50 * 1024 * 1024
/** What a file of a kind the inbox copies may weigh. */
export const textsFileMax = (kind: TextsCopiedKind): number =>
  kind === 'video' ? TEXTS_VIDEO_MAX_BYTES : TEXTS_SMALL_FILE_MAX_BYTES

/**
 * What a message's file is, from the message alone, before any download. A `photo` is a jpeg, png, webp or gif; a `voice` is audio (a voice note, or any audio file); a `video` is a video; an `image` is a picture the inbox saves
 * and does not draw (heic, heif); and `file` is anything else (a contact card, a document). The first four are copied within their limits (`isCopiedKind`); a `file` is named with its size and left on the phone. The bridge tells the kind from the type
 * the phone declares, and the inbox tells what a file really is from its first bytes, so neither trusts the other.
 */
export const TEXTS_FILE_KINDS = ['photo', 'voice', 'video', 'image', 'file'] as const
export type TextsFileKind = (typeof TEXTS_FILE_KINDS)[number]
/** The kinds that are copied: everything but a plain `file`. */
export const TEXTS_COPIED_KINDS = ['photo', 'voice', 'video', 'image'] as const
export type TextsCopiedKind = (typeof TEXTS_COPIED_KINDS)[number]
export const isCopiedKind = (kind: string): kind is TextsCopiedKind =>
  (TEXTS_COPIED_KINDS as readonly string[]).includes(kind)

/**
 * What the bridge knows of a message's file before any download: its kind, its size and type as the phone declared them (hints: the inbox trusts neither, the bytes decide what a file is) and, for audio and video, its
 * length in seconds when the phone says. Never a file name: a name is a stranger's text. A message with several files carries the first that is copied (else the first); the rest are named in its words by their labels and are not copied.
 */
export interface TextsFile {
  kind: TextsFileKind
  size?: number
  mime?: string
  seconds?: number
}

/**
 * What kind of chat this is, as the bridge tells it from what the phone gives. `person` is a chat with one number (E.164); `short-code` a shortcode (3 to 8 digits); `named-sender` a sender that
 * has a name instead of a number (an alphanumeric sender id); `business` a business chat (an RCS business's verified sender); `group` a chat with several people. Every kind but `person` and
 * `group` is an automated sender: the inbox files it under Bulk. A business that texts from an ordinary phone number cannot be told from a person and is a `person`.
 */
export const TEXTS_CHAT_KINDS = ['person', 'short-code', 'named-sender', 'business', 'group'] as const
export type TextsChatKind = (typeof TEXTS_CHAT_KINDS)[number]

/** The kinds of chat that are an automated sender (filed under Bulk, never joined to a person). */
export const isAutomatedKind = (kind: TextsChatKind): boolean =>
  kind === 'short-code' || kind === 'named-sender' || kind === 'business'

/** Someone who wrote in a group, or the other side of a chat as a message names them. `address` is an E.164 number when the phone knows one; `name` is as the phone names them (may be empty). */
export interface TextsSender {
  address?: string
  name: string
}

/**
 * What the bridge knows of a chat a message is in.
 *
 * `id` is the bridge's own chat id, stable for the chat's life (the phone's conversation id), and the key the inbox finds the conversation by. `name` is the name the phone gives the chat
 * (a contact's name, else the number as the phone shows it, else the sender's name); it may be empty. `address` is the other side's identity, by kind: a `person`'s E.164 number
 * (`+` and 7 to 15 digits, the first not 0), a `short-code`'s digits, a `named-sender`'s name as the phone has it, a `business` chat's id; absent for a `group`. The inbox never joins a person by name:
 * the number is the join.
 */
export interface TextsChat {
  id: string
  kind: TextsChatKind
  name: string
  address?: string
  /** A group's members other than the owner, when the phone lists them (at most `LIMITS.members`). The inbox names a group by them when the phone gives it no name; who wrote a message is the message's `sender`, not this. */
  members?: TextsSender[]
}

export interface TextsMessage {
  chatId: string
  /** The phone's own id for the message, stable and unique in its chat. With the chat's id it is the message's key: a push repeated after a timeout stores one message. */
  id: string
  /** When the message was sent or received (ISO). */
  at: string
  /** The owner's own text (sent from their phone or from another of their devices). */
  out: boolean
  /** The text, or a short bracketed label for a message that has none or carries only a file (`[Photo]`, `[Voice note]`, `[Video]`, `[File]`, `[Contact]`, `[Location]`). Plain text. */
  text: string
  /** Whether the owner has read it on the phone. An `out` message is read. Used as the state the message is filed in (a fill carries the phone's state, a live text is normally unread). */
  read: boolean
  /**
   * Who wrote it, when it is somebody else. For a message in a group: the sender, whose number (`address`, when the phone knows it) is who the message is filed under, the same person as their one-to-one chat; a message with
   * no number is filed under the group itself. In a chat with one other side the inbox takes the sender from the chat and ignores this.
   */
  sender?: TextsSender
  /**
   * On the owner's own text only: the temporary id the phone gives its copy of a message it was asked to send, which for a send the space offered is that send's `key`. It lets the inbox recognise the copy of
   * its own send (and give the draft the phone's id) instead of storing a second message. A text typed on the phone carries one too, which names no send and is ignored. Left out when the phone gives none.
   */
  key?: string
  /** The file the message carries (its first copied one), when it carries one. The space decides from this whether the bridge is asked for the bytes. */
  file?: TextsFile
}

export interface TextsPush {
  account: { id: string }
  /**
   * `mirror` means HISTORY ONLY: the messages were read from the phone's history for the first fill or for a Bring back. Each is filed with the read state it carries and is filed closed on a conversation the
   * owner closed, so it never reopens one. Anything that may be news is pushed WITHOUT `mirror`, a catch-up of a gap in the live stream included: those texts are filed as they arrive (unread, open) and a text from
   * the other side reopens a closed conversation.
   */
  mirror?: boolean
  chats: TextsChat[]
  messages: TextsMessage[]
  /**
   * Chats whose last 30 days the bridge has now read again for their FILES: a message the space stored before it knew the message had a file (decisions 36 to 38 carried only a bracketed label) is given the file's entry when
   * it is pushed again with one. Stored in the same write as the messages, as a marker per chat, and the chat is never asked for again, so it is read once for this. A chat with nothing to give is marked too.
   */
  mediaRead?: string[]
}

export interface TextsEdit {
  chatId: string
  id: string
  text: string
  /** When it was edited (ISO). */
  at: string
}

export interface TextsDeletion {
  chatId: string
  ids: string[]
  /** When the bridge heard of it (ISO). */
  at: string
}

/** The owner read a chat on the phone: every incoming message of the chat sent at or before `upTo` is read. It is never sent back to the phone and never marks anything unread. */
export interface TextsRead {
  chatId: string
  upTo: string
  /** When the bridge heard of it (ISO). */
  at: string
}

export interface TextsEvents {
  account: { id: string }
  edits: TextsEdit[]
  deletions: TextsDeletion[]
  reads?: TextsRead[]
}

export interface TextsWorkRequest {
  account: { id: string }
  /** Also answer the newest message held in every chat (what a reconnect's catch-up starts from). */
  newest?: boolean
  /** The bridge sends texts. Without it no send is ever offered (and one claimed meanwhile goes back to being a draft after five minutes). */
  sends?: boolean
  /** The bridge copies files (decision 39): the space offers the files it wants and the chats to read again for the files of messages it stored before. Without it nothing of the kind is offered. */
  media?: boolean
  /** The bridge sends one picture with a text (decision 39): a send that carries a picture is offered only to a bridge that says so (an older one would send the words alone). */
  pictures?: boolean
  /** The bridge marks a chat read on the phone (decision 40): the read marks the owner's opening of a chat owes are offered only to a bridge that says so. Without it nothing of the kind is offered and what was owed is dropped after `TEXTS_READ_OFFER_MS`. */
  reads?: boolean
}

/**
 * One thing the space owes the bridge. A `fill` is the Bring back of a chat that was left out: the bridge reads that chat's last `days` days from the phone and pushes them as a `mirror` (history only), then
 * reports the outcome. It is offered by every work request until an outcome (or a push that read it) settles it.
 *
 * A `send` is a text the owner pressed Send on (or Claude sent from a stored draft on the owner's recorded instruction, under their switch): `text` is the draft's words byte for byte, plain text, at most
 * `TEXTS_SEND_MAX`; `key` is the repeat key made once with the claim; `messageId` is the draft's id, which the outcome names. It goes either into a chat the phone has (`chatId`, the bridge's own id of a
 * one-to-one chat or a group) or to a number (`to`, E.164) the phone may never have texted, where the bridge asks the phone to open the conversation (or to find the one it has) and sends into it; exactly one of the two
 * is present. Only a bridge whose work request says `sends: true` is offered one, once, and never again; one that carries a `picture` only a bridge that also says `pictures: true`.
 *
 * A `read` is a read mark (decision 40): the owner opened this chat in the space and saw everything up to the message `upTo` (the phone's own id for it, as the wire spells it), so the phone is told to mark the chat read, as their
 * own opening of it would. It is offered, only to a bridge that says `reads`, by every work request until an outcome settles it or `TEXTS_READ_OFFER_MS` has passed, and never for anything but the owner's own opening.
 *
 * A `media` is a file the space wants the bytes of: the bridge downloads exactly that message's file, if it is within `textsFileMax(mediaKind)`, and uploads it on the door's `media` call. It is offered by every work request until the
 * upload (or an outcome) settles it, and only to a bridge that says `media: true`.
 */
export type TextsOwed =
  | { kind: 'fill'; chatId: string; days: number }
  | {
      kind: 'send'
      messageId: string
      key: string
      text: string
      chatId?: string
      to?: string
      /** Only on a send that goes out with a picture: its type and length. The bytes are fetched on the door's `picture` call. */
      picture?: TextsPictureFacts
    }
  | { kind: 'media'; chatId: string; id: string; mediaKind: TextsCopiedKind }
  | { kind: 'read'; chatId: string; upTo: string }

/** What a send's picture is, as the work offer names it: its type and its length. Only a PNG or a JPEG goes out (told by the first bytes, `sniffPicture`). */
export interface TextsPictureFacts {
  type: 'image/png' | 'image/jpeg'
  size: number
}

/** The newest message the inbox holds of a chat: its id and its time, which is what the catch-up compares the phone's own listing against (ids are not ordered). */
export interface TextsNewest {
  id: string
  at: string
}

export interface TextsWork {
  /** The chats the owner left out, by the bridge's chat id: nothing of these is pushed, on any path (the fill, the catch-up, the live stream). Every work request answers the whole list. */
  leftOut: string[]
  /** The newest message held per chat id, only when asked for. */
  newest?: Record<string, TextsNewest>
  /** What the space owes the bridge, oldest first, at most `LIMITS.owedPerWork` at once. */
  owed: TextsOwed[]
  /** Only to a bridge that says `media`: chats to read again, 30 days, for the FILES of messages the space stored before it knew they had one (`TextsPush.mediaRead`), a few at a time, the most recently active first. */
  mediaRead?: string[]
}

/**
 * What became of one thing the bridge was owed. A fill that was read and pushed is `ok: true`; one the phone would not give carries the short answer (a code, never a message's text). Only the fill
 * of a chat that is owed settles; any other outcome is counted as unknown and changes nothing. A refusal is not the end of it: the space keeps the fill and offers it again after a pause.
 *
 * A send the phone took is `ok: true` with `at` (when, ISO) and, for a send to a number, `chat`: the conversation the phone opened or found, described as a push describes a chat. The bridge does not know the phone's
 * own id for the message then; the space files the draft as sent under a provisional key and gives it the phone's id when the phone's copy arrives in a push (matched by `key`). A send refused for good is
 * `ok: false` with the short answer, and is reported ONLY when the bridge is certain nothing was sent: a send the phone may still make (no answer, the phone not answering) is NOT reported and is never offered
 * again; the owner is told to check their phone. An outcome names the `key` the send was offered under, and only the claim that holds that very key settles.
 *
 * A read mark is `ok: true` once the phone was told (or already had the chat read, so nothing was sent), and `ok: false` with a short code when the bridge is certain it marked nothing (`NEWER_MESSAGE`: the phone holds
 * a message newer than `upTo` that the owner was not shown, so it left the chat as it was; `UNKNOWN_CHAT`, `LEFT_OUT`, `ID_NOT_KNOWN`, `PHONE_REFUSED`, `TOO_LATE`: the bridge was first offered it more than a minute before it could begin, so it is not made after the space has dropped it). A mark the bridge could not tell the end of (the phone did not answer)
 * is not reported: it is offered again until `TEXTS_READ_OFFER_MS` has passed. Only the mark that still holds that very `upTo` settles; a newer mark replaced it otherwise and is still offered.
 */
export type TextsOutcome =
  | { kind: 'fill'; chatId: string; ok: true }
  | { kind: 'fill'; chatId: string; ok: false; reason: string }
  | { kind: 'send'; messageId: string; key: string; ok: true; at: string; chat?: TextsChat }
  | { kind: 'send'; messageId: string; key: string; ok: false; reason: string }
  | { kind: 'media'; chatId: string; id: string; ok: false; reason: TextsMediaRefusal }
  | { kind: 'read'; chatId: string; upTo: string; ok: true }
  | { kind: 'read'; chatId: string; upTo: string; ok: false; reason: string }

/**
 * Why a file the space asked for will never be copied: it was bigger than the limit once downloaded (`too-large`), the phone no longer has the message or its file (`gone`), or the bridge tried and could not (`failed`).
 * A file that was copied is not an outcome: its upload on the `media` call settles it.
 */
export const TEXTS_MEDIA_REFUSALS = ['too-large', 'gone', 'failed'] as const
export type TextsMediaRefusal = (typeof TEXTS_MEDIA_REFUSALS)[number]

/** What the `media` call answers: the file is kept, at this many bytes. */
export interface MediaResult {
  kept: true
  size: number
}

/** What the `media` call names, in its query: the account, the chat and the message whose file the body is. */
export interface TextsMediaQuery {
  account: string
  chatId: string
  id: string
}

/** What the `picture` call names, in its query: the account, the send (the `messageId` the work offer gave) and the repeat key it was offered under. */
export interface TextsPictureQuery {
  account: string
  messageId: string
  key: string
}

export interface TextsOutcomes {
  account: { id: string }
  outcomes: TextsOutcome[]
}

export interface OutcomesResult {
  /** Outcomes that settled something owed. */
  settled: number
  /** Outcomes that named nothing owed (already settled, or never owed). */
  unknown: number
}

/**
 * What the bridge says of itself. `live`: connected, nothing missing. `catching-up`: connected, reading what it missed. `phone-not-answering`: the library's own phone status says the phone is off or not
 * reachable (`since` says when, ISO). `signed-out`: Google ended the bridge's sign-in; only the owner can sign in again (`reason` is the short answer). `session-taken`: another browser took the
 * Messages for web session and the bridge is waiting to take it back.
 */
export const TEXTS_STATES = ['live', 'catching-up', 'phone-not-answering', 'signed-out', 'session-taken'] as const
export type TextsState = (typeof TEXTS_STATES)[number]

export interface TextsStatusReport {
  account: { id: string }
  state: TextsState
  /** For `phone-not-answering`, when the phone stopped answering (ISO); required there. */
  since?: string
  /** For `signed-out`, a short code for why. Never a message's text. */
  reason?: string
}

export interface PushResult {
  /** Messages stored by this push. */
  stored: number
  /** Messages the inbox already held (a push repeated after a timeout). */
  repeated: number
  /** Messages of chats the owner left out: not stored. */
  leftOut: number
  /** Messages of a group chat that were refused. Always 0 from a space that carries groups; an older one refused every group message here and counted it, so a bridge that sends groups can say so. */
  groups: number
  /** Messages that named a chat the push did not describe: not stored. */
  skipped: number
  /** The chat ids this push named that are left out, so a bridge that missed the list learns it from the answer. */
  leftOutChats: string[]
}

export interface EventsResult {
  edited: number
  /** Deletions heard and ignored: deleting a text on the phone changes nothing in the inbox, which keeps its own copy. */
  ignored: number
  /** Messages stamped read by this call's read marks. */
  read: number
  /** Edits and read marks that named a message or chat the inbox does not hold (older than the first fill, never carried, or left out). */
  unknown: number
}

// ─── the parser ────────────────────────────────────────────────────────

/** Bounds on a call, so one request can never be the whole store. A fill is sent in batches under these. */
export const LIMITS = {
  messagesPerPush: 500,
  chatsPerPush: 200,
  text: 20_000,
  name: 200,
  members: 256,
  eventsPerCall: 500,
  idsPerDeletion: 100,
  owedPerWork: 50,
  /** At most this many files are asked for in one work request, newest first. */
  mediaPerWork: 10,
  /** At most this many chats are asked to be read again for their files in one work request. */
  mediaReadPerWork: 5,
  outcomesPerCall: 100,
  /** The most chats that may be left out at once: what the work request answers in full every time. */
  leftOut: 1_000,
  body: 2_000_000,
} as const

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const bad = <T>(error: string): Parsed<T> => ({ ok: false, error })

const isIso = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(v) &&
  !Number.isNaN(Date.parse(v))

/** An ISO time as the one spelling the store compares (UTC, milliseconds). */
export const iso = (v: string): string => new Date(v).toISOString()

/** An id of the bridge's own (the account, a chat, a message): letters, digits and `. _ = ~ -`, never a colon, so `<chat id>:<message id>` is one unambiguous key. */
export const TEXTS_ID = /^[A-Za-z0-9._=~-]{1,100}$/
const isId = (v: unknown): v is string => typeof v === 'string' && TEXTS_ID.test(v)
/** A number in E.164: a plus, then 7 to 15 digits, the first not zero. THE ONE PLACE its spelling is written. */
export const E164 = /^\+[1-9][0-9]{6,14}$/
/** A short code: 3 to 8 digits, no plus. */
export const SHORT_CODE = /^[0-9]{3,8}$/
/** Text with no control character (a name or an address a stranger or a phone made). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the check that refuses them.
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/

// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the mending of them.
const CONTROL_RUN = /[\u0000-\u001f\u007f]+/g

function account(v: unknown): Parsed<{ id: string }> {
  if (!isObj(v) || !isId(v.id))
    return bad('account.id: the bridge’s own id for the paired phone (letters, digits and . _ = ~ -)')
  return { ok: true, value: { id: v.id } }
}

/**
 * A name as the phone gives it (a chat's or a sender's). A name is a label and never an identity, so a bad one is mended and not refused: a refused push would hold the whole batch up behind it. Control characters
 * become spaces, the white space is collapsed and the name is cut at `LIMITS.name` characters. Only something that is not text at all is refused.
 */
function nameOf(v: unknown, where: string): Parsed<string> {
  if (typeof v !== 'string') return bad(`${where}: text`)
  return { ok: true, value: v.replace(CONTROL_RUN, ' ').replace(/ {2,}/g, ' ').trim().slice(0, LIMITS.name) }
}

function sender(v: unknown, where: string): Parsed<TextsSender> {
  if (!isObj(v)) return bad(`${where}: an object`)
  const name = nameOf(v.name ?? '', `${where}.name`)
  if (!name.ok) return name
  if (v.address !== undefined && !(typeof v.address === 'string' && E164.test(v.address)))
    return bad(`${where}.address: an E.164 number such as +15555550123`)
  return { ok: true, value: { ...(v.address !== undefined && { address: v.address as string }), name: name.value } }
}

/** The address of a chat that is not a group, by its kind. */
function addressOf(kind: TextsChatKind, v: unknown, where: string): Parsed<string> {
  if (typeof v !== 'string') return bad(`${where}.address: the other side's identity, as text`)
  if (kind === 'person')
    return E164.test(v) ? { ok: true, value: v } : bad(`${where}.address: an E.164 number such as +15555550123`)
  if (kind === 'short-code')
    return SHORT_CODE.test(v) ? { ok: true, value: v } : bad(`${where}.address: a short code of 3 to 8 digits`)
  if (v.length < 1 || v.length > 100 || !NO_CONTROL.test(v))
    return bad(`${where}.address: the sender's name or the business chat's id, 1 to 100 characters`)
  return { ok: true, value: v }
}

function chat(v: unknown, where: string): Parsed<TextsChat> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (!isId(v.id)) return bad(`${where}.id: the bridge’s chat id`)
  if (typeof v.kind !== 'string' || !(TEXTS_CHAT_KINDS as readonly string[]).includes(v.kind))
    return bad(`${where}.kind: ${TEXTS_CHAT_KINDS.map((k) => `"${k}"`).join(', ')}`)
  const kind = v.kind as TextsChatKind
  const name = nameOf(v.name ?? '', `${where}.name`)
  if (!name.ok) return name
  if (kind === 'group') {
    if (v.address !== undefined) return bad(`${where}.address: a group has no address`)
    let members: TextsSender[] | undefined
    if (v.members !== undefined) {
      if (!Array.isArray(v.members) || v.members.length > LIMITS.members)
        return bad(`${where}.members: a list of at most ${LIMITS.members}`)
      members = []
      for (const [i, m] of v.members.entries()) {
        const parsed = sender(m, `${where}.members[${i}]`)
        if (!parsed.ok) return parsed
        members.push(parsed.value)
      }
    }
    return { ok: true, value: { id: v.id, kind, name: name.value, ...(members && { members }) } }
  }
  if (v.members !== undefined) return bad(`${where}.members: only a group has members`)
  const address = addressOf(kind, v.address, where)
  if (!address.ok) return address
  return { ok: true, value: { id: v.id, kind, name: name.value, address: address.value } }
}

/** A file's size as a declared number: a whole number of bytes, at most a terabyte (a 64-bit length is not needed to say "far too large"). */
const FILE_SIZE_MAX = 2 ** 40
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

function fileOf(v: unknown, where: string): Parsed<TextsFile> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (typeof v.kind !== 'string' || !(TEXTS_FILE_KINDS as readonly string[]).includes(v.kind))
    return bad(`${where}.kind: ${TEXTS_FILE_KINDS.map((k) => `"${k}"`).join(', ')}`)
  if (v.size !== undefined && !(isInt(v.size) && v.size >= 0 && v.size <= FILE_SIZE_MAX))
    return bad(`${where}.size: a whole number of bytes`)
  if (
    v.mime !== undefined &&
    (typeof v.mime !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,80}$/.test(v.mime))
  )
    return bad(`${where}.mime: a media type`)
  if (v.seconds !== undefined && !(isInt(v.seconds) && v.seconds >= 0 && v.seconds <= 86_400 * 7))
    return bad(`${where}.seconds: a whole number of seconds`)
  return {
    ok: true,
    value: {
      kind: v.kind as TextsFileKind,
      ...(v.size !== undefined && { size: v.size as number }),
      ...(v.mime !== undefined && { mime: (v.mime as string).toLowerCase() }),
      ...(v.seconds !== undefined && { seconds: v.seconds as number }),
    },
  }
}

function message(v: unknown, where: string): Parsed<TextsMessage> {
  if (!isObj(v)) return bad(`${where}: an object`)
  if (!isId(v.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
  if (!isId(v.id)) return bad(`${where}.id: the phone's own message id (letters, digits and . _ = ~ -)`)
  if (!isIso(v.at)) return bad(`${where}.at: an ISO time`)
  if (typeof v.out !== 'boolean') return bad(`${where}.out: true or false`)
  if (typeof v.text !== 'string' || v.text.length > LIMITS.text)
    return bad(`${where}.text: text, at most ${LIMITS.text} characters`)
  if (typeof v.read !== 'boolean') return bad(`${where}.read: true or false`)
  let who: TextsSender | undefined
  if (v.sender !== undefined) {
    const parsed = sender(v.sender, `${where}.sender`)
    if (!parsed.ok) return parsed
    who = parsed.value
  }
  // A key that is not a key's shape is dropped, not refused: a refused push would hold the whole batch up behind a label.
  const key = v.out && typeof v.key === 'string' && TEXTS_SEND_KEY.test(v.key) ? v.key : undefined
  let file: TextsFile | undefined
  if (v.file !== undefined) {
    const parsed = fileOf(v.file, `${where}.file`)
    if (!parsed.ok) return parsed
    file = parsed.value
  }
  return {
    ok: true,
    value: {
      chatId: v.chatId,
      id: v.id,
      at: iso(v.at),
      out: v.out,
      text: v.text,
      read: v.out || v.read,
      ...(who && !v.out && { sender: who }),
      ...(key !== undefined && { key }),
      ...(file && { file }),
    },
  }
}

/** Every item of a list through one parser, or the first problem. */
function each<T>(list: unknown[], name: string, parse: (item: unknown, where: string) => Parsed<T>): Parsed<T[]> {
  const out: T[] = []
  for (const [i, item] of list.entries()) {
    const parsed = parse(item, `${name}[${i}]`)
    if (!parsed.ok) return parsed
    out.push(parsed.value)
  }
  return { ok: true, value: out }
}

export function parsePush(raw: unknown): Parsed<TextsPush> {
  if (!isObj(raw)) return bad('Expected a JSON object body.')
  const acct = account(raw.account)
  if (!acct.ok) return acct
  if (raw.mirror !== undefined && typeof raw.mirror !== 'boolean') return bad('mirror: true or false')
  if (!Array.isArray(raw.chats) || raw.chats.length > LIMITS.chatsPerPush)
    return bad(`chats: a list of at most ${LIMITS.chatsPerPush}`)
  if (!Array.isArray(raw.messages) || raw.messages.length > LIMITS.messagesPerPush)
    return bad(`messages: a list of at most ${LIMITS.messagesPerPush}`)
  const chats = each(raw.chats, 'chats', chat)
  if (!chats.ok) return chats
  const messages = each(raw.messages, 'messages', message)
  if (!messages.ok) return messages
  let mediaRead: string[] | undefined
  if (raw.mediaRead !== undefined) {
    if (!Array.isArray(raw.mediaRead) || raw.mediaRead.length > LIMITS.chatsPerPush || !raw.mediaRead.every(isId))
      return bad(`mediaRead: a list of at most ${LIMITS.chatsPerPush} chat ids`)
    mediaRead = raw.mediaRead as string[]
  }
  return {
    ok: true,
    value: {
      account: acct.value,
      ...(raw.mirror === true && { mirror: true }),
      chats: chats.value,
      messages: messages.value,
      ...(mediaRead && mediaRead.length > 0 && { mediaRead }),
    },
  }
}

function edit(e: unknown, where: string): Parsed<TextsEdit> {
  if (!isObj(e)) return bad(`${where}: an object`)
  if (!isId(e.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
  if (!isId(e.id)) return bad(`${where}.id: the phone's own message id`)
  if (typeof e.text !== 'string' || e.text.length > LIMITS.text)
    return bad(`${where}.text: text, at most ${LIMITS.text} characters`)
  if (!isIso(e.at)) return bad(`${where}.at: an ISO time`)
  return { ok: true, value: { chatId: e.chatId, id: e.id, text: e.text, at: iso(e.at) } }
}

function deletion(d: unknown, where: string): Parsed<TextsDeletion> {
  if (!isObj(d)) return bad(`${where}: an object`)
  if (!isId(d.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
  if (!Array.isArray(d.ids) || d.ids.length === 0 || d.ids.length > LIMITS.idsPerDeletion || !d.ids.every(isId)) {
    return bad(`${where}.ids: a list of 1 to ${LIMITS.idsPerDeletion} message ids`)
  }
  if (!isIso(d.at)) return bad(`${where}.at: an ISO time`)
  return { ok: true, value: { chatId: d.chatId, ids: d.ids as string[], at: iso(d.at) } }
}

function readMark(r: unknown, where: string): Parsed<TextsRead> {
  if (!isObj(r)) return bad(`${where}: an object`)
  if (!isId(r.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
  if (!isIso(r.upTo)) return bad(`${where}.upTo: an ISO time`)
  if (!isIso(r.at)) return bad(`${where}.at: an ISO time`)
  return { ok: true, value: { chatId: r.chatId, upTo: iso(r.upTo), at: iso(r.at) } }
}

export function parseEvents(raw: unknown): Parsed<TextsEvents> {
  if (!isObj(raw)) return bad('Expected a JSON object body.')
  const acct = account(raw.account)
  if (!acct.ok) return acct
  if (!Array.isArray(raw.edits) || raw.edits.length > LIMITS.eventsPerCall)
    return bad(`edits: a list of at most ${LIMITS.eventsPerCall}`)
  if (!Array.isArray(raw.deletions) || raw.deletions.length > LIMITS.eventsPerCall)
    return bad(`deletions: a list of at most ${LIMITS.eventsPerCall}`)
  const edits = each(raw.edits, 'edits', edit)
  if (!edits.ok) return edits
  const deletions = each(raw.deletions, 'deletions', deletion)
  if (!deletions.ok) return deletions
  if (raw.reads !== undefined && (!Array.isArray(raw.reads) || raw.reads.length > LIMITS.eventsPerCall))
    return bad(`reads: a list of at most ${LIMITS.eventsPerCall}`)
  const reads = raw.reads === undefined ? undefined : each(raw.reads as unknown[], 'reads', readMark)
  if (reads && !reads.ok) return reads
  return {
    ok: true,
    value: {
      account: acct.value,
      edits: edits.value,
      deletions: deletions.value,
      ...(reads && reads.value.length > 0 && { reads: reads.value }),
    },
  }
}

export function parseWorkRequest(raw: unknown): Parsed<TextsWorkRequest> {
  if (!isObj(raw)) return bad('Expected a JSON object body.')
  const acct = account(raw.account)
  if (!acct.ok) return acct
  for (const flag of ['newest', 'sends', 'media', 'pictures', 'reads'] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') return bad(`${flag}: true or false`)
  }
  return {
    ok: true,
    value: {
      account: acct.value,
      ...(raw.newest === true && { newest: true }),
      ...(raw.sends === true && { sends: true }),
      ...(raw.media === true && { media: true }),
      ...(raw.pictures === true && { pictures: true }),
      ...(raw.reads === true && { reads: true }),
    },
  }
}

/** The short answer a phone or the library gave: plain characters, never a message's text. */
const REASON = /^[A-Za-z0-9_ ().:-]{1,120}$/

/** An id the inbox made for a message: letters, digits and dashes, as every id of its own. */
const isMessageId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v)

function sendOutcome(o: Obj, where: string): Parsed<TextsOutcome> {
  if (!isMessageId(o.messageId)) return bad(`${where}.messageId: the id of the draft the space offered`)
  if (typeof o.key !== 'string' || !TEXTS_SEND_KEY.test(o.key))
    return bad(`${where}.key: the repeat key the send was offered under`)
  if (o.ok === true) {
    if (!isIso(o.at)) return bad(`${where}.at: when the phone took it (ISO)`)
    let described: TextsChat | undefined
    if (o.chat !== undefined) {
      const parsed = chat(o.chat, `${where}.chat`)
      if (!parsed.ok) return parsed
      described = parsed.value
    }
    return {
      ok: true,
      value: {
        kind: 'send',
        messageId: o.messageId,
        key: o.key,
        ok: true,
        at: iso(o.at),
        ...(described && { chat: described }),
      },
    }
  }
  if (o.ok !== false) return bad(`${where}.ok: true or false`)
  if (typeof o.reason !== 'string' || !REASON.test(o.reason))
    return bad(`${where}.reason: the short answer, at most 120 plain characters`)
  return { ok: true, value: { kind: 'send', messageId: o.messageId, key: o.key, ok: false, reason: o.reason } }
}

function outcome(o: unknown, where: string): Parsed<TextsOutcome> {
  if (!isObj(o)) return bad(`${where}: an object`)
  if (o.kind === 'send') return sendOutcome(o, where)
  if (o.kind === 'media') {
    if (!isId(o.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
    if (!isId(o.id)) return bad(`${where}.id: the phone's own message id`)
    if (o.ok !== false) return bad(`${where}.ok: false (a file that was copied is settled by its upload)`)
    if (typeof o.reason !== 'string' || !(TEXTS_MEDIA_REFUSALS as readonly string[]).includes(o.reason))
      return bad(`${where}.reason: ${TEXTS_MEDIA_REFUSALS.map((r) => `"${r}"`).join(', ')}`)
    return {
      ok: true,
      value: { kind: 'media', chatId: o.chatId, id: o.id, ok: false, reason: o.reason as TextsMediaRefusal },
    }
  }
  if (o.kind === 'read') {
    if (!isId(o.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
    if (!isId(o.upTo)) return bad(`${where}.upTo: the phone's own message id the read mark was offered for`)
    if (o.ok === true) return { ok: true, value: { kind: 'read', chatId: o.chatId, upTo: o.upTo, ok: true } }
    if (o.ok !== false) return bad(`${where}.ok: true or false`)
    if (typeof o.reason !== 'string' || !REASON.test(o.reason))
      return bad(`${where}.reason: the short answer, at most 120 plain characters`)
    return { ok: true, value: { kind: 'read', chatId: o.chatId, upTo: o.upTo, ok: false, reason: o.reason } }
  }
  if (o.kind !== 'fill') return bad(`${where}.kind: "fill", "send", "media" or "read"`)
  if (!isId(o.chatId)) return bad(`${where}.chatId: the bridge’s chat id`)
  if (o.ok === true) return { ok: true, value: { kind: 'fill', chatId: o.chatId, ok: true } }
  if (o.ok !== false) return bad(`${where}.ok: true or false`)
  if (typeof o.reason !== 'string' || !REASON.test(o.reason))
    return bad(`${where}.reason: the short answer, at most 120 plain characters`)
  return { ok: true, value: { kind: 'fill', chatId: o.chatId, ok: false, reason: o.reason } }
}

export function parseOutcomes(raw: unknown): Parsed<TextsOutcomes> {
  if (!isObj(raw)) return bad('Expected a JSON object body.')
  const acct = account(raw.account)
  if (!acct.ok) return acct
  if (!Array.isArray(raw.outcomes) || raw.outcomes.length > LIMITS.outcomesPerCall)
    return bad(`outcomes: a list of at most ${LIMITS.outcomesPerCall}`)
  const outcomes = each(raw.outcomes, 'outcomes', outcome)
  if (!outcomes.ok) return outcomes
  return { ok: true, value: { account: acct.value, outcomes: outcomes.value } }
}

export function parseStatus(raw: unknown): Parsed<TextsStatusReport> {
  if (!isObj(raw)) return bad('Expected a JSON object body.')
  const acct = account(raw.account)
  if (!acct.ok) return acct
  if (typeof raw.state !== 'string' || !(TEXTS_STATES as readonly string[]).includes(raw.state))
    return bad(`state: ${TEXTS_STATES.map((s) => `"${s}"`).join(', ')}`)
  const state = raw.state as TextsState
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || !REASON.test(raw.reason)))
    return bad('reason: a short answer, at most 120 plain characters')
  if (raw.since !== undefined && !isIso(raw.since)) return bad('since: an ISO time')
  if (state === 'phone-not-answering' && raw.since === undefined)
    return bad('since: required when the phone is not answering (an ISO time)')
  return {
    ok: true,
    value: {
      account: acct.value,
      state,
      ...(state === 'phone-not-answering' && typeof raw.since === 'string' && { since: iso(raw.since) }),
      ...(typeof raw.reason === 'string' && { reason: raw.reason }),
    },
  }
}

/** The `media` call's query: `?account=<id>&chat=<chat id>&id=<message id>`, each checked as the shape it is. */
export function parseMediaQuery(q: {
  account?: string | undefined
  chat?: string | undefined
  id?: string | undefined
}): Parsed<TextsMediaQuery> {
  if (!isId(q.account)) return bad('account: the bridge’s own id for the paired phone (letters, digits and . _ = ~ -)')
  if (!isId(q.chat)) return bad('chat: the bridge’s chat id')
  if (!isId(q.id)) return bad('id: the phone’s own message id')
  return { ok: true, value: { account: q.account, chatId: q.chat, id: q.id } }
}

/** The `picture` call's query: `?account=<id>&message=<the offered messageId>&key=<the offered key>`, each checked as the shape it is. */
export function parsePictureQuery(q: {
  account?: string | undefined
  message?: string | undefined
  key?: string | undefined
}): Parsed<TextsPictureQuery> {
  if (!isId(q.account)) return bad('account: the bridge’s own id for the paired phone (letters, digits and . _ = ~ -)')
  if (!isMessageId(q.message)) return bad('message: the id of the send the space offered')
  if (typeof q.key !== 'string' || !TEXTS_SEND_KEY.test(q.key))
    return bad('key: the repeat key the send was offered under')
  return { ok: true, value: { account: q.account, messageId: q.message, key: q.key } }
}
