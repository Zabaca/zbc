// Connected chats in the space's Settings: the card of each chat the person listens as, and its Pause switch. What the page asks of the Worker, and how meet behind it is asked.
//
// Each is ONE call to meet's part (`MeetForSpace.connectedChats` and `pauseConnectedChat`, packages/workspace/src/chats.ts) with the person the space's check named. Meet decides everything: which chats are the asker's (the ones
// the person listens as), what state each is in, and who may pause (the listening person alone). The space stores nothing and draws no rule of its own.
//
// READS wait `ANSWER_WITHIN_MS`. The WRITE waits `WRITE_WITHIN_MS` and is NEVER retried: a press the space lost track of is `outcome-unknown`, and the page says so. Pausing twice is pausing once, so no key.
//
// The routes are `/api/meet/chats` (GET) and `/api/meet/chat-pause` (POST, through the space's one POST guard in app.ts), both of the `connectedChats` switch (switches.ts).

import { CHAT_STATES, type MeetChatPause, type MeetConnectedChat } from '@space/workspace'
import { MEET, MEET_PATH, type Parsed, ms, writeMs } from './calls'
import { isBool, isCount, isList, isRecord, isText } from './guards'
import type { Asking } from './list'
import { notConnected, reach, reachWrite } from './reach'
import { type ViewAnswer, answerOf } from './views'

/** The names under `/api/meet/` that are the connected chats': the cards (a read) and Pause (a write). */
export const CHAT_NAMES = ['chats', 'chat-pause'] as const

export const isChatPauseWrite = (pathname: string): boolean => (MEET_PATH.exec(pathname)?.[1] ?? '') === 'chat-pause'

/** The ids of chats are slugs (the declaration's `CONNECTED_CHAT_ID`); the space refuses only what is clearly not one. */
const CHAT_ID = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/

// ── The shape read from meet's answer ────────────────────────────────────────────────────────────────────────────────────────

const isNullableCount = (v: unknown): v is number | null => v === null || isCount(v)
const isNullableText = (v: unknown): v is string | null => v === null || isText(v)

export const isMeetConnectedChat = (v: unknown): v is MeetConnectedChat =>
  isRecord(v) &&
  isText(v.id) &&
  isText(v.name) &&
  isNullableText(v.icon) &&
  isRecord(v.listensAs) &&
  isText(v.listensAs.name) &&
  isText(v.listensAs.address) &&
  isText(v.state) &&
  (CHAT_STATES as readonly string[]).includes(v.state) &&
  isNullableCount(v.since) &&
  isNullableText(v.reason) &&
  isNullableCount(v.checkedInAt) &&
  isBool(v.paused) &&
  isBool(v.mayPause) &&
  isCount(v.rooms) &&
  isCount(v.messages)

export const isMeetConnectedChats = (v: unknown): v is MeetConnectedChat[] => isList(v) && v.every(isMeetConnectedChat)

// ── Read and write ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The cards of the chats the person listens as: meet's list, as it is. */
export async function chats(ask: Asking): Promise<ViewAnswer<MeetConnectedChat[]>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.connectedChats(ask.signedIn), isMeetConnectedChats, ms(ask)) : notConnected(MEET)))
}

/** `{ chat, paused }`: the chat's id and whether it is to be paused (true) or resumed (false). */
export function parseChatPause(body: unknown): Parsed<MeetChatPause> {
  if (!isRecord(body) || !isText(body.chat) || !CHAT_ID.test(body.chat)) return { ok: false, message: 'Name the chat to pause or resume.' }
  if (!isBool(body.paused)) return { ok: false, message: 'Say whether the chat is paused or resumed.' }
  return { ok: true, value: { chat: body.chat, paused: body.paused } }
}

export async function pauseChat(ask: Asking, pause: MeetChatPause): Promise<ViewAnswer<MeetConnectedChat>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.pauseConnectedChat(ask.signedIn, pause), isMeetConnectedChat, writeMs(ask)))
}
