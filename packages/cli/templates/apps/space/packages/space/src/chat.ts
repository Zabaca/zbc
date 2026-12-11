// Messages and a person's own settings in the space (they replace meet's old /start page): the people a first direct message can go to,
// editing and deleting a message, the unread count the tab's title shows, and a person's own name, nudge and privacy note. What the page asks of the Worker, and how meet behind
// it is asked.
//
// Each is ONE call to meet's entrypoint (`SpaceMeet`, packages/workspace/src/meet-for-space.ts) with the assertion this request arrived with, which meet verifies again against the
// space application's audience and then applies /start's own rules, in its own words: you edit only your own message, the owner deletes another's, a message in a conversation
// you are not in is "no such message", a name is not empty, the nudge is a boolean. The space decides none of that, and draws Edit and Delete only where meet's `may` on the message
// says so. Nothing is stored here.
//
// THE FIRST MESSAGE TO SOMEONE is not a write of its own: it is `/api/chat` with `personId` (conversation.ts), which meet opens the direct message for as it posts, once per compose key.
// This file only says who the person may write to (`people`).
//
// READS wait `ANSWER_WITHIN_MS`. WRITES wait `WRITE_WITHIN_MS` and are NEVER retried: one the space lost track of is `outcome-unknown`, and the page says so. None carries a compose
// key: editing to the same words, setting a setting and acknowledging a note are the same once as twice, and deleting twice is a refusal the second time.
//
// The routes are `/api/meet/people`, `/api/meet/me` and `/api/meet/unread` (GET), and `/api/meet/message-edit`, `/message-delete`, `/me-update` and `/privacy-ack` (POST, through the
// space's one POST guard in app.ts: this host's Origin and a JSON body).

import { COMPOSE_KEY } from '@space/workspace'
import type { MeetChatDraft, MeetChatDraftChange, MeetChatDraftSend, MeetDeleted, MeetHistory, MeetSearch, MeetEdit, MeetMe, MeetMePatch, MeetMessage, MeetOverview, MeetPosted, MeetReachable, MeetSettle, MeetSettled } from '@space/workspace'
import { MEET, MEET_PATH, type Parsed, ms, writeMs } from './calls'
import { isBool, isCount, isList, isRecord, isText } from './guards'
import type { Asking } from './list'
import { isMeetHistory, isMeetMessage, isMeetOverview, isMeetPosted, isMeetSearch, isMeetPerson, notConnected, reach, reachWrite } from './reach'
import { type ViewAnswer, answerOf } from './views'

export const CHAT_WRITES = ['message-edit', 'message-delete', 'me-update', 'privacy-ack', 'send-settle', 'draft-change', 'draft-discard', 'draft-send'] as const
export type ChatWrite = (typeof CHAT_WRITES)[number]

export const isChatWrite = (pathname: string): boolean => CHAT_WRITES.includes((MEET_PATH.exec(pathname)?.[1] ?? '') as ChatWrite)

// ── The shapes read from meet's answers ──────────────────────────────────────────────────────────────────────────────────────

export const isMeetReachables = (v: unknown): v is MeetReachable[] => isList(v) && v.every((r) => isRecord(r) && isMeetPerson(r.person) && isBool(r.direct))
export const isMeetDeleted = (v: unknown): v is MeetDeleted => isRecord(v) && isCount(v.conversationId) && isCount(v.messageId)
export const isMeetMe = (v: unknown): v is MeetMe => isRecord(v) && isMeetPerson(v.person) && isBool(v.owner) && isBool(v.nudgesOff) && isBool(v.privacyAcked)

// ── Reads ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The people the person may start a direct message with, or already has one with: meet's list, as it is. */
export async function people(ask: Asking): Promise<ViewAnswer<MeetReachable[]>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.peopleToMessage(ask.signedIn), isMeetReachables, ms(ask)) : notConnected(MEET)))
}

/** The person's own settings. */
export async function me(ask: Asking): Promise<ViewAnswer<MeetMe>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.me(ask.signedIn), isMeetMe, ms(ask)) : notConnected(MEET)))
}

/** What the browser tab's title counts: every message from someone else the person has not read, in direct messages, channels and the Phone conversation (as /start's title did). */
export interface ChatUnread {
  unread: number
}

export const unreadIn = (o: Pick<MeetOverview, 'direct' | 'channels' | 'phone' | 'connected'>): number =>
  o.direct.reduce((n, d) => n + d.unread, 0) + o.channels.reduce((n, c) => n + c.unread, 0) + (o.connected ?? []).reduce((n, c) => n + c.unread, 0) + (o.phone?.unread ?? 0)

/** The count over meet's overview: one read, and the sum is made here so the page asks for a number and not for everyone's conversations. */
export async function unread(ask: Asking): Promise<ViewAnswer<ChatUnread>> {
  const { meet } = ask.apps
  const got = await (meet ? reach(MEET, () => meet.conversations(ask.signedIn), isMeetOverview, ms(ask)) : notConnected(MEET))
  return answerOf(got.ok ? { ok: true as const, value: { unread: unreadIn(got.value) } } : got)
}

// ── Threads and search (reads) ───────────────────────────────────────────────────────────────────────────────────────────────

/** `?conversation=<n>&message=<n>`: the thread a message is in. */
export function parseThreadQuery(params: URLSearchParams): Parsed<{ conversationId: number; messageId: number }> {
  const conversationId = Number(params.get('conversation'))
  const messageId = Number(params.get('message'))
  return isCount(conversationId) && isCount(messageId) && params.get('conversation') !== null && params.get('message') !== null
    ? { ok: true, value: { conversationId, messageId } }
    : { ok: false, message: 'A thread names its conversation and a message in it.' }
}

/** One thread, oldest first: its first message and every reply. */
export async function threadOf(ask: Asking, conversationId: number, messageId: number): Promise<ViewAnswer<MeetHistory>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.thread(ask.signedIn, conversationId, messageId), isMeetHistory, ms(ask)) : notConnected(MEET)))
}

/** `?q=<words>[&conversation=<n>][&before=<n>]`: a search of Meet. Whether the words are enough is meet's to say, in its words. */
export function parseSearchQuery(params: URLSearchParams): Parsed<{ words: string; conversationId?: number; chatId?: string; before?: number }> {
  const words = params.get('q') ?? ''
  if (words.length > 200) return { ok: false, message: 'Search for fewer words.' }
  const conversation = params.get('conversation')
  const before = params.get('before')
  const conversationId = conversation === null ? undefined : Number(conversation)
  const beforeId = before === null ? undefined : Number(before)
  if ((conversationId !== undefined && !isCount(conversationId)) || (beforeId !== undefined && !isCount(beforeId))) return { ok: false, message: 'A search names a conversation and a message by number.' }
  const chat = params.get('chat')
  if (chat !== null && !/^[A-Za-z0-9._-]{1,64}$/.test(chat)) return { ok: false, message: 'A search names a chat by its id.' }
  return { ok: true, value: { words, ...(conversationId === undefined ? {} : { conversationId }), ...(chat === null ? {} : { chatId: chat }), ...(beforeId === undefined ? {} : { before: beforeId }) } }
}

/** A search of Meet over the conversations the person is in. */
export async function searchOf(ask: Asking, query: { words: string; conversationId?: number; chatId?: string; before?: number }): Promise<ViewAnswer<MeetSearch>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.search(ask.signedIn, query), isMeetSearch, ms(ask)) : notConnected(MEET)))
}

// ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Far past any message or name meet would take; meet cleans and limits them (a message to 2,000 characters, a name to 40). The space only refuses what is clearly not one. */
const TEXT_MAX = 10_000
const NAME_MAX = 200

export function parseEdit(body: unknown): Parsed<MeetEdit> {
  if (!isRecord(body) || !isCount(body.messageId)) return { ok: false, message: 'Name the message to edit.' }
  if (!isText(body.text)) return { ok: false, message: 'A message needs words.' }
  if (body.text.length > TEXT_MAX) return { ok: false, message: 'A message is at most 2,000 characters.' }
  return { ok: true, value: { messageId: body.messageId, text: body.text } }
}

export function parseDelete(body: unknown): Parsed<number> {
  return isRecord(body) && isCount(body.messageId) ? { ok: true, value: body.messageId } : { ok: false, message: 'Name the message to delete.' }
}

/** A name, a boolean, or both. A nudge that is not a boolean is refused here as it is at meet: it must never be read as "on". */
export function parseMeUpdate(body: unknown): Parsed<MeetMePatch> {
  if (!isRecord(body)) return { ok: false, message: 'Say what to change.' }
  const patch: MeetMePatch = {}
  if (body.name !== undefined) {
    if (!isText(body.name)) return { ok: false, message: 'Your name cannot be empty.' }
    if (body.name.length > NAME_MAX) return { ok: false, message: 'A name is one line of at most 40 characters.' }
    patch.name = body.name
  }
  if (body.nudgesOff !== undefined) {
    if (!isBool(body.nudgesOff)) return { ok: false, message: 'The email is on or off.' }
    patch.nudgesOff = body.nudgesOff
  }
  return patch.name === undefined && patch.nudgesOff === undefined ? { ok: false, message: 'Say what to change.' } : { ok: true, value: patch }
}

export async function editMessage(ask: Asking, edit: MeetEdit): Promise<ViewAnswer<MeetMessage>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.editMessage(ask.signedIn, edit), isMeetMessage, writeMs(ask)))
}

export async function deleteMessage(ask: Asking, messageId: number): Promise<ViewAnswer<MeetDeleted>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.deleteMessage(ask.signedIn, messageId), isMeetDeleted, writeMs(ask)))
}

export async function updateMe(ask: Asking, patch: MeetMePatch): Promise<ViewAnswer<MeetMe>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.updateMe(ask.signedIn, patch), isMeetMe, writeMs(ask)))
}

export async function acknowledgePrivacy(ask: Asking): Promise<ViewAnswer<MeetMe>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.acknowledgePrivacy(ask.signedIn), isMeetMe, writeMs(ask)))
}

// ── Sending into a connected chat: settling, and the drafts waiting above the composer ────────────────────────────────────────────

const isKey = (v: unknown): v is string => typeof v === 'string' && COMPOSE_KEY.test(v)

/** `?conversation=<n>`: the drafts waiting in one conversation. */
export function parseDraftsQuery(params: URLSearchParams): Parsed<number> {
  const id = params.get('conversation')
  return id !== null && /^\d{1,15}$/.test(id) ? { ok: true, value: Number(id) } : { ok: false, message: 'Ask for the drafts of one conversation by its number.' }
}

export const isMeetChatDraft = (v: unknown): v is MeetChatDraft =>
  isRecord(v) &&
  isCount(v.id) &&
  isCount(v.conversationId) &&
  (v.threadId === null || isCount(v.threadId)) &&
  typeof v.text === 'string' &&
  isCount(v.revision) &&
  (v.madeBy === 'you' || v.madeBy === 'claude') &&
  (v.changedBy === 'you' || v.changedBy === 'claude') &&
  isCount(v.at) &&
  isCount(v.changedAt)
export const isMeetChatDrafts = (v: unknown): v is MeetChatDraft[] => isList(v) && v.every(isMeetChatDraft)
export const isMeetSettled = (v: unknown): v is MeetSettled => isRecord(v) && isCount(v.conversationId) && isCount(v.messageId) && (v.message === null || isMeetMessage(v.message))
const isDiscarded = (v: unknown): v is { conversationId: number; draftId: number } => isRecord(v) && isCount(v.conversationId) && isCount(v.draftId)

/** The drafts waiting in a connected conversation: the listening person's, an empty list for anyone else. */
export async function chatDraftsOf(ask: Asking, conversationId: number): Promise<ViewAnswer<MeetChatDraft[]>> {
  const { meet } = ask.apps
  return answerOf(await (meet ? reach(MEET, () => meet.chatDrafts(ask.signedIn, conversationId), isMeetChatDrafts, ms(ask)) : notConnected(MEET)))
}

export function parseSettle(body: unknown): Parsed<MeetSettle> {
  if (!isRecord(body) || !isCount(body.messageId) || typeof body.went !== 'boolean') return { ok: false, message: 'Name the message, and say whether it went.' }
  return { ok: true, value: { messageId: body.messageId, went: body.went } }
}

export function parseDraftChange(body: unknown): Parsed<MeetChatDraftChange> {
  if (!isRecord(body) || !isCount(body.draftId) || !isCount(body.revision)) return { ok: false, message: 'Name the draft and the version you read.' }
  if (!isText(body.text)) return { ok: false, message: 'A draft needs words.' }
  if (body.text.length > TEXT_MAX) return { ok: false, message: 'A message is at most 4,000 characters.' }
  return { ok: true, value: { draftId: body.draftId, revision: body.revision, text: body.text } }
}

export function parseDraftDiscard(body: unknown): Parsed<number> {
  return isRecord(body) && isCount(body.draftId) ? { ok: true, value: body.draftId } : { ok: false, message: 'Name the draft to discard.' }
}

export function parseDraftSend(body: unknown): Parsed<MeetChatDraftSend> {
  if (!isRecord(body) || !isKey(body.key)) return { ok: false, message: 'A send names a compose key of 16 to 128 letters, digits, "_" and "-".' }
  if (!isCount(body.draftId) || !isCount(body.revision)) return { ok: false, message: 'Name the draft and the version you read.' }
  return { ok: true, value: { key: body.key, draftId: body.draftId, revision: body.revision } }
}

/** The person says whether a send they were asked to check went. Never retried; the same word twice answers the line as it stands. */
export async function settleSend(ask: Asking, settle: MeetSettle): Promise<ViewAnswer<MeetSettled>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.settleChatSend(ask.signedIn, settle), isMeetSettled, writeMs(ask)))
}

export async function changeDraft(ask: Asking, change: MeetChatDraftChange): Promise<ViewAnswer<MeetChatDraft>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.changeChatDraft(ask.signedIn, change), isMeetChatDraft, writeMs(ask)))
}

export async function discardDraft(ask: Asking, draftId: number): Promise<ViewAnswer<{ conversationId: number; draftId: number }>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.discardChatDraft(ask.signedIn, draftId), isDiscarded, writeMs(ask)))
}

/** Send a draft: the press is the person's, once per compose key, and a send is never retried by the space. */
export async function sendDraft(ask: Asking, send: MeetChatDraftSend): Promise<ViewAnswer<MeetPosted>> {
  const { meet } = ask.apps
  if (!meet) return answerOf(notConnected(MEET))
  return answerOf(await reachWrite(MEET, async () => meet.sendChatDraft(ask.signedIn, send), isMeetPosted, writeMs(ask)))
}
