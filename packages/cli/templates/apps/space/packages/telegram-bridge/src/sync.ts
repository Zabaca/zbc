/**
 * The bridge's work: fill the space once, catch it up after a gap, and push what Telegram says as it says it: one-to-one chats, groups and channels.
 *
 * ── THE ORDER OF THINGS ──────────────────────────────────────────────────
 * 1. Ask the space for the positions it stored (`work`). That request is also the bridge's heartbeat, repeated every few seconds for as long as the bridge runs.
 * 2. No position: the FIRST FILL. Take Telegram's position, read the last 30 days of every chat (a person, a group, a channel), push them as a `mirror` (each message filed with
 *    Telegram's read state, an archived chat closed), and store the position taken BEFORE the reading with the last batch, so anything that arrived meanwhile is asked for next. A
 *    supergroup's or channel's own position (the dialog's pts, read with the dialog list) is stored with the chat's messages. A fill that dies halfway stored no position and is done
 *    again: the space stores a repeated message once.
 * 3. A position: CATCH UP. Ask Telegram for everything since it (`updates.getDifference`: new messages, edits, deletions) and push it, moving the position with each batch; then ask
 *    each supergroup and channel for everything since ITS OWN position (the account's covers a person's chats and basic groups, not these). When Telegram says the account's gap is
 *    too long, or will not take the position, READ THROUGH instead: every chat whose newest message is newer than the newest the space holds, from that message on. A channel whose own gap is
 *    too long is read the same way. GramJS's own gap handling is not relied on.
 * 4. Then LIVE: every update Telegram pushes is queued in the order it came, and a drain pushes what is queued in one batch, with the positions after it. A position moves only along
 *    an unbroken line (each update's pts is the last pts plus the positions it took), the account's and each channel's separately; `updatesTooLong`, a connection that came back, an
 *    update that could not be read, an update that jumps ahead, or a one-to-one message nobody could name end the line at that point, and a catch-up from the stored position fetches
 *    the rest (GramJS fills no hole itself; a hole in one channel is that channel's catch-up alone). Nothing after a hole is ever allowed to carry a position past it.
 *
 * 5. READ MARKS BOTH WAYS. The owner reading a chat on another device arrives as a read update (live, or inside a difference) and leaves through `flush` as a read mark for the space; it is
 *    never sent back. What the space owes Telegram (the owner opened the chat in the space) is offered by each work request, which is the heartbeat, and done by `doOwed`: the chat is marked read
 *    up to exactly the message the space named, and the outcome is reported. Those two calls are the only writes this program makes to Telegram.
 *
 * 6. PHOTOS, VOICE NOTES, IMAGES AND VIDEOS (and the re-read of chats for their files, below). A message leaves with its file named; the space then owes the bridge the bytes of the ones it wants (the work request offers them as `media`), and `mediaLoop` fetches them one at a time
 *    apart from the heartbeat and hands them to the space. A download is a read: nothing is ever sent TO Telegram for it, and the message is never held back for it.
 *
 * ── THE ONE WAY OUT ──────────────────────────────────────────────────────
 * Everything leaves through `flush`, so the rule that keeps Telegram's own service chat (where login codes arrive) and Saved Messages out of the space is one filter, applied to a
 * fill, a read-through, a catch-up and a live update alike, ABOVE the space port (so a test's fake space sees only what a real one would). `test/sync.test.ts` feeds the service chat
 * through every path and asserts the space never sees a byte of it.
 *
 * ── A POSITION NEVER GETS AHEAD OF THE STORE ─────────────────────────────
 * It rides in the last call of the batch it follows, and the local copy moves only when the space has taken that call. The space not answering is waited out with a backoff while
 * the batch is held in memory; a refusal that retrying cannot mend (`Permanent`) ends the process, and the supervisor restarts it from the stored position.
 *
 * Nothing of a message is written to disk, and the log carries counts, never text or names.
 */
import type {
  TelegramSender,
  TelegramChat,
  TelegramDeletion,
  TelegramEdit,
  TelegramEvents,
  TelegramMediaRefusal,
  TelegramMessage,
  TelegramOutcome,
  TelegramOwed,
  TelegramPosition,
  TelegramPush,
  TelegramRead,
} from '../../inbox/src/telegram/wire'
import {
  hasOwnPosition,
  isAccessHash,
  isChatGroupId,
  LIMITS,
  SEND_FETCH_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
  SEND_UPLOAD_TIMEOUT_MS,
  sniffPicture,
  TELEGRAM_CAPTION_MAX,
  TELEGRAM_PICTURE_MAX_BYTES,
  TELEGRAM_PICTURE_TYPES,
  TELEGRAM_SERVICE_CHAT,
  TELEGRAM_TEXT_MAX,
  type TelegramPictureFacts,
  telegramFileMax,
} from '../../inbox/src/telegram/wire'
import type { Clock } from './bridge'
import { personChat } from './mapping'
import type { Position } from './port'
import { LoginEndedError } from './port'
import type { AskReason, Push } from './push'
import { Permanent, Retryable, type SpacePort } from './space'
import type { Change, PortChat, PortMessage, PortRead, SentMessage, SyncPort, UploadedPicture } from './sync-port'

export const FILL_DAYS = 30

/** How often the bridge says how many times it asked the space, and why. */
const ASKS_LOGGED_EVERY_MS = 10 * 60_000

export interface SyncOptions {
  tg: SyncPort
  /** Telegram's position now (`updates.getState`): what a fill or a read-through stores, taken before the reading. */
  state: () => Promise<Position>
  space: SpacePort
  /** The owner's Telegram user id: the chat with themselves (Saved Messages) is never carried. */
  account: string
  clock: Clock
  log: (line: string) => void
  signal: AbortSignal
  /** How often the space is asked for work, which is the heartbeat. Three seconds is the planner's pick. With a held connection (`push`) this is only the pace while the connection is down and after an answer that held work. */
  workEveryMs?: number
  /** The bridge's held connection to the space (src/push.ts): when it is there, the space says when to ask, and the bridge asks on its own once a minute. Absent (the switch is off), the bridge asks every `workEveryMs`. */
  push?: Push
  /** Backoff while the space does not answer. */
  retryMinMs?: number
  retryMaxMs?: number
  /** At most this many messages in one push. The space accepts 500. */
  batchMessages?: number
  /** More live updates than this waiting for a space that is down ends the process: the stored position is behind them all, and a restart reads them again. */
  maxQueued?: number
  /** The first fill's reach in days. */
  fillDays?: number
  /** A live batch with a message from the other person reads the dialog list again when the one held is older than this (default a minute): the chat's mute is read from it, and the inbox never rings for a muted chat. */
  chatCacheMaxMs?: number
}

/** What one flush sends. */
interface Batch {
  mirror: boolean
  /** Updates Telegram pushed as they happened (the live drain). Only these can ring the owner's devices; a fill, a read-through and a catch-up never carry it. */
  live?: boolean
  messages: PortMessage[]
  edits: { chatId: string; id: number; text: string; at: string }[]
  deletions: { chatId?: string; ids: number[]; at: string }[]
  /** Read marks: the owner read the chat on another device. */
  reads?: PortRead[]
  position?: Position
  /** The own position of each supergroup and channel this batch follows. */
  chatPositions?: Record<string, number>
  /** Basic groups this batch reads back 30 days: marked in the space with the last page of messages, so they are not read back again. */
  backRead?: string[]
  /** Chats this batch read again for their files: marked in the space with the last page, so a chat is read for its files once. */
  mediaRead?: string[]
}

class Stopped extends Error {}

/**
 * A send Telegram did not answer (no answer in `SEND_TIMEOUT_MS`, a dropped connection, or an answer the bridge cannot read): it may or may not have gone, and the request may still be PENDING inside GramJS,
 * which sends a pending request again after a reconnect. The only way to be sure it is not sent again later, behind the back of a space that has by then told the owner it is done with, is to end the process: this
 * is thrown out of the sync, the process exits (1) and the supervisor starts it again, which drops GramJS's queue. The space offers the same send again, under the same random id, for as long as it is
 * still within its five minutes, and Telegram stores it once.
 */
export class SendUnanswered extends Error {
  constructor(readonly why: string) {
    super(`a send was not answered (${why}); exiting so no request stays pending inside the library`)
  }
}

const wire = (p: Position): TelegramPosition => ({ pts: p.pts, qts: p.qts, date: p.date, seq: p.seq })

const chunks = <T>(list: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/** Whether a chat is a basic group, which the account's position covers (a supergroup and a channel have their own). */
const isBasicGroup = (c: PortChat): boolean => c.kind === 'group' && isChatGroupId(c.id) && !hasOwnPosition(c.id)

/** Whether a chat is a supergroup or a channel, the two kinds that have a position of their own. */
const keepsOwnPosition = (c: PortChat): boolean => hasOwnPosition(c.id) && (c.kind === 'group' || c.kind === 'channel')

export async function runSync(o: SyncOptions): Promise<void> {
  const { tg, space, clock, log, signal } = o
  const workEveryMs = o.workEveryMs ?? 3000
  const retryMinMs = o.retryMinMs ?? 1000
  const retryMaxMs = o.retryMaxMs ?? 60_000
  // Under the door's bounds: 500 messages and 200 chats in a push, and a page of 200 messages can name no more than 200 chats.
  const batchMessages = Math.min(o.batchMessages ?? 200, LIMITS.chatsPerPush)
  const maxQueued = o.maxQueued ?? 5000
  const fillDays = o.fillDays ?? FILL_DAYS

  /** Never carried, whatever the chat: Telegram's service chat, and the owner's chat with themselves. */
  const carried = (chatId: string): boolean => chatId !== TELEGRAM_SERVICE_CHAT && chatId !== o.account

  let position: Position | null = null
  /** Each supergroup's and channel's own position, as the space holds it (the local copy moves only when the space has taken a batch). */
  let chatPos = new Map<string, number>()
  /** The basic groups the space says were read back already (answered with `newest`; the local copy grows when a read has been stored). */
  const backRead = new Set<string>()
  /**
   * The people seen with a name in this run (a message's other person, a group's sender, a dialog's person), by user id. A short-form update names a sender by id alone, and Telegram's
   * answer for that is nothing this build can ask cheaply, so the name is taken from here (no Telegram call, nothing on disk); a sender never seen is sent by id and the inbox names them
   * when a push describes them. Cleared when it grows past what one household's chats could hold.
   */
  const people = new Map<string, TelegramSender>()
  const PEOPLE_MAX = 20_000
  const remember = (p: TelegramSender | undefined): void => {
    if (!p || (p.name === '' && p.username === undefined)) return
    if (people.size >= PEOPLE_MAX) people.clear()
    people.set(p.id, p)
  }
  let chatCache = new Map<string, PortChat>()
  let chatCacheAt = 0
  /** How old the dialog list may be when a live message is pushed: a chat muted (or unmuted) since is told to the space within this long. */
  const chatCacheMaxMs = o.chatCacheMaxMs ?? 60_000

  // ─── delivery ──────────────────────────────────────────────────────

  /** One call to the space, waited out while it does not answer. A refusal that retrying cannot mend is thrown. */
  async function deliver<T>(run: () => Promise<T>): Promise<T> {
    let wait = retryMinMs
    for (;;) {
      if (signal.aborted) throw new Stopped()
      try {
        return await run()
      } catch (e) {
        if (!(e instanceof Retryable)) throw e
        log(`${e.message}; trying again in ${Math.round(wait / 1000)}s`)
        await clock.sleep(wait, signal)
        wait = Math.min(wait * 2, retryMaxMs)
      }
    }
  }

  async function refreshChats(): Promise<void> {
    chatCache = new Map((await tg.chats()).map((c) => [c.id, c]))
    for (const c of chatCache.values()) remember(c.person)
    chatCacheAt = clock.now()
  }

  /**
   * The chat of a message as the wire carries it, from the dialog list read earlier or the person the message came with. A group's or channel's id starts with `-` and it needs the dialog
   * list (its title is there); a one-to-one chat can be filed from the person the update carried. Null when nothing knows who the chat is.
   */
  function wireChat(m: PortMessage, mirror: boolean): TelegramChat | null {
    const chat = chatCache.get(m.chatId)
    const state = mirror && chat ? { archived: chat.archived, readInboxMaxId: chat.readInboxMaxId } : {}
    if (isChatGroupId(m.chatId)) {
      if (!chat || (chat.kind !== 'group' && chat.kind !== 'channel')) return null
      return { id: m.chatId, kind: chat.kind, title: (chat.title ?? '').slice(0, LIMITS.name), muted: chat.muted, ...state }
    }
    const person = chat?.person ?? m.person
    if (!person || person.id !== m.chatId) return null
    return { id: m.chatId, kind: person.bot ? 'bot' : 'user', person, muted: chat?.muted ?? false, ...state }
  }

  /**
   * A group's sender with the access hash this run has for them, so the space keeps it: a first message to them can then be addressed after the bridge restarts, with nothing kept here. Only a person Telegram described in full
   * has one (`knownUser`: a `min` description never does), and a bot never needs one. The hash is private to the owner: it rides in the push and nowhere else (never in a log).
   */
  function withAccessHash(sender: TelegramSender): TelegramSender {
    if (sender.bot === true) return sender
    const known = tg.knownUser(sender.id)
    return known ? { ...sender, accessHash: known.accessHash } : sender
  }

  /** A message as the wire carries it: a group's keeps who wrote it and whether it is to the owner; a channel's and a one-to-one chat's carry neither. */
  function wireMessage(m: PortMessage, chat: TelegramChat): TelegramMessage {
    const group = chat.kind === 'group'
    return {
      chatId: m.chatId,
      id: m.id,
      at: m.at,
      out: m.out,
      text: m.text,
      ...(m.editedAt && { editedAt: m.editedAt }),
      ...(group && m.sender && !m.out && { sender: withAccessHash(m.sender.name === '' && m.sender.bot === undefined ? (people.get(m.sender.id) ?? m.sender) : m.sender) }),
      ...(group && !m.out && m.mentionsMe && { mentionsMe: true }),
      ...(group && !m.out && m.replyTo !== undefined && { replyTo: m.replyTo }),
      // The file's facts, from the message alone: the bytes are fetched later, only if the space asks.
      ...(m.media && { media: m.media }),
    }
  }

  /**
   * THE ONE WAY OUT. Filters, pages, pushes, and moves the stored positions when the space has taken the last call. Answers how many messages the space stored, and how many
   * one-to-one messages could not be filed because nobody could say who the chat is with (`withheld`): when there are any the positions are NOT sent or kept, so they never pass a
   * message that was not pushed (a restart, or the caller's catch-up, asks for them again from the positions that are stored). A message in a group or channel the dialog list
   * cannot describe (one the owner left, one Telegram marks forbidden) is left out with a count in the log and never held back: it would otherwise stop every position for ever.
   */
  async function flush(b: Batch): Promise<{ stored: number; withheld: number }> {
    const messages = b.messages.filter((m) => carried(m.chatId))
    for (const m of messages) {
      remember(m.person)
      remember(m.sender)
    }
    const edits = b.edits.filter((e) => carried(e.chatId))
    // A deletion with a chat is held to the same filter. One without a chat names ids alone: it can name nothing the space was ever given from the service chat.
    const deletions = b.deletions.filter((d) => d.chatId === undefined || carried(d.chatId))
    const reads = (b.reads ?? []).filter((r) => carried(r.chatId))

    // Who each message is in. A chat the dialog list does not hold, whose message came with no person, is looked up by reading the list again, at most once per flush.
    const filed: { m: PortMessage; chat: TelegramChat }[] = []
    let withheld = 0
    let unknownChats = 0
    let refreshed = false
    // A live message from another person may ring, unless the chat is muted: the dialog list is read again when it is a minute old, so a mute made since is not missed. A failure is not
    // fatal (the mute held is the one from before), but a login that ended is.
    if (b.live && messages.some((m) => !m.out) && clock.now() - chatCacheAt >= chatCacheMaxMs) {
      try {
        await refreshChats()
        refreshed = true
      } catch (e) {
        if (e instanceof LoginEndedError) throw e
        log(`could not read the chat list to check for mutes: ${(e as Error).message.slice(0, 80)}`)
      }
    }
    for (const m of messages) {
      let chat = wireChat(m, b.mirror)
      if (!chat && !refreshed) {
        refreshed = true
        await refreshChats()
        chat = wireChat(m, b.mirror)
      }
      if (chat) filed.push({ m, chat })
      else if (isChatGroupId(m.chatId)) unknownChats += 1
      else withheld += 1
    }
    if (unknownChats > 0) log(`${unknownChats} message(s) are in a group or channel the chat list does not describe; left out`)
    const carry = withheld === 0 ? b.position : undefined
    const chatCarry = withheld === 0 ? b.chatPositions : undefined
    const backCarry = withheld === 0 && b.backRead && b.backRead.length > 0 ? b.backRead.slice(0, LIMITS.chatsPerPush) : undefined
    const filesCarry = withheld === 0 && b.mediaRead && b.mediaRead.length > 0 ? b.mediaRead.slice(0, LIMITS.chatsPerPush) : undefined
    if (withheld > 0) log(`${withheld} message(s) could not be filed (the chat is with nobody Telegram has described yet); the positions stay where they are`)

    // Events in calls under the door's bounds: at most 500 edits and 500 deletions, 100 ids in a deletion; the positions ride in the last call.
    const splitDeletions: TelegramDeletion[] = deletions.flatMap((d) =>
      chunks(d.ids, LIMITS.idsPerDeletion).map((ids) => ({ ...(d.chatId !== undefined && { chatId: d.chatId }), ids, at: d.at })),
    )
    const editChunks = chunks<TelegramEdit>(edits, LIMITS.eventsPerCall)
    const deletionChunks = chunks(splitDeletions, LIMITS.eventsPerCall)
    const readChunks = chunks<TelegramRead>(reads, LIMITS.eventsPerCall)
    const eventCalls = Math.max(editChunks.length, deletionChunks.length, readChunks.length)
    // A position for a supergroup or channel rides in the last call; more than the door takes at once go in calls of their own after it.
    const positionChunks = chunks(Object.entries(chatCarry ?? {}), LIMITS.chatsPerPush).map((e) => Object.fromEntries(e))
    const [firstPositions, ...morePositions] = positionChunks

    const pages = chunks(filed, batchMessages)
    if (pages.length === 0 && eventCalls === 0 && !carry && !firstPositions && !backCarry && !filesCarry) return { stored: 0, withheld }
    if (pages.length === 0 && eventCalls === 0) pages.push([])

    let stored = 0
    for (const [n, page] of pages.entries()) {
      const chats = new Map<string, TelegramChat>()
      const kept: TelegramMessage[] = []
      for (const { m, chat } of page) {
        chats.set(m.chatId, chat)
        kept.push(wireMessage(m, chat))
      }
      const last = n === pages.length - 1 && eventCalls === 0
      const body: TelegramPush = {
        account: { id: o.account },
        ...(b.mirror && { mirror: true }),
        ...(b.live && { live: true }),
        chats: [...chats.values()],
        messages: kept,
        ...(last && carry && { position: wire(carry) }),
        ...(last && firstPositions && { chatPositions: firstPositions }),
        // The marker rides with the last page of messages, so it is never stored before the messages it stands for.
        ...(n === pages.length - 1 && backCarry && { backRead: backCarry }),
        ...(n === pages.length - 1 && filesCarry && { mediaRead: filesCarry }),
      }
      stored += (await deliver(() => space.push(body))).stored
    }
    for (let i = 0; i < eventCalls; i++) {
      const last = i === eventCalls - 1
      const body: TelegramEvents = {
        account: { id: o.account },
        edits: editChunks[i] ?? [],
        deletions: deletionChunks[i] ?? [],
        ...((readChunks[i]?.length ?? 0) > 0 && { reads: readChunks[i] }),
        ...(last && carry && { position: wire(carry) }),
        ...(last && firstPositions && { chatPositions: firstPositions }),
      }
      await deliver(() => space.events(body))
    }
    for (const rest of morePositions) await deliver(() => space.push({ account: { id: o.account }, chats: [], messages: [], chatPositions: rest }))
    if (carry) position = carry
    for (const [id, pts] of Object.entries(chatCarry ?? {})) chatPos.set(id, Math.max(chatPos.get(id) ?? 0, pts))
    for (const id of backCarry ?? []) backRead.add(id)
    return { stored, withheld }
  }

  // ─── reading Telegram into the space ───────────────────────────────

  /** The chats worth reading: a person, a bot, a group or a channel, carried. */
  const readable = (chats: PortChat[]): PortChat[] => chats.filter((c) => c.kind !== 'other' && carried(c.id))

  const fillSince = (): string => new Date(clock.now() - fillDays * 86_400_000).toISOString()

  /**
   * Read the chats and push them as a mirror. `newest` (from the space) limits each chat to what is newer than the newest message the space holds, and skips a chat with nothing newer:
   * that is the read-through. Without it, it is the first fill: the last `fillDays` days of every chat. The account's position stored is the one taken BEFORE the reading, and so is each
   * supergroup's and channel's (the dialog's, read with the list).
   */
  async function readChats(newest: Record<string, number> | null): Promise<void> {
    const before = await o.state()
    await refreshChats()
    const since = fillSince()
    const messages: PortMessage[] = []
    const chatPositions: Record<string, number> = {}
    // The basic groups read (the fill reads each one's 30 days): they need no back-read later.
    const read: string[] = []
    let chatsRead = 0
    for (const chat of readable([...chatCache.values()])) {
      const held = newest?.[chat.id] ?? 0
      if (newest && chat.topMessageId <= held) continue
      if (!newest && chat.topMessageAt !== null && chat.topMessageAt < since) continue
      chatsRead += 1
      messages.push(...(await tg.history(chat, { minId: held, since, max: 5000 })))
      if (keepsOwnPosition(chat) && chat.pts !== undefined) chatPositions[chat.id] = chat.pts
      if (isBasicGroup(chat)) read.push(chat.id)
    }
    const { stored, withheld } = await flush({ mirror: true, messages, edits: [], deletions: [], position: before, chatPositions, backRead: read })
    log(`${newest ? 'read-through' : 'first fill'}: ${chatsRead} chat(s), ${messages.length} message(s) read, ${stored} stored`)
    // Chats read from the dialog list are all known; a message that still cannot be filed is a bug to surface, not a position to store past it.
    if (withheld > 0) throw new Error(`${withheld} message(s) read from the chats could not be filed; exiting so the supervisor reads them again`)
  }

  /** Read one group or channel, from the newest message the space holds, and store its own position as the dialog list gave it (taken before the reading) when it has one. */
  async function readOneChat(chat: PortChat, held: number): Promise<void> {
    const messages = await tg.history(chat, { minId: held, since: fillSince(), max: 5000 })
    const { stored, withheld } = await flush({
      mirror: true,
      messages,
      edits: [],
      deletions: [],
      ...(chat.pts !== undefined && { chatPositions: { [chat.id]: chat.pts } }),
      ...(isBasicGroup(chat) && { backRead: [chat.id] }),
    })
    log(`read one ${chat.kind}: ${messages.length} message(s) read, ${stored} stored`)
    if (withheld > 0) throw new Error(`${withheld} message(s) read from a ${chat.kind} could not be filed; exiting so the supervisor reads them again`)
  }

  /**
   * Everything one supergroup or channel did since its own stored position `from`. A gap too long to ask for is a read of the chat; a channel the owner can no longer read is left alone
   * (Telegram says so, and it is not the bridge's to mend).
   */
  async function catchUpChannel(chat: PortChat, from: number, newest: Record<string, number>, live: boolean): Promise<void> {
    let at = from
    for (let step = 1; step <= 100; step++) {
      let changes: Awaited<ReturnType<SyncPort['channelChanges']>>
      try {
        changes = await tg.channelChanges(chat, at)
      } catch (e) {
        const reason = (e as Error).message
        if (e instanceof LoginEndedError) throw e
        if (/CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_FORBIDDEN/.test(reason)) {
          log(`a ${chat.kind} cannot be read any more (${reason.slice(0, 40)}); left alone`)
          return
        }
        if (!/PERSISTENT_TIMESTAMP|PTS_/.test(reason)) throw e
        log(`Telegram would not give a ${chat.kind}'s difference (${reason.slice(0, 60)}); reading it instead`)
        changes = { kind: 'too-long', messages: [], edits: [], deletions: [] }
      }
      if (changes.kind === 'empty') {
        if (changes.next !== undefined && changes.next > at) await flush({ mirror: false, messages: [], edits: [], deletions: [], chatPositions: { [chat.id]: changes.next } })
        return
      }
      if (changes.kind === 'too-long') {
        log(`a ${chat.kind}'s gap is too long to ask for; reading it instead`)
        await readOneChat(chat, newest[chat.id] ?? 0)
        return
      }
      const { stored, withheld } = await flush({
        mirror: false,
        ...(live && { live: true }),
        messages: changes.messages,
        edits: changes.edits,
        deletions: changes.deletions,
        reads: changes.reads ?? [],
        ...(changes.next !== undefined && { chatPositions: { [chat.id]: changes.next } }),
      })
      log(`${chat.kind} catch-up step ${step}: ${changes.messages.length} message(s), ${changes.edits.length} edit(s), ${changes.deletions.length} deletion(s); ${stored} stored`)
      if (withheld > 0) throw new Error(`${withheld} message(s) in a ${chat.kind}'s difference could not be filed; exiting so the supervisor reads them again`)
      if (changes.kind === 'changes' || changes.next === undefined) return
      at = changes.next
    }
    throw new Error('a channel catch-up did not finish in 100 steps')
  }

  /**
   * Every supergroup and channel in the dialog list, each from its OWN stored position. One with no stored position is read when it has something newer than the space holds (a chat
   * with nothing in the last 30 days and nothing stored is left alone: it has nothing to give). The space's positions are read afresh: they are the stored truth.
   */
  async function catchUpChannels(live: boolean): Promise<void> {
    const work = await deliver(() => space.work(o.account, true))
    chatPos = new Map(Object.entries(work.chatPositions ?? {}))
    for (const id of work.backRead ?? []) backRead.add(id)
    const newest = work.newest ?? {}
    await refreshChats()
    const since = fillSince()
    for (const chat of [...chatCache.values()].filter((c) => keepsOwnPosition(c) && carried(c.id))) {
      const stored = chatPos.get(chat.id)
      if (stored !== undefined) {
        if (chat.pts !== undefined && chat.pts <= stored) continue
        await catchUpChannel(chat, stored, newest, live)
      } else {
        const held = newest[chat.id] ?? 0
        const quiet = held === 0 && chat.topMessageAt !== null && chat.topMessageAt < since
        if (chat.topMessageId > held && !quiet) await readOneChat(chat, held)
      }
    }
    await backReadBasicGroups(since)
  }

  /**
   * A basic group's messages are in the account's difference, so a bridge that already holds the account's position never reads the earlier part of one that was filled before groups were
   * carried (the store of live mail already holds a position when this slice is first deployed). Each basic group with something in the last 30 days that is not MARKED as read back (the
   * space keeps the marker, stored with the last page of the read) is read as the first fill reads it: 30 days, from the start, whatever the space already holds of it (a message that came
   * through the start-up difference does not count as a back-read; a repeat is stored once). No position of its own to store: the account's covers it from then on.
   */
  async function backReadBasicGroups(since: string): Promise<void> {
    for (const chat of [...chatCache.values()]) {
      if (!isBasicGroup(chat) || !carried(chat.id) || backRead.has(chat.id)) continue
      const quiet = chat.topMessageAt !== null && chat.topMessageAt < since
      if (chat.topMessageId > 0 && !quiet) await readOneChat(chat, 0)
    }
  }

  /** One supergroup or channel whose live updates have a hole: from its stored position, or read when it has none. */
  async function catchUpBox(box: string): Promise<void> {
    const work = await deliver(() => space.work(o.account, true))
    chatPos = new Map(Object.entries(work.chatPositions ?? {}))
    let chat = chatCache.get(box)
    if (!chat) {
      await refreshChats()
      chat = chatCache.get(box)
    }
    if (!chat || !keepsOwnPosition(chat) || !carried(chat.id)) return
    const stored = chatPos.get(box)
    if (stored !== undefined) await catchUpChannel(chat, stored, work.newest ?? {}, true)
    else await readOneChat(chat, work.newest?.[box] ?? 0)
  }

  /**
   * The account's catch-up from `from`, then each supergroup's and channel's from its own position. `live` is true for a catch-up the live drain starts mid-session (a reconnect, a pts
   * that jumped, a message nobody could name): what it brings happened seconds ago, and the live updates that would have carried it did not arrive, so it may ring (the inbox's hour limit
   * and its collapse of more than three into one bound a burst). The start-up catch-up after the bridge was down is silent, and a read-through (a mirror) never rings.
   */
  async function catchUp(from: Position, live = false): Promise<void> {
    if (await catchUpAccount(from, live)) return
    await catchUpChannels(live)
  }

  /** The account's difference, step by step. True when the gap was too long and the chats were read instead (which reads the supergroups and channels too). */
  async function catchUpAccount(from: Position, live: boolean): Promise<boolean> {
    let at = from
    for (let step = 1; step <= 100; step++) {
      let changes: Awaited<ReturnType<SyncPort['changes']>>
      try {
        changes = await tg.changes(at)
      } catch (e) {
        if (e instanceof LoginEndedError || !/PERSISTENT_TIMESTAMP|DATE_EMPTY|PTS_/.test((e as Error).message)) throw e
        log(`Telegram would not give the difference (${(e as Error).message.slice(0, 60)}); reading the chats instead`)
        changes = { kind: 'too-long', messages: [], edits: [], deletions: [] }
      }
      if (changes.kind === 'empty') {
        log('catch-up: nothing since the stored position')
        return false
      }
      if (changes.kind === 'too-long') {
        log('catch-up: the gap is too long to ask for; reading the chats instead')
        const work = await deliver(() => space.work(o.account, true))
        await readChats(work.newest ?? {})
        return true
      }
      const { stored, withheld } = await flush({ mirror: false, ...(live && { live: true }), messages: changes.messages, edits: changes.edits, deletions: changes.deletions, reads: changes.reads ?? [], ...(changes.next && { position: changes.next }) })
      log(`catch-up step ${step}: ${changes.messages.length} message(s), ${changes.edits.length} edit(s), ${changes.deletions.length} deletion(s); ${stored} stored`)
      // The difference names the people in it, so a message it carries that still cannot be filed is a bug to surface: the position was not stored past it, and a restart asks again.
      if (withheld > 0) throw new Error(`${withheld} message(s) in Telegram's difference could not be filed; exiting so the supervisor reads them again`)
      if (changes.kind === 'changes' || !changes.next) return false
      at = changes.next
    }
    throw new Error('catch-up did not finish in 100 steps')
  }

  // ─── live ──────────────────────────────────────────────────────────

  const queue: Change[] = []
  let wake: (() => void) | null = null
  tg.onChange((c) => {
    queue.push(c)
    wake?.()
  })

  /** Wait for a live update or for `ms`. */
  const waitForChange = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      wake = () => {
        wake = null
        resolve()
      }
      void clock.sleep(ms, signal).then(() => {
        wake = null
        resolve()
      })
    })

  /**
   * A supergroup's or channel's update in a drain: where its position stands once it is in. The position moves only when the update follows on from the last one (its pts is the last
   * pts plus the positions it took); an update that jumps ahead, or comes for a channel whose position the bridge does not hold, ends that channel's line (`gapped`), and its catch-up
   * fetches the rest. The update's content is still pushed: a repeat is stored once.
   */
  function followBox(c: Change & { box: string }, line: Map<string, number>, positions: Record<string, number>, gapped: Set<string>): void {
    if (c.type === 'gap') {
      gapped.add(c.box)
      return
    }
    if (gapped.has(c.box)) return
    const expect = line.get(c.box)
    if (expect === undefined) {
      gapped.add(c.box)
      return
    }
    if (c.pts === null || c.ptsCount === null) return
    const follows = expect + c.ptsCount
    if (c.pts > follows) gapped.add(c.box)
    // Equal: the next one in line. Less: already covered by the position; it moves nothing.
    else if (c.pts === follows) {
      line.set(c.box, c.pts)
      positions[c.box] = c.pts
    }
  }

  async function drain(): Promise<void> {
    if (queue.length > maxQueued) throw new Error(`${queue.length} updates are waiting for the space; exiting so the supervisor reads them again from the stored position`)
    const taken = queue.splice(0, queue.length)
    const batch: Batch = { mirror: false, live: true, messages: [], edits: [], deletions: [], reads: [] }
    // The position moves only along an unbroken line: each update must follow on from the one before it (its pts is the last pts plus the positions it took), as Telegram's own
    // rule is, and the account's line and each supergroup's and channel's are separate. GramJS does not fill a hole itself, so an update that jumps ahead, `updatesTooLong`, a
    // connection that came back, or an update that could not be read ends the line here: what came before it is pushed with its position, and the rest is read again from that position
    // by a catch-up, which has everything since.
    let expect = position?.pts ?? null
    let date = position?.date ?? 0
    let gap: string | null = null
    const line = new Map(chatPos)
    const chatPositions: Record<string, number> = {}
    const gapped = new Set<string>()
    for (const c of taken) {
      if (c.box !== undefined) {
        followBox(c as Change & { box: string }, line, chatPositions, gapped)
      } else {
        if (c.type === 'gap') {
          gap = c.reason
          break
        }
        if (expect !== null && c.pts !== null && c.ptsCount !== null) {
          const follows = expect + c.ptsCount
          if (c.pts > follows) {
            gap = `the account's updates jumped from ${expect} to ${c.pts}`
            break
          }
          // Equal: the next one in line. Less: already covered by the position (the catch-up had it); it is pushed again, stored once, and moves nothing.
          if (c.pts === follows) expect = c.pts
        }
        date = Math.max(date, c.date)
      }
      if (c.type === 'message') batch.messages.push(c.message)
      else if (c.type === 'edit') batch.edits.push(c.edit)
      else if (c.type === 'delete') batch.deletions.push(c.deletion)
      else if (c.type === 'read') batch.reads?.push(c.read)
    }
    if (position && expect !== null && expect > position.pts) batch.position = { pts: expect, qts: position.qts, date, seq: position.seq }
    if (Object.keys(chatPositions).length > 0) batch.chatPositions = chatPositions
    const { stored, withheld } = await flush(batch)
    if (stored > 0 || batch.edits.length > 0 || batch.deletions.length > 0 || (batch.reads?.length ?? 0) > 0) {
      log(`live: ${batch.messages.length} message(s), ${batch.edits.length} edit(s), ${batch.deletions.length} deletion(s), ${batch.reads?.length ?? 0} read mark(s); ${stored} stored`)
    }
    // A message that could not be filed (its chat is with nobody the dialog list has yet) held the position back: Telegram's difference has the person with it.
    if (gap === null && withheld > 0) gap = 'a message came from a chat the bridge could not name'
    if (gap !== null) {
      log(`live updates cannot be trusted past this point (${gap}); catching up from the stored position`)
      if (position === null) throw new Error('a gap in the live updates before any position was stored')
      await catchUp(position, true)
    } else if (gapped.size > 0) {
      log(`live updates of ${gapped.size} supergroup(s) or channel(s) cannot be trusted past this point; catching up from their stored positions`)
      for (const box of gapped) await catchUpBox(box)
    }
  }

  async function liveLoop(): Promise<void> {
    while (!signal.aborted) {
      if (queue.length === 0) await waitForChange(workEveryMs)
      if (signal.aborted) return
      if (queue.length > 0) await drain()
    }
  }

  /**
   * The heartbeat: the space is asked for work, and does what it owes Telegram: read marks (the owner opened the chat in the space and saw up to message N), sends, files and chats to read for them. The outcomes are
   * reported afterwards, and a space that does not take them only means the work is offered again (a read mark twice is a read mark once).
   *
   * WHEN it asks is the held connection's to say (src/push.ts): on the space's nudge, at once on every connection, once a minute while the connection is up, and every `workEveryMs` while it is down or when there is none
   * (an older space, or the switch off), which is the old heartbeat unchanged. An answer that gave the bridge new work to do (a read mark or a send it began, a file or a chat to read that it did not hold) is followed by another ask at the old pace, and so is a taken outcome (`push.again`), so a drain that goes a few chats at a time goes at the pace it always did, while an answer that only offers again what the bridge holds (a file being downloaded) is followed by the minute;
   * a space that did not answer is asked again at that pace too. Every ask is counted by reason, and the counts are logged every ten minutes and when the bridge stops: numbers, never what a message said.
   */
  async function heartbeat(): Promise<void> {
    const asks: Partial<Record<AskReason, number>> = {}
    let countedFrom = clock.now()
    const sayAsks = () => {
      const counts = Object.entries(asks)
        .map(([reason, n]) => `${reason}=${n}`)
        .join(' ')
      if (counts !== '') log(`asks of the space since ${new Date(countedFrom).toISOString().slice(11, 19)}: ${counts}`)
      for (const k of Object.keys(asks)) delete asks[k as AskReason]
      countedFrom = clock.now()
    }
    let more = false
    try {
      while (!signal.aborted) {
        let reason: AskReason
        if (o.push) {
          const next = await o.push.next(more)
          if (next === 'stop') return
          reason = next
        } else {
          await clock.sleep(workEveryMs, signal)
          if (signal.aborted) return
          reason = 'poll'
        }
        asks[reason] = (asks[reason] ?? 0) + 1
        if (clock.now() - countedFrom >= ASKS_LOGGED_EVERY_MS) sayAsks()
        try {
          const asked = clock.now()
          const work = await space.work(o.account)
          // The next ask comes at the old pace only if this answer gave the bridge something to DO: a file or a chat to read that it did not already hold, or a read mark or a send it began. An answer that offers again what it
          // holds (a file being downloaded, a chat being read) is followed by the minute's net; what the bridge finishes asks again once (`push.again`).
          const newFiles = noteMedia(work.owed ?? [])
          const newReads = noteReread(work.mediaRead ?? [])
          const outcomes: TelegramOutcome[] = []
          try {
            const attempted = await doOwed(work.owed ?? [], outcomes, asked)
            more = newFiles || newReads || attempted > 0
          } catch (e) {
            // A send that was not answered ends the process; what was done before it is still told to the space (best effort: a repeat is harmless).
            if (e instanceof SendUnanswered && outcomes.length > 0) await space.outcomes(o.account, outcomes).catch(() => undefined)
            throw e
          }
          if (outcomes.length > 0) await space.outcomes(o.account, outcomes)
        } catch (e) {
          if (!(e instanceof Retryable)) throw e
          // The space did not answer: asked again at the old pace, not after a minute of waiting for a nudge it may not have been able to send.
          more = true
          log(`${e.message}`)
        }
      }
    } finally {
      sayAsks()
    }
  }

  /** Telegram's answers that no retry will change: the chat is gone, closed to us, or the mark names nothing. Anything else is tried again a few times. */
  const PERMANENT = /^(PEER_ID_INVALID|CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ID_INVALID|CHAT_FORBIDDEN|MSG_ID_INVALID|MESSAGE_ID_INVALID|USER_BANNED_IN_CHANNEL|CHANNEL_PUBLIC_GROUP_NA)$/
  const MARK_ATTEMPTS = 5
  /** How many times each (chat, message) mark has failed for a reason that might pass; in memory only. */
  const markTries = new Map<string, number>()

  /** Telegram's short error code, if the library gave one in the usual shape; never a message's text. */
  const codeOf = (e: unknown): string | undefined => {
    const m = (e as { errorMessage?: unknown } | undefined)?.errorMessage
    return typeof m === 'string' && /^[A-Za-z0-9_]{3,60}$/.test(m) ? m : undefined
  }

  /**
   * Do what the space owes Telegram: read marks and sends. A read mark is exactly `upTo`, as the space said, and goes to the chat through the dialog list's own description of it (its kind and
   * access hash); a chat the list does not hold, or one that is never carried, is refused for good. A refusal Telegram will not change is reported as failed; a passing trouble (a flood wait, a
   * dropped connection) is left for the next request, and given up on after a few (the dialog list not answering is one of them). A login that ended ends the bridge, as everywhere. The dialog list
   * is read at most once per call.
   *
   * `messages.ReadHistory` takes a position of the account's, which Telegram does not announce to the session that asked: it is put into the live line here, so the next update does not look like
   * a jump past a hole and set off a catch-up. A send takes one too (its answer carries it), and is put there the same way.
   *
   * A SEND is the one thing here that is outward-facing and cannot be taken back, so it is held to what the space offered and nothing more: only the words and the chat the space named, only a chat
   * the bridge carries (never Telegram's service chat or the owner's Saved Messages), never a channel, at most what Telegram takes in a message, and always under the random id the space made and stored
   * with it. Telegram stores a message sent twice under one random id once, so a send whose answer was lost is simply tried again with the same id on the next request (the space offers it for five
   * minutes and then no more): the bridge never decides for itself to send again, and it never reports an outcome it does not know. An answer Telegram will not change is reported as a failure and
   * the draft goes back to the owner; anything else is left unreported.
   */
  async function doOwed(owed: readonly TelegramOwed[], outcomes: TelegramOutcome[], asked: number): Promise<number> {
    let attempted = 0
    const keyOf = (i: { chatId: string; upTo: number }): string => `${i.chatId}:${i.upTo}`
    // A try is counted for a mark as long as the space still owes that very mark; one it replaced with a newer mark, or settled, is forgotten.
    const owedNow = new Set(owed.flatMap((i) => (i.kind === 'read' ? [keyOf(i)] : [])))
    for (const key of [...markTries.keys()]) if (!owedNow.has(key)) markTries.delete(key)
    let listed = false
    let listError: unknown = null
    /** The chat as the dialog list describes it, read at most once per call; null when the list has no such chat. A list that does not answer is a passing trouble, thrown. */
    const chatFor = async (chatId: string): Promise<PortChat | null> => {
      let chat = chatCache.get(chatId)
      if (!chat && !listed) {
        listed = true
        try {
          await refreshChats()
        } catch (e) {
          listError = e
        }
        chat = chatCache.get(chatId)
      }
      // The dialog list did not answer: the chat is not known to be missing, so this is a passing trouble like any other.
      if (!chat && listError !== null) throw listError
      return chat && chat.kind !== 'other' ? chat : null
    }
    const queuePosition = (p: { pts: number | null; ptsCount: number | null; box?: string | undefined } | null): void => {
      if (!p || p.pts === null || p.ptsCount === null) return
      queue.push({ type: 'pts', pts: p.pts, ptsCount: p.ptsCount, date: Math.floor(clock.now() / 1000), ...(p.box !== undefined && { box: p.box }) })
      wake?.()
    }
    for (const item of owed) {
      if (item.kind === 'media') continue // fetched apart from the heartbeat (`mediaLoop`)
      if (item.kind === 'send') {
        // The sends of one pass run one after another, and a picture ahead of this one can take minutes (a fetch, an upload, a send, each with its own limit). The space said how long this offer has left when it
        // answered; once that has passed since the bridge asked, the offer is over (the space has stopped making it, and `SEND_IN_FLIGHT_MS` counts on nothing starting after it), so nothing is started.
        if (item.leftMs !== undefined && clock.now() - asked >= item.leftMs) {
          log('send: its offer ran out while the sends ahead of it were done; not sent')
          continue
        }
        attempted++
        await doSend(item, outcomes, chatFor, queuePosition)
        continue
      }
      const key = keyOf(item)
      const failed = (reason: string): void => {
        markTries.delete(key)
        outcomes.push({ kind: 'read', chatId: item.chatId, upTo: item.upTo, ok: false, reason })
      }
      attempted++
      if (!carried(item.chatId)) {
        failed('NOT_CARRIED')
        continue
      }
      try {
        const chat = await chatFor(item.chatId)
        if (!chat) {
          failed('UNKNOWN_CHAT')
          continue
        }
        const affected = await tg.markRead(chat, item.upTo)
        queuePosition(affected ? { pts: affected.pts, ptsCount: affected.ptsCount } : null)
        markTries.delete(key)
        outcomes.push({ kind: 'read', chatId: item.chatId, upTo: item.upTo, ok: true })
        log(`read mark: a ${chat.kind} chat marked read`)
      } catch (e) {
        if (e instanceof LoginEndedError) throw e
        const code = codeOf(e)
        const tries = (markTries.get(key) ?? 0) + 1
        if (code !== undefined && PERMANENT.test(code)) failed(code)
        else if (tries >= MARK_ATTEMPTS) failed(code ?? 'GAVE_UP')
        else {
          markTries.set(key, tries)
          log(`read mark: Telegram did not take it (${code ?? 'no code'}), try ${tries} of ${MARK_ATTEMPTS}`)
        }
      }
    }
    return attempted
  }


  // ─── photos and voice notes the space asked for ─────────

  type MediaItem = Extract<TelegramOwed, { kind: 'media' }>
  const mediaKey = (i: { chatId: string; id: number }): string => `${i.chatId}:${i.id}`
  /** In order, the files to fetch; and the keys queued or being fetched, so a work request that offers the same file again while it is in hand adds nothing. */
  const mediaQueue: MediaItem[] = []
  const mediaKnown = new Set<string>()
  /** Files fetched in the last minute, by time: the work request in flight when one was uploaded may still list it, and fetching it again would only be refused. */
  const mediaDone = new Map<string, number>()
  /** How many times a file has failed for a reason that might pass; in memory only, forgotten when the space stops offering the file. */
  const mediaTries = new Map<string, number>()
  const MEDIA_ATTEMPTS = 5
  const MEDIA_DONE_REMEMBERED_MS = 60_000
  /** A download of up to 50 MB (a video; 10 MB for anything else) over the bridge's line: five minutes, after which it counts as a passing trouble. Nothing outward-facing is pending behind it, so the process need not end. */
  const MEDIA_TIMEOUT_MS = 300_000
  let wakeMedia: (() => void) | null = null

  /** Note what the space offers for download: queue what is new, and forget the tries and the done marks of what it no longer offers. */
  function noteMedia(owed: readonly TelegramOwed[]): boolean {
    const items = owed.filter((i): i is MediaItem => i.kind === 'media')
    const offered = new Set(items.map(mediaKey))
    for (const key of [...mediaTries.keys()]) if (!offered.has(key)) mediaTries.delete(key)
    for (const [key, at] of [...mediaDone]) if (clock.now() - at > MEDIA_DONE_REMEMBERED_MS) mediaDone.delete(key)
    let queued = false
    for (const item of items) {
      const key = mediaKey(item)
      if (mediaKnown.has(key) || mediaDone.has(key)) continue
      mediaKnown.add(key)
      mediaQueue.push(item)
      queued = true
    }
    if (mediaQueue.length > 0) wakeMedia?.()
    return queued
  }

  // ─── the files of messages the space stored before it knew they had any ─────

  /**
   * An older bridge sent no message's file with the message, so a space may hold messages whose files it was never told of. It asks for each chat to be read again for its files
   * (`work.mediaRead`, a few chats at a time, once per chat: the marker rides with the push). The last 30 days of the chat are read and the messages that carry a file are pushed as a mirror (which changes nothing
   * of a message the space holds but its file's entry, and files one it does not hold as a read-through does); the space then owes the bytes of the ones it copies, and `mediaLoop` fetches them as any other.
   * Only a person's chat or a group is read: a bot's and a channel's files are never copied, so there is nothing to ask for, and the marker is simply set. Read apart from the heartbeat, with the media loop.
   */
  const rereadQueue: string[] = []
  const rereadKnown = new Set<string>()
  const rereadTries = new Map<string, number>()
  /**
   * Chats done with in this run, read or given up on: a work answer that crossed the push that marked one, or one that names a chat the bridge has settled, never queues it for a second read. A chat given up on
   * after five failures is MARKED in the space (a push of no messages), so it stops holding one of the few slots the space names at a time; its files are not read again after that.
   */
  const rereadSettled = new Set<string>()
  const REREAD_ATTEMPTS = 5
  const REREAD_TIMEOUT_MS = 120_000

  function noteReread(chatIds: readonly string[]): boolean {
    let queued = false
    for (const id of chatIds) {
      if (rereadKnown.has(id) || rereadSettled.has(id)) continue
      rereadKnown.add(id)
      rereadQueue.push(id)
      queued = true
    }
    if (rereadQueue.length > 0) wakeMedia?.()
    return queued
  }

  async function doReread(chatId: string): Promise<void> {
    try {
      // Never the service chat or Saved Messages: the space does not hold them and is never asked for them, so there is no marker to set.
      if (!carried(chatId)) {
        rereadSettled.add(chatId)
        return
      }
      let chat = chatCache.get(chatId)
      if (!chat) {
        await refreshChats()
        chat = chatCache.get(chatId)
      }
      const wanted = chat !== undefined && (chat.kind === 'user' || chat.kind === 'group') ? chat : undefined
      const withFiles: PortMessage[] = wanted
        ? (await clock.timeout(tg.history(wanted, { minId: 0, since: fillSince(), max: 5000 }), REREAD_TIMEOUT_MS, 'a read of a chat')).filter((m) => m.media !== undefined)
        : []
      const { stored, withheld } = await flush({ mirror: true, messages: withFiles, edits: [], deletions: [], mediaRead: [chatId] })
      if (withheld > 0) throw new Error('a message with a file could not be filed')
      rereadTries.delete(chatId)
      rereadSettled.add(chatId)
      log(`media re-read: ${wanted ? `${withFiles.length} message(s) with a file in a ${wanted.kind} chat, ${stored} not held before` : 'a chat whose files are never copied, marked'}`)
    } catch (e) {
      if (e instanceof LoginEndedError || e instanceof Permanent) throw e
      const tries = (rereadTries.get(chatId) ?? 0) + 1
      rereadTries.set(chatId, tries)
      if (tries >= REREAD_ATTEMPTS) {
        rereadSettled.add(chatId)
        rereadTries.delete(chatId)
        // Marked with a push of no messages, so the chat gives its slot to the next one; the space not answering is waited out as for any push.
        await flush({ mirror: true, messages: [], edits: [], deletions: [], mediaRead: [chatId] })
        log(`media re-read: a chat could not be read for its files after ${tries} tries; marked as done, its earlier files are not read again`)
      } else {
        log(`media re-read: a chat could not be read for its files yet (${codeOf(e) ?? (e instanceof Retryable ? 'the space did not answer' : 'no answer')}), try ${tries} of ${REREAD_ATTEMPTS}`)
      }
    }
  }

  /** Tell the space a file will never be copied. A space that does not take it only means the file is offered again. */
  async function leaveMedia(item: MediaItem, reason: TelegramMediaRefusal): Promise<void> {
    mediaTries.delete(mediaKey(item))
    try {
      await space.outcomes(o.account, [{ kind: 'media', chatId: item.chatId, id: item.id, ok: false, reason }])
    } catch (e) {
      if (e instanceof Permanent) throw e
      log(`could not tell the space a file will not be copied: ${(e as Error).message}`)
    }
  }

  /**
   * One file the space asked for: read the message again, download its photo or voice note if it is within the limit, and hand the bytes to the space. The message is long since stored; nothing here can touch it.
   * A file Telegram no longer has, or one larger than the limit, is reported to the space so it stops asking. A trouble that may pass (no answer, a dropped connection, the space not answering) is left for the
   * next offer and given up on after five tries; a login that ended ends the bridge, as everywhere. Only a photo or a voice note, and never from Telegram's service chat or Saved Messages.
   */
  async function doMedia(item: MediaItem): Promise<void> {
    const key = mediaKey(item)
    if (!carried(item.chatId)) return leaveMedia(item, 'gone')
    try {
      let chat = chatCache.get(item.chatId)
      if (!chat) {
        await refreshChats()
        chat = chatCache.get(item.chatId)
      }
      if (!chat || chat.kind === 'other') return await leaveMedia(item, 'gone')
      // The space never owes a channel's media; the bridge would not fetch it if it did.
      if (chat.kind === 'channel') return await leaveMedia(item, 'failed')
      const got = await clock.timeout(tg.fetchMedia(chat, item.id, telegramFileMax(item.mediaKind)), MEDIA_TIMEOUT_MS, 'a download')
      if (!got.ok) return await leaveMedia(item, got.reason)
      try {
        await space.media(o.account, item.chatId, item.id, got.bytes)
      } catch (e) {
        if (!(e instanceof Permanent)) throw e
        // 409: the space is not waiting for this file any more (it was kept, or its message was deleted); 413: it is over what the door takes. Neither is a bug to end the process for.
        if (e.status === 413) return await leaveMedia(item, 'too-large')
        if (e.status !== 409) return await leaveMedia(item, 'failed')
      }
      mediaTries.delete(key)
      mediaDone.set(key, clock.now())
      log(`media: a ${item.mediaKind} of a ${chat.kind} chat copied`)
    } catch (e) {
      if (e instanceof LoginEndedError) throw e
      const code = codeOf(e)
      if (code !== undefined && PERMANENT.test(code)) return await leaveMedia(item, 'gone')
      const tries = (mediaTries.get(key) ?? 0) + 1
      if (tries >= MEDIA_ATTEMPTS) return await leaveMedia(item, 'failed')
      mediaTries.set(key, tries)
      log(`media: a ${item.mediaKind} could not be copied yet (${code ?? (e instanceof Retryable ? 'the space did not answer' : 'no answer')}), try ${tries} of ${MEDIA_ATTEMPTS}`)
    }
  }

  /** Fetches the files the space asked for, one at a time, apart from the heartbeat: a download must never make the bridge look silent. */
  async function mediaLoop(): Promise<void> {
    while (!signal.aborted) {
      const reread = rereadQueue.shift()
      if (reread !== undefined) {
        try {
          await doReread(reread)
        } finally {
          rereadKnown.delete(reread)
        }
        o.push?.again()
        continue
      }
      const item = mediaQueue.shift()
      if (item === undefined) {
        await new Promise<void>((resolve) => {
          wakeMedia = () => {
            wakeMedia = null
            resolve()
          }
          void clock.sleep(5000, signal).then(() => {
            wakeMedia = null
            resolve()
          })
        })
        continue
      }
      try {
        await doMedia(item)
      } finally {
        mediaKnown.delete(mediaKey(item))
      }
      o.push?.again()
    }
  }

  /** Telegram's answers to a send that mean it did NOT go out and no repeat will change that. Anything else is left unreported and offered again with the same random id. */
  const SEND_PERMANENT =
    /^(PEER_ID_INVALID|CHAT_WRITE_FORBIDDEN|CHAT_RESTRICTED|CHAT_ADMIN_REQUIRED|CHAT_FORBIDDEN|CHAT_ID_INVALID|USER_IS_BLOCKED|YOU_BLOCKED_USER|USER_PRIVACY_RESTRICTED|INPUT_USER_DEACTIVATED|PEER_FLOOD|USER_RESTRICTED|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE|CHANNEL_INVALID|MESSAGE_TOO_LONG|MESSAGE_EMPTY|CHAT_SEND_PLAIN_FORBIDDEN|CHAT_SEND_PHOTOS_FORBIDDEN|CHAT_SEND_MEDIA_FORBIDDEN|PHOTO_INVALID_DIMENSIONS|PHOTO_SAVE_FILE_INVALID|PHOTO_EXT_INVALID|IMAGE_PROCESS_FAILED|MEDIA_CAPTION_TOO_LONG|MEDIA_EMPTY|BAD_PICTURE)$/
  /** An error carrying one of the bridge's own codes, so it is reported by the same path as Telegram's (a picture the bridge will not send). */
  const refusal = (code: string): Error => Object.assign(new Error(code), { errorMessage: code })
  /** Whether the space's offer of a picture is one the bridge will act on at all: a PNG or a JPEG, not empty, within the send limit. */
  const sendablePicture = (p: TelegramPictureFacts): boolean =>
    (TELEGRAM_PICTURE_TYPES as readonly string[]).includes(p.type) && p.size > 0 && p.size <= TELEGRAM_PICTURE_MAX_BYTES
  /**
   * A picture send, in order: fetch the bytes on the door's seventh call, check them by their own first bytes and their length, upload them, send them as a photo. Each step is bounded (a minute for the fetch and for the
   * upload, the send's own 30 seconds), and the three fail differently, because what each leaves behind differs:
   *  - A fetch the space refuses means the send is no longer offered: nothing is sent and nothing is reported (null). A fetch that does not answer is a passing trouble, left for the next offer (null).
   *  - An upload that does not finish ends the PROCESS, as an unanswered send does: GramJS retries a part by itself when the connection drops, with no end of its own. Nothing outward-facing has happened (uploaded
   *    parts are visible to no one until a send names them), and the space offers the same send again under the same random id.
   *  - The photo's send is the send: unanswered ends the process, and an answer is read by `sentOf` as for words.
   */
  async function sendPictureOf(
    item: Extract<TelegramOwed, { kind: 'send' }>,
    picture: TelegramPictureFacts,
    chat: PortChat,
  ): Promise<SentMessage | null> {
    let got: Awaited<ReturnType<SpacePort['picture']>>
    try {
      got = await clock.timeout(space.picture(o.account, item.messageId, item.randomId), SEND_FETCH_TIMEOUT_MS, 'a picture fetch')
    } catch (e) {
      if (e instanceof Permanent) throw e
      log('send: could not fetch the picture yet; it will be offered again')
      return null
    }
    if (!got.ok) {
      log('send: the space is no longer offering that picture; nothing was sent')
      return null
    }
    // By its own bytes, again here: the space checked them, and the bridge does not take its word for what it uploads to Telegram as the owner.
    if (got.bytes.length !== picture.size || sniffPicture(got.bytes) !== picture.type) throw refusal('BAD_PICTURE')
    let uploaded: UploadedPicture
    try {
      uploaded = await clock.timeout(tg.uploadPicture(got.bytes), SEND_UPLOAD_TIMEOUT_MS, 'a picture upload')
    } catch (e) {
      if (e instanceof LoginEndedError || codeOf(e) !== undefined) throw e
      log('send: the picture upload did not finish; exiting so no part stays in flight in the library')
      throw new SendUnanswered('upload')
    }
    return clock.timeout(tg.sendPhoto(chat, uploaded, item.text, item.randomId), SEND_TIMEOUT_MS, 'a send')
  }
  /** One send the space owes. See `doOwed`. */
  async function doSend(
    item: Extract<TelegramOwed, { kind: 'send' }>,
    outcomes: TelegramOutcome[],
    chatFor: (chatId: string) => Promise<PortChat | null>,
    queuePosition: (p: { pts: number | null; ptsCount: number | null; box?: string | undefined } | null) => void,
  ): Promise<void> {
    const failed = (reason: string): void => {
      outcomes.push({ kind: 'send', messageId: item.messageId, randomId: item.randomId, ok: false, reason })
    }
    // The locks, in the order they matter: Telegram's service chat and Saved Messages first (a login code's chat, and the owner's own), then a text Telegram would refuse.
    if (!carried(item.chatId)) return failed('NOT_CARRIED')
    const picture = item.picture
    if (picture === undefined) {
      if (item.text.trim() === '') return failed('MESSAGE_EMPTY')
      if (item.text.length > TELEGRAM_TEXT_MAX) return failed('MESSAGE_TOO_LONG')
    } else {
      // Under a picture the words are a caption: at most 1,024 characters, and they may be none.
      if (item.text.length > TELEGRAM_CAPTION_MAX) return failed('MEDIA_CAPTION_TOO_LONG')
      if (!sendablePicture(picture)) return failed('BAD_PICTURE')
    }
    // A key the door itself would refuse to hear back is not reported (the outcome could not carry it); it is not sent either, and the space stops offering it after its five minutes.
    if (!/^[1-9][0-9]{0,18}$/.test(item.randomId)) return log('send: the space offered a send with no usable key; not sent')
    // The first message to a person the space has no chat with: one PERSON (a user id, never a group's or a channel's, which start with `-`), words only (a picture goes into a chat that exists), and only a person
    // this process has already seen. Nothing is looked up, resolved or imported to find them.
    if (item.open === true && (!/^[1-9][0-9]{0,18}$/.test(item.chatId) || picture !== undefined)) return failed('NOT_CARRIED')
    try {
      let chat = await chatFor(item.chatId)
      if (!chat && item.open === true) {
        // The hash this run learned is the newest; failing that, the one the space kept from an earlier run (it is offered with the send). Nothing is looked up to find anyone.
        const offered = isAccessHash(item.accessHash) ? personChat(item.chatId, item.accessHash) : null
        const seen = tg.knownUser(item.chatId) ?? offered
        if (!seen) return failed('USER_NOT_KNOWN')
        chat = seen
        log('send: opening a chat with a person seen in a shared chat')
      }
      if (!chat) return failed('UNKNOWN_CHAT')
      // A channel the owner follows has no reply box; the space never offers a send into one, and the bridge would not make it if it did.
      if (chat.kind === 'channel') return failed('CHAT_WRITE_FORBIDDEN')
      const sent =
        picture === undefined
          ? await clock.timeout(tg.sendMessage(chat, item.text, item.randomId), SEND_TIMEOUT_MS, 'a send')
          : await sendPictureOf(item, picture, chat)
      // A picture the space no longer offers, or could not be fetched this time: nothing was sent and there is nothing to report.
      if (sent === null) return
      queuePosition(sent)
      outcomes.push({ kind: 'send', messageId: item.messageId, randomId: item.randomId, ok: true, telegramId: sent.id, at: sent.at })
      log(`send: a ${chat.kind} chat took ${picture === undefined ? 'it' : 'the picture'}`)
    } catch (e) {
      if (e instanceof LoginEndedError || e instanceof Permanent) throw e
      const code = codeOf(e)
      if (code !== undefined && SEND_PERMANENT.test(code)) return failed(code)
      // No answer, a dropped connection or a shape that cannot be read: it may or may not have gone, and the request may still be pending inside the library. Not reported, and the process ends (see
      // `SendUnanswered`); the space offers it again, under the same random id, while it is within its five minutes. An answer WITH a code that is not final (a flood wait the library did not sleep
      // through) is an answer: nothing is pending, the send did not go, and it is left for the next offer.
      if (code === undefined) {
        log('send: not answered; exiting so no request stays pending in the library')
        throw new SendUnanswered(e instanceof Error ? e.name : 'unknown')
      }
      log(`send: Telegram did not take it yet (${code}); it will be offered again with the same key`)
    }
  }

  async function report(state: 'live' | 'catching-up'): Promise<void> {
    try {
      await space.status(o.account, state)
    } catch (e) {
      if (e instanceof Permanent) throw e
      log(`could not tell the space the bridge is ${state}: ${(e as Error).message}`)
    }
  }

  // ─── go ────────────────────────────────────────────────────────────

  try {
    await report('catching-up')
    const work = await deliver(() => space.work(o.account))
    if (work.position === null) await readChats(null)
    else {
      position = work.position
      chatPos = new Map(Object.entries(work.chatPositions ?? {}))
      await catchUp(work.position)
    }
    // The fill stores the positions it took; a catch-up moves them with each batch. Either way `position` and `chatPos` are what the space holds now.
    await report('live')
    log('live')
    await Promise.all([liveLoop(), heartbeat(), mediaLoop()])
  } catch (e) {
    if (e instanceof Stopped) return
    throw e
  }
}
