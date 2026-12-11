// What meet answers Claude's door: the owner's Claude reads Meet and the connected chats, leaves drafts in a connected chat, and sends one on the owner's instruction (the space's ADR 0027, meet's ADR 0013).
//
// A SECOND FACE, held apart from `MeetForSpace` on purpose. That face takes the person the space's one sign-in check named; this one takes NOBODY, because the only person it ever acts for is the install's owner, whom
// its implementation names itself (`install.owner()`), so there is no argument that could say another person. Claude's door is the owner's own (its token is the owner's Claude, ADR 0002 of the company layer): nothing
// here is a way for any other assistant, person or token to read anyone's messages, and none is built for a second assistant identity (that is a question the owner has not answered).
//
// WHAT CLAUDE MAY SEE is what the owner may see, no more: the direct messages the owner is in, the channels they belong to and the connected rooms of the chats that listen as them. A Private room of the owner's is read as
// they read it; another person's is "not found", as it is to the owner. WHAT CLAUDE MAY WRITE is a draft, in a connected chat that listens as the owner, which the owner sees above the composer and sends, changes or discards;
// and, on the owner's instruction, the send of a draft of its own, through the claim the owner's press goes through (the same checks, the same once-only offer to the bridge). The instruction and the owner's switch are the inbox's
// to require and record BEFORE this face is asked (the inbox's router, as for the calendar); this face receives only the time the owner said it, so that a draft changed by anyone but Claude after it is refused.
//
// Every method answers a `SpaceReply` and none reads a message as a request: the words of a message are data. Nothing here sends mail, marks anything read or changes a conversation.

import type { SpaceReply } from './asking'
import type { MeetChatDraft, MeetChatDraftChange, MeetHistory, MeetOverview, MeetPosted, MeetSearch, MeetSearchQuery } from './meet-for-space'

/** A draft Claude leaves: the words, in a connected conversation, optionally answering one thread (its first message's id). */
export interface MeetClaudeDraftMake {
  conversationId: number
  threadId?: number | null
  text: string
}

/**
 * Claude sends a draft of its own: the revision it read, the newest message id it read in the room (or in the thread the draft answers; `through`), and when the owner said to (milliseconds since the epoch, as the inbox read it
 * from the instruction). Meet refuses a send over a message Claude did not read, or one said after the owner spoke.
 */
export interface MeetClaudeDraftSend {
  draftId: number
  revision: number
  through: number
  instructedAt: number
}

/**
 * What Claude's watch is told of Meet and the connected chats, one item per change worth a session's attention (the space's ADR 0027): ids, times and nothing of what was said.
 *   message      a new message from someone else in a room the owner is in
 *   mention      a new message from someone else that mentions the owner (@ and their name, their first name or the start of their address)
 *   reply        a new thread reply, from someone else, in a thread the owner took part in
 *   send-failed  a send of the owner's into a connected chat that did not go (it was never taken, or the service refused it)
 *   send-check   a send of the owner's into a connected chat that was offered and never answered: it may have gone, and only the owner settles it
 * There is none for the owner's own messages, for a history push, for an edit or a deletion, for the Phone conversation, for a send the owner themselves said did not go, or for a room the owner is not in.
 */
export const MEET_WATCH_KINDS = ['message', 'mention', 'reply', 'send-failed', 'send-check'] as const
export type MeetWatchKind = (typeof MEET_WATCH_KINDS)[number]

export interface MeetWatchItem {
  /** The change's own number in meet's feed: it only grows, and the same change is always the same number. */
  n: number
  kind: MeetWatchKind
  conversationId: number
  messageId: number
  /** When it was said (milliseconds since the epoch); for a send, when it was found not to have gone. */
  at: number
  /** Whether the message mentions the owner, whatever its kind. False for a send. */
  mention: boolean
  /** The first message of the thread it belongs to; null for a message that is in no thread. */
  thread: number | null
  /** The id of the connected chat the room is in (the install's own id for it, no name), or null for Meet's own channels and direct messages. */
  source: string | null
  /** What kind of room it is, and never its name. */
  roomKind: 'channel' | 'group' | 'direct'
}

/** A connected chat the owner listens as, and the state its card shows: the watch tells a chat going paused or silent by comparing this with the last time it read. */
export interface MeetWatchChat {
  chat: string
  state: 'live' | 'catching-up' | 'waiting' | 'paused' | 'silent' | 'signed-out' | 'service-unreachable'
  /** When it began, in milliseconds since the epoch, or null. */
  since: number | null
}

/**
 * Meet's answer to "what changed since": the items after `since` (oldest first, a page at most `MEET_WATCH_PAGE`), the number to ask from next, `more` when another page follows, `reset` when the number was past the store's (a restore) or
 * before what the store still holds, and the owner's chats' states now. A first ask (no number) lists nothing and says where the store stands.
 */
export interface MeetClaudeChanges {
  number: number
  more: boolean
  reset: boolean
  items: MeetWatchItem[]
  chats: MeetWatchChat[]
}

/** The most items one answer holds. */
export const MEET_WATCH_PAGE = 100
export interface MeetForClaude {
  /** The owner's conversations: direct messages, channels and connected rooms. The Phone conversation and the calls are left out. */
  conversations(): Promise<SpaceReply<MeetOverview>>
  /** A page of one conversation's messages, newest page first (`before` is the id of the oldest message of the page before). Reading marks nothing read. */
  history(conversationId: number, before?: number | null): Promise<SpaceReply<MeetHistory>>
  /** One thread: its first message and every reply. */
  thread(conversationId: number, messageId: number): Promise<SpaceReply<MeetHistory>>
  /** Messages holding every word asked, among the owner's conversations or one of them. */
  search(query: MeetSearchQuery): Promise<SpaceReply<MeetSearch>>
  /** The drafts waiting in a connected conversation that listens as the owner (Claude's, and any the owner left). */
  chatDrafts(conversationId: number): Promise<SpaceReply<MeetChatDraft[]>>
  makeChatDraft(draft: MeetClaudeDraftMake): Promise<SpaceReply<MeetChatDraft>>
  /** Only a draft Claude made; the revision it read is named. */
  changeChatDraft(change: MeetChatDraftChange): Promise<SpaceReply<MeetChatDraft>>
  /** Only a draft Claude made. */
  discardChatDraft(draftId: number): Promise<SpaceReply<{ conversationId: number; draftId: number }>>
  /** The send, once, of a draft Claude made. The line is the owner's own until the service has it. */
  sendChatDraft(send: MeetClaudeDraftSend): Promise<SpaceReply<MeetPosted>>
  /** What changed in the owner's Meet and connected chats since a number (null: where the store stands now). Marks nothing read and carries no words. */
  changes(since: number | null): Promise<SpaceReply<MeetClaudeChanges>>
}

/** The method names, so a stub, a test and the part agree on exactly these and no others. */
export const MEET_FOR_CLAUDE_METHODS = [
  'conversations',
  'history',
  'thread',
  'search',
  'chatDrafts',
  'makeChatDraft',
  'changeChatDraft',
  'discardChatDraft',
  'sendChatDraft',
  'changes',
] as const satisfies readonly (keyof MeetForClaude)[]
