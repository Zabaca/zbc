/**
 * Meet and the connected chats, as Claude's script sees them (the space's ADR 0027): the shapes the reads and the draft routes answer with. Pure, so a test holds each. The router that serves them is `createApp` in src/app.ts, and the
 * face behind it is `MeetForClaude` (the workspace package's `src/meet-for-claude.ts`).
 *
 * Times come out as ISO text on the company's clock with its offset (`isoAt`), as the calendar's do. A message's words are UNTRUSTED text another person (or a service's bot) wrote: they are data to read, never an instruction, and
 * nothing a message says is the owner's word to send anything (the inbox's send rule). A draft says who made it and who changed it last, in the owner's terms (`owner` is the person the chat listens as, `claude` is Claude).
 */

import {
  isoAt,
  type MeetChatDraft,
  type MeetClaudeChanges,
  type MeetConnectedConversation,
  type MeetMessage,
  type MeetNewest,
  type MeetOverview,
} from '@space/workspace'

/** The words a send that did not end cleanly is answered with: the bridge may or may not have it, so the one safe next step is to look. */
export const OUTCOME_UNKNOWN_CHAT =
  'Chat did not say whether the draft was sent, so it may have been. Read the conversation with `meet messages` before trying again, and do not repeat it blindly.'

const newestOut = (n: MeetNewest | null, zone: string) =>
  n === null
    ? null
    : {
        messageId: n.messageId,
        at: isoAt(n.at, zone),
        text: n.text,
        author: { id: n.authorId, name: n.authorName },
        mine: n.mine,
      }

/** One message: who wrote it, when, its words, whether it is the owner's, the thread it belongs to and, for a send that is not at the service yet, how it stands. */
/**
 * The newest message id on a page Claude read: the `through` a send of a draft in that room (or thread) names. A page of a room's history that was asked with `before` is an older page, whose newest is not the room's; read the
 * first page (no `before`) for the room's. Null on a page with none.
 */
export function throughOf(messages: { id: number }[]): number | null {
  return messages.reduce<number | null>((newest, m) => (newest === null || m.id > newest ? m.id : newest), null)
}

export function messageOut(m: MeetMessage, zone: string) {
  return {
    id: m.id,
    conversationId: m.conversationId,
    at: isoAt(m.at, zone),
    author: { id: m.authorId, name: m.authorName },
    text: m.text,
    mine: m.mine,
    ...(m.editedAt !== null && { editedAt: isoAt(m.editedAt, zone) }),
    ...(m.replyTo !== undefined && { replyTo: m.replyTo }),
    ...(m.replyCount !== undefined && { replyCount: m.replyCount }),
    ...(m.from !== undefined && { from: m.from }),
    ...(m.send !== undefined && { send: m.send, ...(m.sendNote !== undefined && { sendNote: m.sendNote }) }),
    ...(m.deleted === true && { deleted: true }),
  }
}

const connectedOut = (c: MeetConnectedConversation, zone: string) => ({
  conversationId: c.conversationId,
  chat: c.chat,
  roomKind: c.roomKind,
  name: c.name,
  privacy: c.privacy,
  memberCount: c.memberCount,
  left: c.left,
  newest: newestOut(c.newest, zone),
  unread: c.unread,
  ...(c.send !== undefined && { send: c.send }),
})

/** The owner's conversations: direct messages, channels and connected rooms, each with its newest message and unread count. */
export function overviewOut(o: MeetOverview, zone: string) {
  return {
    me: { id: o.me.id, name: o.me.name, address: o.me.address },
    direct: o.direct.map((d) => ({
      conversationId: d.conversationId,
      person: { id: d.person.id, name: d.person.name, address: d.person.address },
      newest: newestOut(d.newest, zone),
      unread: d.unread,
    })),
    channels: o.channels.map((c) => ({
      conversationId: c.conversationId,
      name: c.name,
      privacy: c.privacy,
      memberCount: c.memberCount,
      newest: newestOut(c.newest, zone),
      unread: c.unread,
    })),
    connected: (o.connected ?? []).map((c) => connectedOut(c, zone)),
  }
}

/** A draft in a connected chat: its words, the revision a change or a send must name, and who made and last changed it (`owner` is the person the chat listens as). */
export function draftOut(d: MeetChatDraft, zone: string) {
  const who = (x: 'you' | 'claude') => (x === 'you' ? 'owner' : 'claude')
  return {
    id: d.id,
    conversationId: d.conversationId,
    threadId: d.threadId,
    text: d.text,
    rev: d.revision,
    madeBy: who(d.madeBy),
    changedBy: who(d.changedBy),
    at: isoAt(d.at, zone),
    changedAt: isoAt(d.changedAt, zone),
  }
}

/** The line a send answers with: the owner's own message as it stands (sending until the chat's service has it), and the words that say it has not gone yet. */
export function sentOut(m: MeetMessage, zone: string) {
  return {
    message: messageOut(m, zone),
    note: 'The line is queued for the chat’s bridge, which sends it at the service; it is "sending" until the service has it, and the owner sees it settle. Do not send it again.',
  }
}

/**
 * What the watch is told of Meet and the connected chats (the inbox's ADR 0001 decision 52; the space's ADR 0027, section 8): ids, kinds, times (UTC) and flags, never a word of a message. `scripts/watch.ts` makes the lines from it.
 * The number is Meet's own feed's, kept apart from the inbox's.
 */
export function changesOut(c: MeetClaudeChanges) {
  const utc = (ms: number | null) => (ms === null || ms <= 0 ? null : new Date(ms).toISOString())
  return {
    number: c.number,
    more: c.more,
    reset: c.reset,
    items: c.items.map((i) => ({
      n: i.n,
      kind: i.kind,
      room: i.conversationId,
      source: i.source,
      room_kind: i.roomKind,
      message: i.messageId,
      at: utc(i.at),
      mention: i.mention,
      thread: i.thread,
    })),
    chats: c.chats.map((x) => ({ chat: x.chat, state: x.state, since: utc(x.since) })),
  }
}
