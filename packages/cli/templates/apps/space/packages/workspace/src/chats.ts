// Connected chats: what the company layer says about them, shared by the deploy kit, the space's Worker and meet.
//
// A connected chat is an account at an outside chat service (named only by the install's declaration) whose rooms and direct messages a bridge copies into Meet. The declaration (`ConnectedChatDeclaration`) gives each an
// id, a name, an icon, the person it listens as and a door; the install kit makes the door's Access application and token from the id, and the space's Worker answers the door over meet's part. Nothing here names a service.
//
// Pure: no I/O. The wire a bridge speaks (its calls and their shapes) is meet's (packages/meet/src/chat-wire.ts); this file holds only what the three places that know a chat's id have to agree on.

import type { SignedIn, SpaceReply } from './asking'

/** The instance name zbc keeps a chat's door under: `space-chat-<id>-access`. The one kind of instance name an install's content derives (a chat's id is stable for the life of the chat, and an install with no chat has none of these). */
export const chatInstanceName = (id: string): string => `space-chat-${id}-access`

/** An id as it is spelled in a Worker variable's name: upper case, hyphens as underscores (a slug has no underscore, so two ids never meet in one name). */
const slug = (id: string): string => id.toUpperCase().replace(/-/g, '_')

/** The two Worker variables a chat's door is checked against, by name: the audience of its Access application and its token's client id. */
export const chatEnvNames = (id: string): { aud: string; clientId: string } => ({ aud: `CF_ACCESS_AUD_CHAT_${slug(id)}`, clientId: `CHAT_ACCESS_CLIENT_ID_${slug(id)}` })

/** The calls a bridge makes at its chat's door, each a POST of one JSON body at `<door>/api/<call>` (the wire, packages/meet/docs/chat-wire.md). */
export const CHAT_CALLS = ['push', 'events', 'work', 'outcomes', 'status'] as const
export type ChatCall = (typeof CHAT_CALLS)[number]

/**
 * The most a bridge's body is read from, in bytes: the bound a body must be under to be a legal one, whatever its counts (a push of 500 messages of 40,000 characters is far over it, and a bridge splits it). Meet's wire states
 * the same number (`CHAT_LIMITS.body`, packages/meet/src/chat-wire.ts); a test holds the two equal.
 */
export const CHAT_BODY_MAX = 2_000_000

/** A door's answer as the Worker returns it: a status and a JSON body, both meet's. */
export interface ChatDoorAnswer {
  status: number
  body: unknown
}

/**
 * Meet's face for a chat's door, in the space's Worker (`MeetPart.chatDoor`): ONLY what a bridge may do, for the one chat named, and nothing else of meet's. The Worker has checked the bridge's token for this chat (its own audience, its own
 * token id) before it calls; meet parses the body with the wire's parser (a wrong shape is a 422 naming the field), applies the chat's rules (paused, another account) and answers a status and a body.
 */
export interface ChatDoorFace {
  /** One call of the wire. `call` is not one of `CHAT_CALLS`: 404. A chat the install does not declare: 404. */
  call(chat: string, call: string, body: unknown): Promise<ChatDoorAnswer>
  /** The bridge's held socket may open: the chat is declared and not unknown. The Worker hands the upgrade to the live object when this is true. */
  admits(chat: string): boolean
}

// ── What the Settings card shows (Meet's face for the space's page) ────────────────────────────────────────────────────────────

/** The words a card says. `silent` is "not heard from since" (five minutes without a heartbeat), `waiting` is a chat no bridge has yet spoken for. */
export const CHAT_STATES = ['live', 'catching-up', 'service-unreachable', 'signed-out', 'paused', 'silent', 'waiting'] as const
export type ChatStateWord = (typeof CHAT_STATES)[number]

/** One connected chat as its card in Settings draws it. Times are milliseconds since the epoch. */
export interface MeetConnectedChat {
  id: string
  name: string
  /** The declared icon's file name, or null for a tile with the name's first letter. */
  icon: string | null
  /** The person the chat listens as, by the name meet knows them by and their address. */
  listensAs: { name: string; address: string }
  state: ChatStateWord
  /** When the state began (the bridge's `since`, or when it last was heard from for `silent`), or null. */
  since: number | null
  /** A short reason in words, only when the bridge gave one that the card may say; never a message's words. */
  reason: string | null
  /** When the bridge last checked in, or null if it never has. */
  checkedInAt: number | null
  paused: boolean
  /** Whether the asker may press Pause: only the person the chat listens as. */
  mayPause: boolean
  /** Rooms and messages held for this chat: numbers only. */
  rooms: number
  messages: number
}

export interface MeetChatPause {
  /** The chat's id (a slug). */
  chat: string
  paused: boolean
}

/** The part of Meet's face the Settings card asks (added to `MeetForSpace`). */
export interface MeetChatsForSpace {
  /** The connected chats the asker listens as (their card each): an empty list where the install declares none or the asker listens as none. A read. */
  connectedChats(asker: SignedIn): Promise<SpaceReply<MeetConnectedChat[]>>
  /** Pause or resume a chat: the person it listens as alone (`not-admitted` for anyone else), once per `key` is not needed (setting a switch twice is setting it once). A WRITE with no key. */
  pauseConnectedChat(asker: SignedIn, pause: MeetChatPause): Promise<SpaceReply<MeetConnectedChat>>
}
