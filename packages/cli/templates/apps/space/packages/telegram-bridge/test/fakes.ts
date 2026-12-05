import { hasOwnPosition } from '../../inbox/src/telegram/wire'
import type { EventsResult, MediaResult, OutcomesResult, PushResult, TelegramEvents, TelegramOutcome, TelegramOwed, TelegramPosition, TelegramPush, TelegramState, TelegramWork } from '../../inbox/src/telegram/wire'
import type { Clock } from '../src/bridge'
import type { Position } from '../src/port'
import { Permanent, Retryable, type SpacePort } from '../src/space'
import type { Change, Changes, ChannelChanges, MediaFetch, PortChat, PortMessage, SyncPort } from '../src/sync-port'

export const ACCOUNT = '7000000001'
export const SERVICE = '777000'
export const POS: Position = { pts: 100, qts: 0, date: 1_794_000_000, seq: 5 }
export const NOW = Date.parse('2026-11-05T12:00:00.000Z')

/** A clock whose sleep takes no time but yields to the event loop, and advances the time by the sleep. */
export function fakeClock(start = NOW): Clock & { t: number } {
  const c = {
    t: start,
    now: () => c.t,
    sleep: (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        c.t += ms
        const timer = setTimeout(done, 0)
        function done() {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        signal.addEventListener('abort', done)
      }),
    timeout: async <T>(work: Promise<T>): Promise<T> => work,
  }
  return c
}

export const person = (id: string, name: string, extra: { bot?: boolean; phone?: string } = {}) => ({ id, name, bot: extra.bot === true, ...(extra.phone && { phone: extra.phone }) })

/** A chat with a person as the dialog list gives it. `top` is the newest message id. */
export function chat(id: string, name: string, o: { top?: number; topAt?: string; bot?: boolean; archived?: boolean; read?: number; muted?: boolean; kind?: PortChat['kind'] } = {}): PortChat {
  const bot = o.bot === true
  return {
    id,
    kind: o.kind ?? (bot ? 'bot' : 'user'),
    ...(o.kind === 'other' ? {} : { person: person(id, name, { bot }) }),
    peer: 'user',
    accessHash: '1',
    muted: o.muted ?? false,
    archived: o.archived ?? false,
    readInboxMaxId: o.read ?? 0,
    topMessageId: o.top ?? 0,
    topMessageAt: o.topAt ?? null,
  }
}

/** A group as the dialog list gives it: a basic group (`-` and its id) unless `super` is set, a supergroup (`-100`), which has a position of its own (`pts`). */
export function group(id: string, title: string, o: { top?: number; topAt?: string; archived?: boolean; read?: number; muted?: boolean; pts?: number } = {}): PortChat {
  return {
    id,
    kind: 'group',
    title,
    peer: hasOwnPosition(id) ? 'channel' : 'chat',
    accessHash: '1',
    ...(o.pts !== undefined && { pts: o.pts }),
    muted: o.muted ?? false,
    archived: o.archived ?? false,
    readInboxMaxId: o.read ?? 0,
    topMessageId: o.top ?? 0,
    topMessageAt: o.topAt ?? null,
  }
}

/** A channel the owner follows. */
export function channel(id: string, title: string, o: { top?: number; topAt?: string; archived?: boolean; read?: number; muted?: boolean; pts?: number } = {}): PortChat {
  return { ...group(id, title, o), kind: 'channel' }
}

export const msg = (chatId: string, id: number, o: Partial<PortMessage> = {}): PortMessage => ({
  chatId,
  kind: 'user',
  id,
  at: new Date(NOW - 3_600_000).toISOString(),
  out: false,
  text: `message ${id} of ${chatId}`,
  ...o,
})

/** A Telegram that holds what a test gave it and records what it was asked. */
export function fakeTelegram() {
  const asked: string[] = []
  const state = {
    chats: [] as PortChat[],
    history: new Map<string, PortMessage[]>(),
    position: POS as Position,
    differences: [] as (Changes | Error)[],
    /** The next answers of each supergroup's or channel's own difference, by chat id. */
    channelDifferences: new Map<string, (ChannelChanges | Error)[]>(),
    /** Every read mark the bridge made, in order: what Telegram was told. */
    marked: [] as { chatId: string; upTo: number; peer: PortChat['peer'] }[],
    /** Errors for the next read marks, each consumed by one call (a Telegram error carries `errorMessage`). */
    markFailures: [] as Error[],
    /** The position a read mark of a person's or basic group's chat takes, as Telegram answers it; null leaves the answer without one. */
    affected: null as { pts: number; ptsCount: number } | null,
    /** Failures for the next dialog-list reads, each consumed by one `chats()` call. */
    chatsFailures: [] as Error[],
    /** Every message the bridge asked Telegram to send, in order, including a repeat (Telegram, like the real one, stores a repeat under one random id once). */
    sent: [] as { chatId: string; text: string; randomId: string; peer: PortChat['peer'] }[],
    /** The access hash each send was addressed with, in order (what the library is asked about the chat by; a hash is the owner's private and no test fixture here is a real one). */
    sentTo: [] as { chatId: string; accessHash: string }[],
    /** Errors for the next sends, each consumed by one call (a Telegram error carries `errorMessage`; a plain Error is a lost answer). A `lost` one is thrown AFTER Telegram stored the message. */
    sendFailures: [] as (Error & { lost?: boolean })[],
    /** The position a send takes, as Telegram answers it (null: the answer carries none). A channel's names its `box`. */
    sendPosition: null as { pts: number; ptsCount: number; box?: string } | null,
    /** The message ids Telegram gave, by random id: a repeat under one random id answers the first's id. */
    sentIds: new Map<string, number>(),
    nextSentId: 900,
    /** Every picture the bridge uploaded, in order, with the number of its handle. */
    uploaded: [] as { bytes: Uint8Array; handle: number }[],
    /** Errors for the next uploads, each consumed by one call (a Telegram error carries `errorMessage`; a plain Error is a library that gave up or never answered). */
    uploadFailures: [] as Error[],
    /** Every photo the bridge asked Telegram to send, in order, including a repeat (stored once under one random id, like the real one). */
    sentPhotos: [] as { chatId: string; caption: string; randomId: string; peer: PortChat['peer']; bytes: Uint8Array }[],
    /** Errors for the next photo sends, as `sendFailures` are for words. */
    photoFailures: [] as (Error & { lost?: boolean })[],
    /** What fetching a file gives, by `<chat id>:<message id>`: the bytes, a refusal, or an Error thrown by the call (consumed in order; the last answer stays). Nothing listed is `gone`. */
    media: new Map<string, (MediaFetch | Error)[]>(),
    /** Every file the bridge asked Telegram for, in order, with the limit it gave. */
    fetched: [] as { chatId: string; id: number; max: number }[],
    /** The people the library has described to the bridge (user id to access hash), as `knownUser` answers for them. */
    knownUsers: new Map<string, string>(),
  }
  let listener: (c: Change) => void = () => {}
  const handles = new WeakMap<object, number>()
  const tg: SyncPort & { state: () => Promise<Position> } = {
    state: async () => {
      asked.push('state')
      return state.position
    },
    chats: async () => {
      asked.push('chats')
      const failure = state.chatsFailures.shift()
      if (failure) throw failure
      return state.chats
    },
    history: async (c, o) => {
      asked.push(`history ${c.id} min=${o.minId}`)
      return (state.history.get(c.id) ?? []).filter((m) => m.id > o.minId && m.at >= o.since)
    },
    changes: async (since) => {
      asked.push(`changes pts=${since.pts}`)
      const next = state.differences.shift()
      if (next instanceof Error) throw next
      return next ?? { kind: 'empty', messages: [], edits: [], deletions: [] }
    },
    channelChanges: async (c, since) => {
      asked.push(`channel ${c.id} pts=${since}`)
      const next = state.channelDifferences.get(c.id)?.shift()
      if (next instanceof Error) throw next
      return next ?? { kind: 'empty', messages: [], edits: [], deletions: [] }
    },
    markRead: async (c, upTo) => {
      asked.push(`markRead ${c.id} upTo=${upTo}`)
      const failure = state.markFailures.shift()
      if (failure) throw failure
      state.marked.push({ chatId: c.id, upTo, peer: c.peer })
      // A person's or basic group's mark takes a position of the account's (`messages.AffectedMessages`); a channel's answer carries none.
      return c.peer === 'channel' ? null : (state.affected ?? null)
    },
    knownUser: (userId) => {
      const accessHash = state.knownUsers.get(userId)
      return accessHash === undefined
        ? null
        : { id: userId, kind: 'user', peer: 'user', accessHash, muted: false, archived: false, readInboxMaxId: 0, topMessageId: 0, topMessageAt: null }
    },
    sendMessage: async (c, text, randomId) => {
      asked.push(`sendMessage ${c.id} randomId=${randomId}`)
      const failure = state.sendFailures.shift()
      if (failure && !failure.lost) throw failure
      state.sent.push({ chatId: c.id, text, randomId, peer: c.peer })
      state.sentTo.push({ chatId: c.id, accessHash: c.accessHash })
      let id = state.sentIds.get(randomId)
      if (id === undefined) {
        id = state.nextSentId++
        state.sentIds.set(randomId, id)
      }
      if (failure) throw failure
      return { id, at: new Date(NOW).toISOString(), pts: state.sendPosition?.pts ?? null, ptsCount: state.sendPosition?.ptsCount ?? null, ...(state.sendPosition?.box !== undefined && { box: state.sendPosition.box }) }
    },
    uploadPicture: async (bytes) => {
      asked.push('uploadPicture')
      const failure = state.uploadFailures.shift()
      if (failure) throw failure
      const handle = { uploaded: true as const }
      const n = state.uploaded.length + 1
      state.uploaded.push({ bytes, handle: n })
      handles.set(handle, n)
      return handle
    },
    sendPhoto: async (c, picture, caption, randomId) => {
      asked.push(`sendPhoto ${c.id} randomId=${randomId}`)
      const failure = state.photoFailures.shift()
      if (failure && !failure.lost) throw failure
      const uploaded = state.uploaded.find((u) => u.handle === handles.get(picture))
      if (!uploaded) throw new Error('a photo is sent from a picture that was uploaded')
      state.sentPhotos.push({ chatId: c.id, caption, randomId, peer: c.peer, bytes: uploaded.bytes })
      let id = state.sentIds.get(randomId)
      if (id === undefined) {
        id = state.nextSentId++
        state.sentIds.set(randomId, id)
      }
      if (failure) throw failure
      return { id, at: new Date(NOW).toISOString(), pts: state.sendPosition?.pts ?? null, ptsCount: state.sendPosition?.ptsCount ?? null, ...(state.sendPosition?.box !== undefined && { box: state.sendPosition.box }) }
    },
    fetchMedia: async (c, id, max) => {
      asked.push(`fetchMedia ${c.id} ${id}`)
      state.fetched.push({ chatId: c.id, id, max })
      const answers = state.media.get(`${c.id}:${id}`)
      const next = answers && answers.length > 1 ? answers.shift() : answers?.[0]
      if (next instanceof Error) throw next
      return next ?? { ok: false, reason: 'gone' }
    },
    onChange: (l) => {
      listener = l
    },
  }
  return { tg, asked, state, deliver: (c: Change) => listener(c) }
}

/** A space that stores like the real one in the ways the sync can see: it keeps the position it was given and the newest message per chat, and records every call. */
export function fakeSpace(initial: { position?: TelegramPosition | null; newest?: Record<string, number>; chatPositions?: Record<string, number>; backRead?: string[] } = {}) {
  const calls: { call: 'push' | 'events' | 'work' | 'outcomes' | 'status' | 'media' | 'picture'; body: unknown }[] = []
  /** Every file the bridge brought, in order. */
  const uploads: { chatId: string; id: number; bytes: Uint8Array }[] = []
  const pushes: TelegramPush[] = []
  const eventCalls: TelegramEvents[] = []
  const statuses: { state: TelegramState; reason?: string }[] = []
  const outcomeCalls: TelegramOutcome[][] = []
  /** Every picture the bridge fetched, in order. */
  const pictureCalls: { messageId: string; randomId: string }[] = []
  const store = { pictures: new Map<string, Uint8Array>() /* by `<message id>:<random id>` */, owed: [] as TelegramOwed[], mediaRead: [] as string[], backRead: new Set<string>(initial.backRead ?? []), position: initial.position ?? null, newest: initial.newest ?? {}, chatPositions: { ...(initial.chatPositions ?? {}) } as Record<string, number> }
  /** Failures to throw, each by the next call of the name it carries (`Retryable.call`), consumed in order. A heartbeat's work request does not eat a push's. */
  const failures: (Retryable | Permanent)[] = []
  const attempt = (name: string, body: unknown) => {
    calls.push({ call: name as never, body })
    const at = failures.findIndex((f) => f.call === name)
    if (at >= 0) throw failures.splice(at, 1)[0]
  }
  const space: SpacePort = {
    push: async (body) => {
      attempt('push', body)
      pushes.push(body)
      for (const m of body.messages) store.newest[m.chatId] = Math.max(store.newest[m.chatId] ?? 0, m.id)
      if (body.position) store.position = body.position
      for (const [id, pts] of Object.entries(body.chatPositions ?? {})) store.chatPositions[id] = Math.max(store.chatPositions[id] ?? 0, pts)
      for (const id of body.backRead ?? []) store.backRead.add(id)
      // Like the real space: a chat read for its files is no longer asked for.
      store.mediaRead = store.mediaRead.filter((id) => !(body.mediaRead ?? []).includes(id))
      const result: PushResult = { stored: body.messages.length, repeated: 0, skipped: 0 }
      return result
    },
    events: async (body) => {
      attempt('events', body)
      eventCalls.push(body)
      if (body.position) store.position = body.position
      for (const [id, pts] of Object.entries(body.chatPositions ?? {})) store.chatPositions[id] = Math.max(store.chatPositions[id] ?? 0, pts)
      const result: EventsResult = { edited: body.edits.length, deleted: body.deletions.length, read: (body.reads ?? []).length, unknown: 0 }
      return result
    },
    work: async (_account, newest) => {
      attempt('work', { newest })
      const work: TelegramWork = { position: store.position, chatPositions: { ...store.chatPositions }, ...(newest && { newest: store.newest, backRead: [...store.backRead] }), ...(store.mediaRead.length > 0 && { mediaRead: [...store.mediaRead] }), owed: [...store.owed] }
      return work
    },
    outcomes: async (_account, outcomes) => {
      attempt('outcomes', outcomes)
      outcomeCalls.push(outcomes)
      // Like the real space: a settled mark is no longer owed.
      store.owed = store.owed.filter(
        (o) =>
          !outcomes.some((x) =>
            x.kind === 'send'
              ? o.kind === 'send' && o.messageId === x.messageId
              : x.kind === 'media'
                ? o.kind === 'media' && o.chatId === x.chatId && o.id === x.id
                : o.kind === 'read' && x.chatId === o.chatId && x.upTo === o.upTo,
          ),
      )
      const result: OutcomesResult = { settled: outcomes.length, unknown: 0 }
      return result
    },
    media: async (_account, chatId, id, bytes) => {
      attempt('media', { chatId, id, size: bytes.length })
      uploads.push({ chatId, id, bytes })
      // Like the real space: a kept file is no longer owed.
      store.owed = store.owed.filter((o) => !(o.kind === 'media' && o.chatId === chatId && o.id === id))
      const result: MediaResult = { kept: true, size: bytes.length }
      return result
    },
    status: async (_account, state, reason) => {
      attempt('status', { state })
      statuses.push({ state, ...(reason && { reason }) })
    },
    picture: async (_account, messageId, randomId) => {
      attempt('picture', { messageId, randomId })
      pictureCalls.push({ messageId, randomId })
      const bytes = store.pictures.get(`${messageId}:${randomId}`)
      return bytes ? { ok: true, bytes } : { ok: false }
    },
  }
  return { space, calls, pushes, eventCalls, outcomeCalls, statuses, store, failures, uploads, pictureCalls }
}

/** Wait until `done()` is true, yielding to the event loop; fails loudly instead of hanging. */
export async function until(done: () => boolean, what = 'the condition'): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (done()) return
    await new Promise((r) => setTimeout(r, 0))
  }
  throw new Error(`never became true: ${what}`)
}

/** Everything the space was ever handed, as one string: for "never saw this". */
export const everythingSeen = (s: ReturnType<typeof fakeSpace>): string => JSON.stringify(s.calls)
