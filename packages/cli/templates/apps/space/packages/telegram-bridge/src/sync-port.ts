/**
 * The second adapter surface: the reads that become pushes. Kept apart from `TelegramPort` (port.ts) so the connection loop and its fake stay small; the same
 * adapter (`gramjs.ts`) implements both. Everything is already mapped to plain data here (no GramJS class, no BigInt), and a message carries its text and nothing of the library.
 *
 * Groups and channels: a chat's id is the wire's (a `-` first for a group or a channel, `-100` for a supergroup or a channel, which has a position of its own), a group
 * message names its sender, and a supergroup's or channel's own difference is a read of its own (`channelChanges`).
 *
 * ⚠️ The service chat and Saved Messages come out of these reads like any other chat: the exclusion is NOT here but in `sync.ts`, at the one place everything goes out through,
 * so a fake that yields them proves the test and a future read cannot bypass it.
 */
import type { TelegramMedia, TelegramPerson, TelegramSender } from '../../inbox/src/telegram/wire'
import type { Position } from './port'

/** A chat as the dialog list gives it. `other` is a chat the bridge cannot describe (a group or channel the answer did not include, a user it has no person for): it is left out. */
export interface PortChat {
  id: string
  kind: 'user' | 'bot' | 'group' | 'channel' | 'other'
  /** The other person of a one-to-one chat. Absent otherwise. */
  person?: TelegramPerson
  /** The title of a group or channel. */
  title?: string
  /** Which kind of peer the library asks about it by: a user, a basic group, or a channel (a supergroup too). */
  peer: 'user' | 'chat' | 'channel'
  /** What the adapter needs to ask about this chat again (the library's access hash). Never sent anywhere. */
  accessHash: string
  /** A supergroup's or channel's own position now (the dialog's pts); absent for every other chat. */
  pts?: number
  muted: boolean
  /** In Telegram's archive folder. */
  archived: boolean
  /** The newest message of the other person that the owner has read. */
  readInboxMaxId: number
  topMessageId: number
  /** When the top message was sent (ISO), or null when the dialog list did not carry it. */
  topMessageAt: string | null
}

export interface PortMessage {
  chatId: string
  /** Of the chat, as the message names it. `other` when it cannot say (a channel message that came without its channel): the dialog list decides. */
  kind: 'user' | 'bot' | 'group' | 'channel' | 'other'
  id: number
  at: string
  out: boolean
  /** The text, or a bracketed label for a message that has none ("[Photo]"). */
  text: string
  editedAt?: string
  /** The other person when the update carried them (a live message), so a chat the bridge has not listed yet can still be filed. */
  person?: TelegramPerson
  /** In a group, who wrote it (when it is not the owner); only the id when the update did not describe the user. */
  sender?: TelegramSender
  /** In a group, Telegram marks it as mentioning the owner. */
  mentionsMe?: boolean
  /** In a group, the id of the message it answers. */
  replyTo?: number
  /** The file the message carries, as far as the message itself says. The bytes are fetched later, only when the space asks for them (`SyncPort.fetchMedia`). */
  media?: TelegramMedia
}

export interface PortEdit {
  chatId: string
  id: number
  text: string
  at: string
}

export interface PortDeletion {
  /** Absent for a chat with a person or a basic group: Telegram names the ids and no chat there. */
  chatId?: string
  ids: number[]
  at: string
}

/** the owner read a chat on another device: Telegram's `readInboxMaxId` moved up to `upTo`. */
export interface PortRead {
  chatId: string
  upTo: number
  at: string
}

/** What the account's difference said, mapped. */
export interface Changes {
  /** `empty`: nothing since. `changes`: everything since, in one answer. `slice`: more to ask for from `next`. `too-long`: the gap is too long, read the chats instead. */
  kind: 'empty' | 'changes' | 'slice' | 'too-long'
  messages: PortMessage[]
  edits: PortEdit[]
  deletions: PortDeletion[]
  /** Read marks. Absent when there were none. */
  reads?: PortRead[]
  next?: Position
}

/** What one supergroup's or channel's difference said, mapped: as `Changes`, with the channel's own position (its pts) in place of the account's. */
export interface ChannelChanges {
  kind: 'empty' | 'changes' | 'slice' | 'too-long'
  messages: PortMessage[]
  edits: PortEdit[]
  deletions: PortDeletion[]
  reads?: PortRead[]
  /** The channel's position once these are stored; for a `slice`, where to ask for more from. */
  next?: number
}

/**
 * One live update, mapped. `pts` is the message-box position AFTER the update, null when the update carries none, and `ptsCount` is how many positions it took (so the update before it
 * ended at `pts - ptsCount`: an update that does not follow on from the last one means a missed update in between). `box` names the supergroup or channel the position belongs to (its
 * wire id); absent, it is the account's. A `pts` change is an update of the same box that only moves the position (a message the bridge leaves out, a read mark): processed in order, it
 * keeps the stored position close behind without ever passing a message that is not stored yet. `date` is the update's own time in Unix seconds, for the position's date.
 */
export type Change =
  | { type: 'message'; message: PortMessage; pts: number | null; ptsCount: number | null; date: number; box?: string }
  | { type: 'edit'; edit: PortEdit; pts: number | null; ptsCount: number | null; date: number; box?: string }
  | { type: 'delete'; deletion: PortDeletion; pts: number | null; ptsCount: number | null; date: number; box?: string }
  | { type: 'read'; read: PortRead; pts: number | null; ptsCount: number | null; date: number; box?: string }
  | { type: 'pts'; pts: number; ptsCount: number | null; date: number; box?: string }
  /**
   * Live updates can no longer be trusted to be complete: Telegram said so (`updatesTooLong`) or the connection dropped and came back, and GramJS does not fill such a hole itself.
   * The sync stops moving the stored position from live updates and catches up from it. With a `box` the hole is in that one supergroup or channel.
   */
  | { type: 'gap'; reason: 'updates too long' | 'reconnect' | 'unreadable update'; box?: string }

/**
 * What Telegram answered a send with: the id it gave the message, when it took it (ISO), and the position the send took (the account's, or a supergroup's or channel's own, named by `box`), which
 * Telegram does not announce to the session that asked, so the sync puts it into its live line itself, as it does for a read mark.
 */
export interface SentMessage {
  id: number
  at: string
  pts: number | null
  ptsCount: number | null
  box?: string
}

/** A picture uploaded to Telegram, by the library's own handle for it: opaque here, and good for `sendPhoto` only. */
export interface UploadedPicture {
  readonly uploaded: true
}

/** What fetching one message's file came to. `gone`: Telegram no longer has the message, or it has no file of that kind any more. `too-large`: the file is over the limit given. */
export type MediaFetch = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'gone' | 'too-large' }

export interface SyncPort {
  /** Every chat in the dialog list, the archive folder included. */
  chats(): Promise<PortChat[]>
  /** The messages of one chat sent since `since` (ISO) and after message `minId`, oldest first, at most `max`. */
  history(chat: PortChat, o: { minId: number; since: string; max: number }): Promise<PortMessage[]>
  /** `updates.getDifference` from a stored position, with the content mapped. */
  changes(since: Position): Promise<Changes>
  /** `updates.getChannelDifference` for one supergroup or channel from its own stored position, with the content mapped. */
  channelChanges(chat: PortChat, since: number): Promise<ChannelChanges>
  /**
   * Tell Telegram the chat is read up to message `upTo`, as the owner's phone does: `messages.ReadHistory` for a person or a basic group, `channels.ReadHistory` for a supergroup or a
   * channel. Exactly up to `upTo`, never further; the caller takes `upTo` from what the space says the owner was shown.
   */
  markRead(chat: PortChat, upTo: number): Promise<{ pts: number; ptsCount: number } | null>
  /**
   * Send `text` to the chat as the owner, plain text and byte for byte (no entities, no formatting, no reply-to), under `randomId`: Telegram's own repeat key, made by the space when the draft was
   * claimed and sent here with it, so a send sent again after its answer was lost is stored once. The caller (the sync) holds every lock; this is only the call. Throws when Telegram refuses or does not
   * answer, and when its answer cannot be read: the caller then reports nothing, and the space offers the same send again.
   */
  sendMessage(chat: PortChat, text: string, randomId: string): Promise<SentMessage>
  /**
   * Upload a picture to Telegram's servers: the parts of a file, visible to no one until a send names them. Called once per picture send, only after the picture's type and size are checked by its own bytes, and
   * bounded by the caller: GramJS retries a part by itself when the connection drops, with no end of its own, so a bound that expires ends the PROCESS (`SendUnanswered`), not just this call. Throws when Telegram refuses or does
   * not answer. The handle it returns is only good for `sendPhoto`.
   */
  uploadPicture(bytes: Uint8Array): Promise<UploadedPicture>
  /**
   * Send an uploaded picture as a Telegram PHOTO (not a file) to the chat as the owner: `caption` as plain words (empty for none; no entities, formatting or reply-to), under `randomId`, Telegram's repeat key, exactly as `sendMessage`
   * is. The caller (the sync) holds every lock. Throws when Telegram refuses or does not answer, and when its answer cannot be read.
   */
  sendPhoto(chat: PortChat, picture: UploadedPicture, caption: string, randomId: string): Promise<SentMessage>
  /**
   * Download the file of message `id` in `chat`: a read, the only new call this slice makes to Telegram. The message is read again first (so nothing stale is held), and the file is fetched only if it is a copied kind (a photo,
   * a voice note, a picture sent as a file or a video), whatever its size is declared to be, and never past `max` bytes: a file that turns out larger is `too-large` and is not returned. Throws when Telegram does not answer or refuses for a reason that may pass.
   */
  fetchMedia(chat: PortChat, id: number, max: number): Promise<MediaFetch>
  /**
   * The one-to-one chat with a person the bridge has SEEN (on a dialog, a message, a group's sender: anything Telegram described to it since it started), by their user id, as a chat it can write to: their access hash is
   * known, so no lookup of anyone is made. Null for anyone it has not seen. This is how the first message to someone the owner shares only a group with is sent (the space's `open` send); it never searches, resolves a
   * username or imports a contact.
   */
  knownUser(userId: string): PortChat | null
  /** Called for each live update the bridge cares about, in the order Telegram gave them. */
  onChange(listener: (change: Change) => void): void
}
