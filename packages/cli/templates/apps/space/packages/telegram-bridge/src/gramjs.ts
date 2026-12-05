/**
 * The real Telegram adapter, over GramJS: the only file in the bridge that
 * imports the library.
 *
 * The boundary is two lists and a test (`test/boundary.test.ts`): the client
 * methods this file may call and the raw requests it may send through
 * `client.invoke`. The login can do anything; this code is held to a short
 * list, so it never deletes, edits, forwards, joins, leaves, or touches
 * contacts, sessions, privacy or settings. A slice that needs another call
 * adds it here, in the list, and the test shows the diff.
 */
import bigInt from 'big-integer'
import { Api, TelegramClient, sessions } from 'telegram'
import { Logger } from 'telegram/extensions/Logger'
import { Raw } from 'telegram/events'
import { affectedOf, isPresent, changesOf, channelChangesOf, chatOf, chatsByKey, differenceOf, entitiesOf, mediaOf, messageOf, messagesByTop, offsetOf, personChat, sentOf, userHashesOf, usersById, watchConnection } from './mapping'
import { LoginEndedError, type ChannelDifferenceSummary, type ChannelRef, type DifferenceSummary, type Position, type ProbePort } from './port'
import { rawChatId, sniffPicture, TELEGRAM_COPIED_KINDS, type TelegramCopiedKind, telegramFileMax } from '../../inbox/src/telegram/wire'
import type { Changes, ChannelChanges, MediaFetch, PortChat, PortMessage, SentMessage, SyncPort, UploadedPicture } from './sync-port'
import { CustomFile } from 'telegram/client/uploads'

/**
 * Client methods this file may call. `downloadMedia` is the one read that fetches a file: the library asks Telegram for the file's bytes (`upload.getFile`) inside it. It is called in ONE place, `fetchMedia`,
 * for a photo or voice note the space asked for and never past the size limit. `uploadFile` is the one call that sends a file TO Telegram: the library puts the parts of a picture on Telegram's servers
 * (requests of the `upload` namespace, made inside the library, which this file never builds), where they are visible to no one until a send names them. It is called in ONE place, `uploadBytes`, for the picture of a send the space
 * offered, after the sync has checked its type and size by its own bytes; the boundary test pins both.
 */
export const ALLOWED_CLIENT_CALLS = ['connect', 'disconnect', 'getMe', 'addEventHandler', 'invoke', 'downloadMedia', 'uploadFile'] as const

/** The name a picture is uploaded under: Telegram reads a photo's kind from the name's extension and refuses one with none (`PHOTO_EXT_INVALID`). The sync has already checked the bytes are a PNG or a JPEG. */
export function pictureFileName(bytes: Uint8Array): string {
  return sniffPicture(bytes) === 'image/png' ? 'picture.png' : 'picture.jpg'
}

/** Raw requests this file may send through `client.invoke`. */
export const ALLOWED_API_REQUESTS = [
  'account.UpdateStatus',
  'updates.GetState',
  'updates.GetDifference',
  // The dialog list (every chat, the archive folder too) and one chat's history. Both only read.
  'messages.GetDialogs',
  'messages.GetHistory',
  // A supergroup's or channel's own difference, from its own position (the account's does not cover it). Only reads.
  'updates.GetChannelDifference',
  // Tell Telegram a chat is read up to a message, as the owner's phone does when they open it: a person's or a basic group's by one request, a supergroup's or a channel's by its own. Each marks
  // read and does nothing else.
  'messages.ReadHistory',
  'channels.ReadHistory',
  // Send a message as the owner, the one thing the space can ask the bridge to say. Built in ONE place (`sendRaw`, below), reached by the sync port's `sendMessage` (called by the sync, for a send
  // the space claimed after the owner pressed Send or Claude sent a stored draft on the owner's recorded instruction) and by the one-off probe's `sendToSavedMessages`, which the long-running bridge never calls.
  // The writes the bridge makes to Telegram are the two read marks, this one, and the photo send below.
  'messages.SendMessage',
  // Send a picture the owner attached in the space as a Telegram PHOTO with its words as the caption, under the send's random id. Built in ONE place (`sendPhotoRaw`), reached by the sync port's `sendPhoto` from the
  // sync, for a send the space claimed and offered, after `uploadPicture`. Plain caption, no entities, reply-to, schedule, self-destruct or spoiler.
  'messages.SendMedia',
] as const

/** Plain constructors (not requests) this file builds: arguments of the requests above. */
export const ALLOWED_API_TYPES = [
  'InputPeerSelf',
  'InputChannel',
  'ChannelMessagesFilterEmpty',
  // The dialog list's paging offset: the peer of the last dialog of a page, whatever kind it is.
  'InputPeerEmpty',
  'InputPeerUser',
  'InputPeerChat',
  'InputPeerChannel',
  // An uploaded file as a photo (the media of `messages.SendMedia`).
  'InputMediaUploadedPhoto',
] as const

/** The answers Telegram gives when a saved login no longer works. */
const LOGIN_ENDED = new Set([
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_DUPLICATED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
])

export const loginEndedReason = (e: unknown): string | undefined => {
  const m = (e as { errorMessage?: string } | undefined)?.errorMessage
  return m && LOGIN_ENDED.has(m) ? m : undefined
}

export interface Credentials {
  apiId: number
  apiHash: string
  session: string
}

/**
 * The name Telegram's Devices list shows for this login, and the system it says it runs on: `TELEGRAM_DEVICE_MODEL` and `TELEGRAM_SYSTEM_VERSION`, read when the bridge starts. The client sends both on every
 * connection, so an install that set its own names keeps setting them; unset, these neutral ones.
 */
export const DEVICE_MODEL = process.env.TELEGRAM_DEVICE_MODEL?.trim() || 'Space Telegram bridge'
const SYSTEM_VERSION = process.env.TELEGRAM_SYSTEM_VERSION?.trim() || 'bridge'

export const clientOptions = {
  connectionRetries: 5,
  // The bridge is one client among the owner's; it must never look like a person at a keyboard.
  deviceModel: DEVICE_MODEL,
  systemVersion: SYSTEM_VERSION,
  appVersion: '1',
  // Errors only: GramJS logs an INFO banner at construction.
  baseLogger: new Logger('error' as never),
}

/**
 * The channels and supergroups an account difference mentions, with the lowest channel position its updates imply.
 * Access hashes come from the answer's own `chats`; a channel without one cannot be asked about and is left out.
 */
function channelsIn(chats: any[], updates: any[]): ChannelRef[] {
  const hashes = new Map<string, string>()
  for (const c of chats) if (c.className === 'Channel' && isPresent(c.accessHash)) hashes.set(String(c.id), String(c.accessHash))
  const from = new Map<string, number | undefined>()
  const note = (id: unknown, pts: number | undefined) => {
    const key = String(id)
    const prev = from.get(key)
    from.set(key, pts === undefined ? prev : prev === undefined ? pts : Math.min(prev, pts))
  }
  for (const u of updates) {
    const id = u.channelId ?? u.message?.peerId?.channelId
    if (id === undefined) continue
    note(id, u.pts === undefined ? undefined : u.pts - (u.ptsCount ?? 0))
  }
  return [...from]
    .filter(([id]) => hashes.has(id))
    .map(([id, pts]) => ({ id, accessHash: hashes.get(id)!, ...(pts === undefined ? {} : { pts }) }))
}

const position = (s: { pts: number; qts: number; date: number; seq: number }): Position => ({ pts: s.pts, qts: s.qts, date: s.date, seq: s.seq })

const DIALOG_PAGE = 100
const MAX_DIALOG_PAGES = 20
const HISTORY_PAGE = 100

export function gramjsPort(cred: Credentials): ProbePort & SyncPort {
  const client = new TelegramClient(new sessions.StringSession(cred.session), cred.apiId, cred.apiHash, clientOptions)

  /**
   * THE ONE PLACE a message is sent (`test/boundary.test.ts` pins that it is built once). Plain text, exactly the words given, under the random id given; no entities, no reply-to, no scheduling.
   * `noWebpage` is left at its default for the bridge's sends, so a link previews as it does when the owner sends it from their phone; the probe's test text turns the preview off.
   */
  const sendRaw = (peer: Api.TypeInputPeer, text: string, randomId: string, o: { noWebpage?: boolean } = {}) =>
    client.invoke(new Api.messages.SendMessage({ peer, message: text, randomId: bigInt(randomId), ...o }))

  /**
   * THE ONE PLACE a file is uploaded (`test/boundary.test.ts` pins that `client.uploadFile` is called once). One worker: the parts go one after another, so a bound that expires leaves at most one part in flight, and the
   * process that ends takes it with it. Nothing is visible to anyone until a send names the file. The file's name carries the picture's extension, read from its bytes: Telegram refuses a photo
   * whose uploaded name has none (`PHOTO_EXT_INVALID`).
   */
  const uploadBytes = (bytes: Uint8Array) =>
    client.uploadFile({ file: new CustomFile(pictureFileName(bytes), bytes.length, '', Buffer.from(bytes)), workers: 1 })

  /**
   * THE ONE PLACE a picture is sent (`test/boundary.test.ts` pins that it is built once): an uploaded file as a Telegram PHOTO (never a document, so it arrives as a picture as from the owner's phone), the caption as plain words,
   * under the random id given; nothing else (no entities, reply-to, schedule, self-destruct, spoiler or silence).
   */
  const sendPhotoRaw = (peer: Api.TypeInputPeer, file: Api.TypeInputFile, caption: string, randomId: string) =>
    client.invoke(
      new Api.messages.SendMedia({
        peer,
        media: new Api.InputMediaUploadedPhoto({ file }),
        message: caption,
        randomId: bigInt(randomId),
      }),
    )

  /** The peer a chat is asked about by, from the dialog list's own description of it. A channel is asked about as a channel (its access hash), a basic group by its id, a person by their id and hash. */
  const inputPeerOf = (chat: PortChat) =>
    chat.peer === 'channel'
      ? new Api.InputPeerChannel({ channelId: bigInt(rawChatId(chat.id)), accessHash: bigInt(chat.accessHash) })
      : chat.peer === 'chat'
        ? new Api.InputPeerChat({ chatId: bigInt(rawChatId(chat.id)) })
        : new Api.InputPeerUser({ userId: bigInt(chat.id), accessHash: bigInt(chat.accessHash) })

  /**
   * The people Telegram has described to this process, by user id, with the access hash that goes with each (what a chat with a person is asked about by). Filled from every answer and update that names users: the dialog
   * list, a chat's history, the account's difference and the live updates. In memory only, cleared when it grows past what one household's chats could hold, and gone when the process ends: the bridge keeps no state of its own. The space keeps each
   * group sender's hash (it is pushed with their messages) and offers it back with a first message, so a person seen before a restart can still be written to. The bridge never looks anyone up (`knownUser`).
   */
  const userHashes = new Map<string, string>()
  const USER_HASHES_MAX = 50_000
  const learnUsers = (users: Iterable<any> | undefined): void => {
    if (!users) return
    for (const [id, hash] of userHashesOf(users)) {
      if (!userHashes.has(id) && userHashes.size >= USER_HASHES_MAX) userHashes.clear()
      userHashes.set(id, hash)
    }
  }

  /** The library's handle for each picture uploaded in this run, behind the opaque handle the sync holds. */
  const uploads = new WeakMap<UploadedPicture, Api.TypeInputFile>()

  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (e) {
      const reason = loginEndedReason(e)
      if (reason) throw new LoginEndedError(reason)
      throw e
    }
  }

  return {
    connect: () => client.connect().then(() => undefined),
    me: () => guarded(async () => ({ id: String((await client.getMe()).id) })),
    reportOffline: () => guarded(() => client.invoke(new Api.account.UpdateStatus({ offline: true })).then(() => undefined)),
    state: () => guarded(async () => position(await client.invoke(new Api.updates.GetState()))),
    difference: (since) =>
      guarded(async (): Promise<DifferenceSummary> => {
        const r: any = await client.invoke(new Api.updates.GetDifference({ pts: since.pts, qts: since.qts, date: since.date }))
        switch (r.className) {
          case 'updates.DifferenceEmpty':
            return { kind: 'empty', newMessages: 0, otherUpdates: 0, kinds: {}, channels: [] }
          case 'updates.DifferenceTooLong':
            return { kind: 'too-long', newMessages: 0, otherUpdates: 0, kinds: {}, channels: [] }
          default: {
            const slice = r.className === 'updates.DifferenceSlice'
            const updates: any[] = r.otherUpdates
            const kinds: Record<string, number> = {}
            for (const u of [...updates, ...r.newMessages]) kinds[u.className] = (kinds[u.className] ?? 0) + 1
            return {
              kind: slice ? 'slice' : 'difference',
              newMessages: r.newMessages.length,
              otherUpdates: updates.length,
              kinds,
              channels: channelsIn(r.chats, updates),
              next: position(slice ? r.intermediateState : r.state),
            }
          }
        }
      }),
    channelDifference: (ch) =>
      guarded(async (): Promise<ChannelDifferenceSummary> => {
        const r: any = await client.invoke(
          new Api.updates.GetChannelDifference({
            channel: new Api.InputChannel({ channelId: bigInt(ch.id), accessHash: bigInt(ch.accessHash) }),
            filter: new Api.ChannelMessagesFilterEmpty(),
            pts: ch.pts ?? 1,
            limit: 100,
          }),
        )
        if (r.className === 'updates.ChannelDifferenceEmpty') return { kind: 'empty', newMessages: 0, otherUpdates: 0 }
        if (r.className === 'updates.ChannelDifferenceTooLong') return { kind: 'too-long', newMessages: 0, otherUpdates: 0 }
        return { kind: 'difference', newMessages: r.newMessages.length, otherUpdates: r.otherUpdates.length }
      }),
    onUpdate: (listener) => {
      client.addEventHandler((update: { className?: string }) => listener(update.className ?? 'unknown'), new Raw({}))
    },
    disconnect: async () => {
      try {
        await client.disconnect()
      } catch {} // already gone
    },

    // ─── what becomes a push ──────────────────────────────────────────

    chats: () =>
      guarded(async (): Promise<PortChat[]> => {
        const found = new Map<string, PortChat>()
        const nowSeconds = Math.floor(Date.now() / 1000)
        // The main list, then the archive folder (folder 1): a chat the owner archived is still a chat, and the space files it closed.
        for (const folderId of [undefined, 1] as const) {
          let offsetDate = 0
          let offsetId = 0
          let offsetPeer: Api.InputPeerEmpty | Api.InputPeerUser | Api.InputPeerChat | Api.InputPeerChannel = new Api.InputPeerEmpty()
          for (let page = 0; page < MAX_DIALOG_PAGES; page++) {
            const r: any = await client.invoke(
              new Api.messages.GetDialogs({
                ...(folderId !== undefined && { folderId }),
                offsetDate,
                offsetId,
                offsetPeer,
                limit: DIALOG_PAGE,
                hash: bigInt(0),
              }),
            )
            if (r.className === 'messages.DialogsNotModified') break
            const users = usersById(r.users)
            learnUsers(users.values())
            const peers = usersById(r.chats)
            const groups = chatsByKey(r.chats)
            const messages = messagesByTop(r.messages)
            const all: any[] = r.dialogs ?? []
            for (const d of all.filter((d) => d?.className === 'Dialog')) {
              const chat = chatOf(d, users, messages, nowSeconds, groups)
              if (chat && !found.has(chat.id)) found.set(chat.id, chat)
            }
            // A plain `messages.Dialogs` is the whole list; a slice is a page, and the next starts after the LAST dialog of the page, whatever it is (a group or a channel as much as a
            // person): its top message's date and id, and its peer.
            const last = all.at(-1)
            const next = last ? offsetOf(last, messages, users, peers) : null
            if (r.className !== 'messages.DialogsSlice' || all.length < DIALOG_PAGE || !next) break
            offsetDate = next.date
            offsetId = next.id
            offsetPeer =
              next.peer.kind === 'user'
                ? new Api.InputPeerUser({ userId: bigInt(next.peer.id), accessHash: bigInt(next.peer.accessHash) })
                : next.peer.kind === 'chat'
                  ? new Api.InputPeerChat({ chatId: bigInt(next.peer.id) })
                  : next.peer.kind === 'channel'
                    ? new Api.InputPeerChannel({ channelId: bigInt(next.peer.id), accessHash: bigInt(next.peer.accessHash) })
                    : new Api.InputPeerEmpty()
          }
        }
        return [...found.values()]
      }),

    history: (chat, o) =>
      guarded(async (): Promise<PortMessage[]> => {
        const sinceSeconds = Math.floor(Date.parse(o.since) / 1000)
        const peer =
          chat.peer === 'chat'
            ? new Api.InputPeerChat({ chatId: bigInt(rawChatId(chat.id)) })
            : chat.peer === 'channel'
              ? new Api.InputPeerChannel({ channelId: bigInt(rawChatId(chat.id)), accessHash: bigInt(chat.accessHash) })
              : new Api.InputPeerUser({ userId: bigInt(chat.id), accessHash: bigInt(chat.accessHash) })
        const newestFirst: PortMessage[] = []
        let offsetId = 0
        while (newestFirst.length < o.max) {
          const r: any = await client.invoke(
            new Api.messages.GetHistory({ peer, offsetId, offsetDate: 0, addOffset: 0, limit: HISTORY_PAGE, maxId: 0, minId: o.minId, hash: bigInt(0) }),
          )
          const users = usersById(r.users)
          learnUsers(users.values())
          const groups = chatsByKey(r.chats)
          const page: any[] = r.messages ?? []
          if (page.length === 0) break
          let reachedOlder = false
          for (const m of page) {
            if (typeof m.date === 'number' && m.date < sinceSeconds) {
              reachedOlder = true
              continue
            }
            const mapped = messageOf(m, users, groups)
            if (mapped) newestFirst.push(mapped)
          }
          offsetId = page[page.length - 1].id
          if (reachedOlder || page.length < HISTORY_PAGE) break
        }
        return newestFirst.reverse()
      }),

    changes: (since) =>
      guarded(async (): Promise<Changes> => {
        const r: any = await client.invoke(new Api.updates.GetDifference({ pts: since.pts, qts: since.qts, date: since.date }))
        learnUsers(r.users)
        const { state, ...mapped } = differenceOf(r, Math.floor(Date.now() / 1000))
        return { ...mapped, ...(state && { next: position(state) }) }
      }),

    channelChanges: (chat, since) =>
      guarded(async (): Promise<ChannelChanges> => {
        const r: any = await client.invoke(
          new Api.updates.GetChannelDifference({
            channel: new Api.InputChannel({ channelId: bigInt(rawChatId(chat.id)), accessHash: bigInt(chat.accessHash) }),
            filter: new Api.ChannelMessagesFilterEmpty(),
            pts: since,
            limit: 100,
          }),
        )
        learnUsers(r.users)
        return channelChangesOf(r, Math.floor(Date.now() / 1000))
      }),

    markRead: (chat, upTo) =>
      guarded(async () => {
        if (!Number.isSafeInteger(upTo) || upTo <= 0) throw new Error('a read mark names a message')
        if (chat.peer === 'channel') {
          await client.invoke(
            new Api.channels.ReadHistory({
              channel: new Api.InputChannel({ channelId: bigInt(rawChatId(chat.id)), accessHash: bigInt(chat.accessHash) }),
              maxId: upTo,
            }),
          )
          // A channel's answer is a plain Bool: it took no position of the account's.
          return null
        }
        const peer =
          chat.peer === 'chat'
            ? new Api.InputPeerChat({ chatId: bigInt(rawChatId(chat.id)) })
            : new Api.InputPeerUser({ userId: bigInt(chat.id), accessHash: bigInt(chat.accessHash) })
        // The answer (`messages.AffectedMessages`) carries the account's position this mark took. It is handed back so the sync can put it in the live line: Telegram does not send the
        // requesting session an update for it, so without it the next update would look like a jump past a hole.
        return affectedOf(await client.invoke(new Api.messages.ReadHistory({ peer, maxId: upTo })))
      }),

    fetchMedia: (chat, id, asked) =>
      guarded(async (): Promise<MediaFetch> => {
        // The message is read again, alone: `offsetId` is exclusive, so the newest message below `id + 1` is `id` itself when Telegram still has it.
        const r: any = await client.invoke(
          new Api.messages.GetHistory({ peer: inputPeerOf(chat), offsetId: id + 1, offsetDate: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0, hash: bigInt(0) }),
        )
        const found = ((r.messages ?? []) as any[]).find((m) => m?.className === 'Message' && m.id === id)
        const wanted = found ? mediaOf(found.media) : null
        // Only a photo, a voice note, a picture sent as a file or a video is ever downloaded, whatever the space asked: nothing else is the inbox's to copy.
        if (!found || !wanted || !(TELEGRAM_COPIED_KINDS as readonly string[]).includes(wanted.kind)) return { ok: false, reason: 'gone' }
        // The most the space asked for, and no more than the inbox copies of this kind of file (a video 50 MB, everything else 10): the message may not be the kind the space thought.
        const max = Math.min(asked, telegramFileMax(wanted.kind as TelegramCopiedKind))
        if (wanted.size !== undefined && wanted.size > max) return { ok: false, reason: 'too-large' }
        const data = await client.downloadMedia(found.media, {})
        if (typeof data === 'string' || data === undefined) return { ok: false, reason: 'gone' }
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        return bytes.length > max ? { ok: false, reason: 'too-large' } : { ok: true, bytes }
      }),

    knownUser: (userId) => {
      const accessHash = userHashes.get(userId)
      if (accessHash === undefined) return null
      return personChat(userId, accessHash)
    },

    onChange: (listener) => {
      // GramJS does not fill a hole in the updates itself (its `catchUp` is a TODO in 2.26.x), so a connection that dropped and came back is told to the sync as a gap.
      // A drop is -1 (disconnected) or 0 (broken); the next 1 (connected) is the reconnect. The first connect is before this handler exists.
      const connection = watchConnection(listener)
      client.addEventHandler((update: any) => {
        if (connection(update)) return
        // GramJS hands each update of an envelope the envelope's users and chats, keyed by peer id.
        const { users, chats } = entitiesOf([...((update?._entities as Map<unknown, unknown> | undefined)?.values() ?? [])])
        learnUsers(users.values())
        for (const change of changesOf(update, users, Math.floor(Date.now() / 1000), chats)) listener(change)
      }, new Raw({}))
    },
    sendMessage: (chat, text, randomId) =>
      guarded(async (): Promise<SentMessage> => {
        if (text === '') throw new Error('a send names words')
        const sent = sentOf(await sendRaw(inputPeerOf(chat), text, randomId), randomId, Math.floor(Date.now() / 1000))
        if (!sent) throw new Error('Telegram answered a send in a shape the bridge cannot read')
        return sent
      }),

    uploadPicture: (bytes) =>
      guarded(async (): Promise<UploadedPicture> => {
        if (bytes.length === 0) throw new Error('a picture has bytes')
        const file = await uploadBytes(bytes)
        const handle: UploadedPicture = { uploaded: true }
        uploads.set(handle, file)
        return handle
      }),

    sendPhoto: (chat, picture, caption, randomId) =>
      guarded(async (): Promise<SentMessage> => {
        const file = uploads.get(picture)
        if (!file) throw new Error('a photo is sent from a picture this bridge uploaded')
        const sent = sentOf(await sendPhotoRaw(inputPeerOf(chat), file, caption, randomId), randomId, Math.floor(Date.now() / 1000))
        if (!sent) throw new Error('Telegram answered a photo in a shape the bridge cannot read')
        return sent
      }),

    sendPictureToSavedMessages: (bytes, caption, randomId) =>
      guarded(async () => {
        const file = await uploadBytes(bytes)
        const r = await sendPhotoRaw(new Api.InputPeerSelf(), file, caption, randomId)
        const updates = 'updates' in r ? (r.updates as Api.TypeUpdate[]) : []
        const id = updates.find((u): u is Api.UpdateMessageID => u.className === 'UpdateMessageID')?.id
        return { messageId: id ?? (r as { id?: number }).id ?? 0 }
      }),

    sendToSavedMessages: (text, randomId) =>
      guarded(async () => {
        const r = await sendRaw(new Api.InputPeerSelf(), text, randomId, { noWebpage: true })
        // The answer is an updates envelope; the sent message's id is on its UpdateMessageID.
        const updates = 'updates' in r ? (r.updates as Api.TypeUpdate[]) : []
        const id = updates.find((u): u is Api.UpdateMessageID => u.className === 'UpdateMessageID')?.id
        return { messageId: id ?? (r as { id?: number }).id ?? 0 }
      }),
  }
}
