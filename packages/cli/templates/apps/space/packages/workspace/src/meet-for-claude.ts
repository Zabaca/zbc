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
] as const satisfies readonly (keyof MeetForClaude)[]
