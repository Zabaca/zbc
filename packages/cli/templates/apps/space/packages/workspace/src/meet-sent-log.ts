// What meet adds to the reads door's sent log (the space's ADR 0027, and ADR 0002 of the workspace beside it): one row for every message sent from the space into a connected chat that the chat's service has taken, in the same shape as
// the inbox's rows and with the same nothing in it: no text, no address, no name, no id of a person or of a conversation. The row is read from the send's own record (`chat_sends`), which the space keeps for the settling of a
// send; nothing is added to the store for it.
//
// A ROW is a send the space KNOWS went out: the bridge answered that the service has it (`sent`), or the person said it did (`went`). A send that did not go, one still waiting and one whose outcome nobody confirmed are not in it,
// as an unconfirmed Cloudflare send is not in the inbox's. Its `id` is the send's own number plus `MEET_SENT_LOG_ID_BASE`, so that it never meets an id of the inbox's audit; `at` is when the space learned it went.

/** Added to a chat send's number to make its id in the sent log: far above any audit number the inbox will reach, so the two lists of ids never meet. */
export const MEET_SENT_LOG_ID_BASE = 2 ** 40

/** The channel a send into a connected chat is, in the log. */
export const MEET_SENT_LOG_CHANNEL = 'chat'

export interface MeetSentLogEntry {
  id: number
  /** ISO, UTC. */
  at: string
  channel: typeof MEET_SENT_LOG_CHANNEL
  /** A send into a chat is never set for a later time. */
  scheduled: false
  /** Not told: a reply in a room others wrote is not the opening of a chat. */
  firstInChat: null
}

export interface MeetSentLogPage {
  /** Oldest first. */
  sends: MeetSentLogEntry[]
  more: boolean
}

export interface MeetSentLogQuery {
  /** ISO time: only sends at or after it. Null reads from the first. */
  since: string | null
  limit: number
}
