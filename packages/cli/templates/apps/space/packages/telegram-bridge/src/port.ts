/**
 * The bridge's one adapter over Telegram. Everything the bridge does with
 * Telegram goes through this interface, so the loop in `bridge.ts` is tested
 * against a fake and the real client (`gramjs.ts`) is the only file that
 * imports the library.
 *
 * The connection asks for little: connect, say whether the login still works,
 * report the account offline, ask Telegram for its position, and hear that
 * updates arrive. Nothing here carries a message's text; an update is reported
 * as its kind only, because nothing of a message is written where the bridge runs.
 */

/** Telegram's position for the account (`updates.getState`): the cursor a catch-up starts from. */
export interface Position {
  pts: number
  qts: number
  date: number
  seq: number
}

/** A channel or supergroup the account's difference mentioned. It has a position of its own (the account's does not cover it). */
export interface ChannelRef {
  id: string
  accessHash: string
  /** The channel position to ask from, taken from the updates that mentioned it; absent when none carried one. */
  pts?: number
}

/** What `updates.getChannelDifference` said for one channel, as counts. */
export interface ChannelDifferenceSummary {
  kind: 'empty' | 'difference' | 'too-long'
  newMessages: number
  otherUpdates: number
}

/** What `updates.getDifference` said, as counts. No text, no names. */
export interface DifferenceSummary {
  /** `empty`: nothing happened since. `difference`: everything since, in one answer. `slice`: more to ask for. `too-long`: the gap is too long, read the chats instead. */
  kind: 'empty' | 'difference' | 'slice' | 'too-long'
  newMessages: number
  /** Edits, deletions, read marks and every other update in the answer. */
  otherUpdates: number
  /** The kinds (class names) of the updates in the answer, counted. Shows whether edits, deletions, read marks and channel updates ride in the account's difference. */
  kinds: Record<string, number>
  /** Channels and supergroups the answer mentioned: each needs a position and a catch-up of its own. */
  channels: ChannelRef[]
  next?: Position
}

/** Telegram answered that the saved login is no longer valid (ended in Devices, expired, or used in two places at once). */
export class LoginEndedError extends Error {
  constructor(readonly reason: string) {
    super(`Telegram ended the saved login (${reason})`)
  }
}

export interface TelegramPort {
  connect(): Promise<void>
  /** The signed-in account's user id, as a string. Also what tells Telegram this client wants updates. */
  me(): Promise<{ id: string }>
  /** Tell Telegram this client is offline, so the bridge never shows the owner as online. */
  reportOffline(): Promise<void>
  /**
   * Telegram's position. Doubles as the proof that the saved login works and as the ping: a request that
   * Telegram answers. Throws `LoginEndedError` only when Telegram says the login is no longer valid; any
   * other failure is thrown as it is and means "try again", never "signed out". (GramJS's own
   * `isUserAuthorized` turns every error into "not authorized", so it is not used.)
   */
  state(): Promise<Position>
  difference(since: Position): Promise<DifferenceSummary>
  /** The probe's per-channel catch-up (`updates.getChannelDifference`). */
  channelDifference(channel: ChannelRef): Promise<ChannelDifferenceSummary>
  /** Called with the update's kind (its class name) each time Telegram pushes one. */
  onUpdate(listener: (kind: string) => void): void
  disconnect(): Promise<void>
}

/** The only extra things the one-off probe may do: send a text twice with one key, and send a picture the same way. */
export interface ProbePort extends TelegramPort {
  /** Sends `text` to the account's own Saved Messages with the given random id (a decimal string for a 64-bit number); returns Telegram's message id. */
  sendToSavedMessages(text: string, randomId: string): Promise<{ messageId: number }>
  /**
   * Uploads a picture and sends it as a photo to the account's own Saved Messages (the probe's: what Telegram does with a repeat under one key, a caption at the limit and one past it, a very tall screenshot), with `caption`
   * as its words ('' for none) under the given random id; returns Telegram's message id. Throws what Telegram answers (its code is the finding).
   */
  sendPictureToSavedMessages(bytes: Uint8Array, caption: string, randomId: string): Promise<{ messageId: number }>
}
