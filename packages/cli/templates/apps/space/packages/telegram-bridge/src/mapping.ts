/**
 * Telegram's objects, as GramJS hands them, becoming the plain data the bridge works on (`sync-port.ts`). Pure functions over `any`-shaped objects, with no import of the
 * library, so a test drives them with objects of the same shape and `gramjs.ts` stays the only file that touches the library. A shape that is not what is expected maps to
 * null (the message is left out), never to a throw: one odd update must not stop the bridge.
 *
 * ⚠️ These shapes are read from GramJS's types, not from a live Telegram: the hand test (the probe, then a real push) is what proves them against the real thing.
 *
 * ── A CHAT'S ID ──────────────────────────────────────────────────────────
 * Telegram keeps three id sequences (users, basic groups, channels and supergroups) and a number can be in more than one, so the wire spells a chat's id the way the Bot API does:
 * a person's is their user id, a basic group's is `-` and its id, and a supergroup's or a channel's is `-100` and its id. A chat whose id starts with `-` is a group or a channel;
 * a supergroup and a channel have a position of their own (`Dialog.pts`, and the pts of their updates), which the account's does not cover.
 */
import type { TelegramMedia, TelegramMediaKind, TelegramPerson, TelegramSender } from '../../inbox/src/telegram/wire'
import { channelChatId, groupChatId, hasOwnPosition } from '../../inbox/src/telegram/wire'
import type { Change, Changes, ChannelChanges, PortChat, PortDeletion, PortEdit, PortMessage, PortRead, SentMessage } from './sync-port'

// biome-ignore lint/suspicious/noExplicitAny: GramJS's objects are mapped here and nowhere else
type Raw = any

/** A Telegram id (a BigInteger in GramJS) as the decimal string the wire carries. */
export const idString = (v: Raw): string => String(v)

const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString()

/** The person a user object is. The name is as the owner's Telegram shows it: for a contact, the name the owner saved is what the server gives. */
export function personOf(user: Raw): TelegramPerson | null {
  if (!user || user.className !== 'User' || user.id === undefined) return null
  const name = [user.firstName, user.lastName].filter((s) => typeof s === 'string' && s !== '').join(' ').trim()
  const phone = typeof user.phone === 'string' && /^[0-9]{5,15}$/.test(user.phone) ? user.phone : undefined
  return {
    id: idString(user.id),
    name,
    bot: user.bot === true,
    ...(typeof user.username === 'string' && user.username !== '' && { username: user.username }),
    ...(phone && { phone }),
  }
}

/** The users of an answer, by id. */
export function usersById(users: Raw[] | undefined): Map<string, Raw> {
  const out = new Map<string, Raw>()
  for (const u of users ?? []) if (u?.id !== undefined) out.set(idString(u.id), u)
  return out
}

/**
 * The access hash of each person in `users` that has one, by user id: what a chat with them is asked about by. Only a real person's full description carries one (a user the answer leaves out, an empty or forbidden
 * user, a `min` user and a deleted account have none, or one that cannot address them). A bot is kept like any other user, but a first message is never sent to one (the space refuses it before it gets here). The hash is not a secret of
 * the person's and is never sent anywhere: the bridge keeps it in memory, to be able to write first to someone it has seen in a group (`SyncPort.knownUser`).
 */
export function userHashesOf(users: Iterable<Raw>): Map<string, string> {
  const out = new Map<string, string>()
  for (const u of users) {
    // A `min` user is a partial description (a supergroup's updates send one): its hash is good only for the chat it came with and cannot address the person, so it is never kept.
    if (!u || u.className !== 'User' || u.id === undefined || u.deleted === true || u.min === true || !isPresent(u.accessHash)) continue
    const hash = idString(u.accessHash)
    if (hash !== '0') out.set(idString(u.id), hash)
  }
  return out
}

/**
 * A one-to-one chat with a person addressed by an access hash alone (no dialog describes it): all the bridge needs to write to them. Used for a person Telegram described in this run (`SyncPort.knownUser`) and for one the space
 * offers the hash of (`TelegramOwed` `open`). The hash is private to the owner and goes nowhere but into the one request that addresses the person.
 */
export function personChat(userId: string, accessHash: string): PortChat {
  return { id: userId, kind: 'user', peer: 'user', accessHash, muted: false, archived: false, readInboxMaxId: 0, topMessageId: 0, topMessageAt: null }
}

/** The groups and channels of an answer, by what they are and their id (`G9`, `C9000`), so a basic group and a channel with one number are not mixed. */
export function chatsByKey(chats: Raw[] | undefined): Map<string, Raw> {
  const out = new Map<string, Raw>()
  for (const c of chats ?? []) {
    if (c?.id === undefined) continue
    if (c.className === 'Chat') out.set(`G${idString(c.id)}`, c)
    else if (c.className === 'Channel') out.set(`C${idString(c.id)}`, c)
  }
  return out
}

/** Users and chats in one list (GramJS hands each update the envelope's entities together), split into the two maps. */
export function entitiesOf(values: Raw[]): { users: Map<string, Raw>; chats: Map<string, Raw> } {
  return { users: usersById(values.filter((v) => v?.className === 'User')), chats: chatsByKey(values) }
}

/** The types of a picture sent as a file that the bridge treats as a picture. Not `image/gif`: a gif is a file. */
const IMAGE_DOCUMENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'])

/** The types of a video sent as a file (a screen recording sent without compression arrives with no video attribute) that the bridge treats as a video: the three the space plays. */
const VIDEO_DOCUMENT_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm'])

/**
 * Whether a field of a GramJS object is there. GramJS gives `null`, never `undefined`, for an optional field a message does not carry (its reader sets each absent flag field to `null`), so a check
 * that compares with `undefined` alone is true of every field. A check of `media.ttlSeconds !== undefined` reads every file as self-destructing and sends none; tests that say otherwise used objects with the field missing, a shape GramJS never produces. Use this for any optional field of a GramJS object.
 */
export const isPresent = (v: unknown): boolean => v !== undefined && v !== null

/** What kind of file a message's media is, or null for media with no file of its own (a location, a contact, a poll, a link preview) and for what this build cannot classify. */
export function mediaKindOf(media: Raw): TelegramMediaKind | null {
  switch (media?.className) {
    case 'MessageMediaPhoto':
      return 'photo'
    case 'MessageMediaDocument': {
      const attrs: Raw[] = media.document?.attributes ?? []
      const has = (name: string) => attrs.some((a) => a?.className === name)
      if (attrs.some((a) => a?.className === 'DocumentAttributeAudio' && a.voice === true)) return 'voice'
      if (has('DocumentAttributeSticker')) return 'sticker'
      if (has('DocumentAttributeAnimated')) return 'gif'
      if (has('DocumentAttributeVideo')) return 'video'
      if (has('DocumentAttributeAudio')) return 'audio'
      // A picture sent as a file (a screenshot sent "without compression"): the four types a browser shows, and heic, which is copied and saved. A gif sent as a file is a file.
      const declared = typeof media.document?.mimeType === 'string' ? media.document.mimeType.toLowerCase() : ''
      if (IMAGE_DOCUMENT_TYPES.has(declared)) return 'image'
      // A video sent as a file has no video attribute, only its type.
      if (VIDEO_DOCUMENT_TYPES.has(declared)) return 'video'
      return 'file'
    }
    default:
      return null
  }
}

const LABELS: Record<TelegramMediaKind, string> = {
  photo: '[Photo]',
  voice: '[Voice note]',
  audio: '[Audio]',
  video: '[Video]',
  image: '[Image]',
  gif: '[GIF]',
  sticker: '[Sticker]',
  file: '[File]',
}

/** A short bracketed label for what a message carries when it has no text of its own. Plain words, never a file name (a name can be anything). */
export function mediaLabel(media: Raw): string {
  const kind = mediaKindOf(media)
  if (kind !== null) return LABELS[kind]
  switch (media?.className) {
    case undefined:
      return ''
    case 'MessageMediaGeo':
    case 'MessageMediaGeoLive':
    case 'MessageMediaVenue':
      return '[Location]'
    case 'MessageMediaContact':
      return '[Contact]'
    case 'MessageMediaPoll':
      return '[Poll]'
    case 'MessageMediaWebPage':
      return ''
    default:
      return '[Attachment]'
  }
}

/** A photo's size in bytes: its largest version's, which is the one a download fetches. Absent when Telegram gave only versions with no stated size (a stripped preview). */
function photoSize(photo: Raw): number | undefined {
  let best: number | undefined
  for (const s of photo?.sizes ?? []) {
    const n = s?.className === 'PhotoSizeProgressive' ? Math.max(0, ...(Array.isArray(s.sizes) ? s.sizes.filter((x: Raw) => typeof x === 'number') : [])) : s?.size
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && (best === undefined || n > best)) best = n
  }
  return best
}

const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,80}$/

/**
 * What the bridge says of a message's file before any download: its kind, its size when Telegram states one, its declared type and a voice note's, audio's or video's length. Never a file name. Null for media
 * with no file, and for a self-destructing photo or file (`ttlSeconds`): those are not the bridge's to keep, so they are only the bracketed words.
 */
export function mediaOf(media: Raw): TelegramMedia | null {
  const kind = mediaKindOf(media)
  if (kind === null || isPresent(media.ttlSeconds)) return null
  const doc = media.document
  const docSize = doc?.size === undefined ? NaN : Number(doc.size)
  const size = kind === 'photo' ? photoSize(media.photo) : Number.isSafeInteger(docSize) && docSize >= 0 ? docSize : undefined
  const mime = typeof doc?.mimeType === 'string' && MEDIA_TYPE.test(doc.mimeType) ? doc.mimeType : undefined
  const lengthed: Raw | undefined = (doc?.attributes ?? []).find((a: Raw) => a?.className === 'DocumentAttributeAudio' || a?.className === 'DocumentAttributeVideo')
  const seconds = typeof lengthed?.duration === 'number' && lengthed.duration >= 0 ? Math.round(lengthed.duration) : undefined
  return {
    kind,
    ...(size !== undefined && { size }),
    ...(kind === 'photo' ? { mime: 'image/jpeg' } : mime !== undefined ? { mime } : {}),
    ...(seconds !== undefined && { seconds }),
  }
}

/** What a message says: its text, else the label of what it carries. */
export function textOf(m: Raw): string {
  const text = typeof m.message === 'string' ? m.message : ''
  return text !== '' ? text : mediaLabel(m.media)
}

/**
 * Which kind of chat a peer is, and the chat's id (the wire's). Only a chat with a user is one-to-one; `bot` is decided by the user object when it is at hand, else the chat counts as a
 * `user` until a dialog says otherwise. A basic group is a `group`. A channel peer is a `channel` (a broadcast) or a `group` (a supergroup) by its entity; with no entity in hand its
 * kind is `other`, and the sync decides from the dialog list.
 */
export function peerOf(
  peer: Raw,
  users: Map<string, Raw>,
  chats: Map<string, Raw>,
): { id: string; kind: PortMessage['kind'] } | null {
  switch (peer?.className) {
    case 'PeerUser': {
      const id = idString(peer.userId)
      return { id, kind: users.get(id)?.bot === true ? 'bot' : 'user' }
    }
    case 'PeerChat':
      return { id: groupChatId(idString(peer.chatId)), kind: 'group' }
    case 'PeerChannel': {
      const raw = idString(peer.channelId)
      const entity = chats.get(`C${raw}`)
      return { id: channelChatId(raw), kind: entity?.broadcast === true ? 'channel' : entity?.megagroup === true ? 'group' : 'other' }
    }
    default:
      return null
  }
}

/**
 * Who wrote a message in a group, from the id of the user: as a person when the answer carried the user, else the id ALONE (no name, and no `bot` flag: the inbox then leaves whatever it holds of
 * that person as it is, so an undescribed sender cannot turn a bot into a person).
 */
function senderById(userId: Raw, users: Map<string, Raw>): TelegramSender {
  const id = idString(userId)
  return personOf(users.get(id)) ?? { id, name: '' }
}

/** Who wrote a message in a group: the user its `fromId` names. Null for a post in a channel, and for an author that is not a user. */
function senderOf(m: Raw, users: Map<string, Raw>): TelegramSender | null {
  return m.fromId?.className === 'PeerUser' ? senderById(m.fromId.userId, users) : null
}

/** A message object (`Message`; not a service message, not empty) as a port message, or null. */
export function messageOf(m: Raw, users: Map<string, Raw>, chats: Map<string, Raw>): PortMessage | null {
  if (!m || m.className !== 'Message' || typeof m.id !== 'number') return null
  const peer = peerOf(m.peerId, users, chats)
  if (!peer || typeof m.date !== 'number') return null
  const oneToOne = peer.kind === 'user' || peer.kind === 'bot'
  const person = oneToOne ? personOf(users.get(peer.id)) : null
  const group = peer.kind === 'group'
  const sender = group && m.out !== true ? senderOf(m, users) : null
  const replyTo = group && typeof m.replyTo?.replyToMsgId === 'number' ? m.replyTo.replyToMsgId : undefined
  const media = mediaOf(m.media)
  return {
    chatId: peer.id,
    kind: peer.kind,
    id: m.id,
    at: iso(m.date),
    out: m.out === true,
    text: textOf(m),
    ...(typeof m.editDate === 'number' && { editedAt: iso(m.editDate) }),
    ...(person && { person }),
    ...(sender && { sender }),
    ...(group && m.mentioned === true && { mentionsMe: true }),
    ...(replyTo !== undefined && { replyTo }),
    ...(media && { media }),
  }
}

/** An edit (`UpdateEditMessage`'s message) as a port edit, or null for anything that is not a plain message in a chat the bridge carries. */
export function editOf(m: Raw, users: Map<string, Raw>, chats: Map<string, Raw>): PortEdit | null {
  const mapped = messageOf(m, users, chats)
  if (!mapped || mapped.kind === 'other') return null
  return { chatId: mapped.chatId, id: mapped.id, text: mapped.text, at: mapped.editedAt ?? mapped.at }
}

/** A peer as a key that cannot be mistaken for another kind's (a user's, a basic group's and a channel's ids are different sequences). */
export function peerKey(peer: Raw): string | null {
  switch (peer?.className) {
    case 'PeerUser':
      return `U${idString(peer.userId)}`
    case 'PeerChat':
      return `G${idString(peer.chatId)}`
    case 'PeerChannel':
      return `C${idString(peer.channelId)}`
    default:
      return null
  }
}

/** The messages of a dialog answer by the peer they are in and their id: how a dialog finds its top message, whatever kind of chat it is. */
export function messagesByTop(messages: Raw[] | undefined): Map<string, Raw> {
  const out = new Map<string, Raw>()
  for (const m of messages ?? []) {
    const key = peerKey(m?.peerId)
    if (key !== null && typeof m.id === 'number' && typeof m.date === 'number') out.set(`${key}:${m.id}`, m)
  }
  return out
}

/**
 * Where the next page of the dialog list starts, from the LAST dialog of this one: its top message's date and id and its peer, whatever kind of chat that is (a group or a
 * channel as much as a person; stopping at one would end the list there). Null when the top message is not in the answer, so the list cannot be continued.
 */
export function offsetOf(
  dialog: Raw,
  messages: Map<string, Raw>,
  users: Map<string, Raw>,
  chats: Map<string, Raw>,
): { date: number; id: number; peer: { kind: 'user' | 'channel'; id: string; accessHash: string } | { kind: 'chat'; id: string } | { kind: 'empty' } } | null {
  const key = peerKey(dialog?.peer)
  const top = key === null ? undefined : messages.get(`${key}:${dialog.topMessage}`)
  if (!top || typeof dialog.topMessage !== 'number') return null
  const base = { date: top.date as number, id: dialog.topMessage as number }
  switch (dialog.peer.className) {
    case 'PeerUser': {
      const user = users.get(idString(dialog.peer.userId))
      return { ...base, peer: isPresent(user?.accessHash) ? { kind: 'user', id: idString(user.id), accessHash: idString(user.accessHash) } : { kind: 'empty' } }
    }
    case 'PeerChat':
      return { ...base, peer: { kind: 'chat', id: idString(dialog.peer.chatId) } }
    default: {
      const channel = chats.get(idString(dialog.peer.channelId))
      return { ...base, peer: isPresent(channel?.accessHash) ? { kind: 'channel', id: idString(channel.id), accessHash: idString(channel.accessHash) } : { kind: 'empty' } }
    }
  }
}

/**
 * A dialog (with the users, the groups and channels, and the messages of its answer) as a port chat, or null for one that is neither a chat with a user nor a group or channel the
 * bridge can describe. A group or channel the answer did not include (or one Telegram marks forbidden) is `other`: it is left out until a dialog describes it.
 */
export function chatOf(
  dialog: Raw,
  users: Map<string, Raw>,
  messages: Map<string, Raw>,
  nowSeconds: number,
  chats: Map<string, Raw>,
): PortChat | null {
  const peer = peerOf(dialog?.peer, users, chats)
  if (!peer) return null
  const top = messages.get(`${peerKey(dialog.peer)}:${dialog.topMessage}`)
  const muteUntil = dialog.notifySettings?.muteUntil
  const common = {
    muted: typeof muteUntil === 'number' && muteUntil > nowSeconds,
    archived: dialog.folderId === 1,
    readInboxMaxId: typeof dialog.readInboxMaxId === 'number' ? dialog.readInboxMaxId : 0,
    topMessageId: typeof dialog.topMessage === 'number' ? dialog.topMessage : 0,
    topMessageAt: top && typeof top.date === 'number' ? iso(top.date) : null,
  }
  if (peer.kind === 'group' || peer.kind === 'channel') {
    const channel = dialog.peer.className === 'PeerChannel'
    const entity = chats.get(`${channel ? 'C' : 'G'}${idString(channel ? dialog.peer.channelId : dialog.peer.chatId)}`)
    return {
      id: peer.id,
      kind: entity ? peer.kind : 'other',
      ...(entity && { title: typeof entity.title === 'string' ? entity.title : '' }),
      peer: channel ? 'channel' : 'chat',
      accessHash: channel && isPresent(entity?.accessHash) ? idString(entity.accessHash) : '0',
      ...(channel && typeof dialog.pts === 'number' && { pts: dialog.pts }),
      ...common,
    }
  }
  if (peer.kind === 'other') return { id: peer.id, kind: 'other', peer: 'channel', accessHash: '0', ...common }
  const user = users.get(peer.id)
  const person = personOf(user)
  return {
    id: peer.id,
    kind: !person ? 'other' : person.bot ? 'bot' : 'user',
    ...(person && { person }),
    peer: 'user',
    accessHash: isPresent(user?.accessHash) ? idString(user.accessHash) : '0',
    ...common,
  }
}

/**
 * `UpdateReadHistoryInbox` (a person's or a basic group's chat) and `UpdateReadChannelInbox` (a supergroup's or a channel's): the owner read the chat up to `maxId`, on this or another device. The
 * outbox forms (the other side read the owner's messages) are not this and stay only a position. Null for a shape that is not readable (no message, or a peer or channel with no id): the caller
 * treats that as a hole, never as a position.
 */
export function readOf(update: Raw, nowSeconds: number): PortRead | null {
  const cls: unknown = update?.className
  if (typeof update?.maxId !== 'number' || update.maxId <= 0) return null
  // An id that is missing would print as "undefined", which the space refuses (a 422 the bridge could never mend): only an id of digits names a chat.
  const chat = (raw: Raw, spell: (id: string) => string): string | null => {
    if (raw === undefined || raw === null) return null
    const id = idString(raw)
    return /^[0-9]+$/.test(id) ? spell(id) : null
  }
  const asIs = (id: string): string => id
  let chatId: string | null = null
  if (cls === 'UpdateReadChannelInbox') chatId = chat(update.channelId, channelChatId)
  else if (cls === 'UpdateReadHistoryInbox') {
    const peer = update.peer
    if (peer?.className === 'PeerUser') chatId = chat(peer.userId, asIs)
    else if (peer?.className === 'PeerChat') chatId = chat(peer.chatId, groupChatId)
    else if (peer?.className === 'PeerChannel') chatId = chat(peer.channelId, channelChatId)
  }
  return chatId === null ? null : { chatId, upTo: update.maxId, at: iso(nowSeconds) }
}

/**
 * The position `messages.ReadHistory` took (`messages.AffectedMessages`: `pts` and `ptsCount`), or null when the answer carries none. Telegram does not send the session that made the request
 * an update for it, so the sync adds it to its live line itself.
 */
export function affectedOf(r: Raw): { pts: number; ptsCount: number } | null {
  return typeof r?.pts === 'number' && typeof r?.ptsCount === 'number' ? { pts: r.pts, ptsCount: r.ptsCount } : null
}

/**
 * What Telegram answered a send (`messages.SendMessage`) with. For a chat with a person it is `UpdateShortSentMessage` (the message's id, date and the position the send took); for a group, a supergroup
 * or a channel it is an `Updates` envelope with `UpdateMessageID` (the id Telegram gave the message, named by the random id it answers) and `UpdateNewMessage` or `UpdateNewChannelMessage` (the message,
 * with the position: the account's, or the channel's own). Null when the answer holds no message id, so the caller treats the send as having no known outcome.
 */
export function sentOf(r: Raw, randomId: string, nowSeconds: number): SentMessage | null {
  const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)
  if (r?.className === 'UpdateShortSentMessage') {
    const id = whole(r.id)
    return id === null ? null : { id, at: iso(whole(r.date) ?? nowSeconds), pts: whole(r.pts), ptsCount: whole(r.ptsCount) }
  }
  const updates: Raw[] = Array.isArray(r?.updates) ? r.updates : []
  const named = updates.find((u) => u?.className === 'UpdateMessageID' && u.randomId !== undefined && String(u.randomId) === randomId)
  const isNew = (u: Raw): boolean => u?.className === 'UpdateNewMessage' || u?.className === 'UpdateNewChannelMessage'
  const news = updates.filter((u) => isNew(u) && u.message?.out !== false)
  // The message by the id its random id got; failing that, the one new message of the answer.
  const idOf = named ? whole(named.id) : news.length === 1 ? whole(news[0]?.message?.id) : null
  if (idOf === null) return null
  const ours = news.find((u) => whole(u.message?.id) === idOf)
  const peer = ours?.message?.peerId
  const box = peer?.className === 'PeerChannel' ? channelChatId(idString(peer.channelId)) : undefined
  return {
    id: idOf,
    at: iso(whole(ours?.message?.date) ?? nowSeconds),
    pts: whole(ours?.pts),
    ptsCount: whole(ours?.ptsCount),
    ...(box !== undefined && { box }),
  }
}

/** The channel an update of a channel or supergroup is about (the wire's id), or null. Its position is the channel's own and must never be taken for the account's. */
function boxOf(update: Raw): string | null {
  if (typeof update?.className !== 'string' || !/Channel/.test(update.className)) return null
  if (update.channelId !== undefined) return channelChatId(idString(update.channelId))
  const peer = update.message?.peerId
  return peer?.className === 'PeerChannel' ? channelChatId(idString(peer.channelId)) : null
}

/**
 * One live update as the changes the bridge cares about, in order. A message in a chat the bridge carries, an edit of one and a deletion are changes with the position after them (the
 * account's, or, for a supergroup or a channel, its own, named by `box`); any other update that carries a position only moves it; one that cannot be read is a gap.
 */
export function changesOf(update: Raw, users: Map<string, Raw>, nowSeconds: number, chats: Map<string, Raw>): Change[] {
  const cls: unknown = update?.className
  const pts: number | null = typeof update?.pts === 'number' ? update.pts : null
  const ptsCount: number | null = typeof update?.ptsCount === 'number' ? update.ptsCount : null
  // Telegram says the live updates have a hole in them: ask for the difference, do not trust what follows.
  if (cls === 'UpdatesTooLong') return [{ type: 'gap', reason: 'updates too long' }]
  if (cls === 'UpdateShortMessage') {
    // A message in a chat with a person, in the short form Telegram uses for one: no peer object, the user's id and the text. One that cannot be read is NOT dropped quietly: it is
    // a hole in what was seen, so the sync catches up from the stored position (which has the message, in the difference's full form).
    if (typeof update.id !== 'number' || typeof update.date !== 'number' || update.userId === undefined) {
      return [{ type: 'gap', reason: 'unreadable update' }]
    }
    const message: PortMessage = {
      chatId: idString(update.userId),
      kind: users.get(idString(update.userId))?.bot === true ? 'bot' : 'user',
      id: update.id,
      at: iso(update.date),
      out: update.out === true,
      text: typeof update.message === 'string' ? update.message : '',
    }
    return [{ type: 'message', message, pts, ptsCount, date: update.date }]
  }
  if (cls === 'UpdateShortChatMessage') {
    // A message in a basic group, in the short form Telegram uses for one: the group's and the sender's ids and the text. As for a person's, one that cannot be read is a hole, never a position
    // to pass, and the sync catches up from the stored position (the difference has it in its full form).
    if (typeof update.id !== 'number' || typeof update.date !== 'number' || update.chatId === undefined || update.fromId === undefined) {
      return [{ type: 'gap', reason: 'unreadable update' }]
    }
    const out = update.out === true
    const replyTo = typeof update.replyTo?.replyToMsgId === 'number' ? update.replyTo.replyToMsgId : undefined
    const message: PortMessage = {
      chatId: groupChatId(idString(update.chatId)),
      kind: 'group',
      id: update.id,
      at: iso(update.date),
      out,
      text: typeof update.message === 'string' ? update.message : '',
      ...(!out && { sender: senderById(update.fromId, users) }),
      ...(!out && update.mentioned === true && { mentionsMe: true }),
      ...(replyTo !== undefined && { replyTo }),
    }
    return [{ type: 'message', message, pts, ptsCount, date: update.date }]
  }
  const box = boxOf(update)
  const at = box === null ? {} : { box }
  if (cls === 'UpdateNewMessage' || cls === 'UpdateNewChannelMessage') {
    const message = messageOf(update.message, users, chats)
    const date = typeof update.message?.date === 'number' ? update.message.date : nowSeconds
    if (message && message.kind !== 'other') return [{ type: 'message', message, pts, ptsCount, date, ...at }]
    // A plain message that could not be read is a hole, not a position to pass; a service message is only a position. A channel message whose channel the update did not describe is a
    // hole in that channel alone.
    if (update.message?.className === 'Message') return [{ type: 'gap', reason: 'unreadable update', ...at }]
    return pts === null ? [] : [{ type: 'pts', pts, ptsCount, date, ...at }]
  }
  if (cls === 'UpdateEditMessage' || cls === 'UpdateEditChannelMessage') {
    const edit = editOf(update.message, users, chats)
    const date = typeof update.message?.editDate === 'number' ? update.message.editDate : nowSeconds
    if (edit) return [{ type: 'edit', edit, pts, ptsCount, date, ...at }]
    // An edit of a plain message that cannot be mapped is a hole, as a new one is: the edit would be lost behind the position. Anything else (a service message) is only a position.
    if (update.message?.className === 'Message') return [{ type: 'gap', reason: 'unreadable update', ...at }]
    return pts === null ? [] : [{ type: 'pts', pts, ptsCount, date, ...at }]
  }
  if (cls === 'UpdateDeleteMessages' || cls === 'UpdateDeleteChannelMessages') {
    const deletion = deletionOf(update, nowSeconds)
    if (deletion) return [{ type: 'delete', deletion, pts, ptsCount, date: nowSeconds, ...at }]
    return pts === null ? [] : [{ type: 'pts', pts, ptsCount, date: nowSeconds, ...at }]
  }
  if (cls === 'UpdateReadHistoryInbox' || cls === 'UpdateReadChannelInbox') {
    // The owner read a chat. It takes a position like any other update of its box, and the read itself is carried with it. One that cannot be read is NOT only a position: the read
    // would be lost behind it, so it is a hole and the sync catches up from the stored position (the difference carries the read in its full form).
    const read = readOf(update, nowSeconds)
    if (read) return [{ type: 'read', read, pts, ptsCount, date: nowSeconds, ...at }]
    return [{ type: 'gap', reason: 'unreadable update', ...at }]
  }
  // NO UPDATE THAT CARRIES A MESSAGE IS EVER ONLY A POSITION. Every form that does is handled above (a message, an edit, the two short forms); one that is not (a form this build does not know,
  // or a known one in a shape it cannot read) is a hole, so the sync catches up from the stored position and the message is fetched in the difference's full form.
  if (pts !== null && (typeof update.message === 'string' || update.message?.className === 'Message')) return [{ type: 'gap', reason: 'unreadable update', ...at }]
  // Any other update of a channel that took a position (a pin, a web page) moves its position; one that took none is nothing.
  if (box !== null) return pts !== null && ptsCount !== null ? [{ type: 'pts', pts, ptsCount, date: nowSeconds, box }] : []
  if (pts !== null && typeof cls === 'string' && cls.startsWith('Update')) return [{ type: 'pts', pts, ptsCount, date: nowSeconds }]
  return []
}

/**
 * Watches GramJS's connection-state objects (`state` -1 disconnected, 0 broken, 1 connected; they have no className) and says `reconnect` once when the connection comes back
 * after it dropped: updates may have been missed in between and GramJS does not fill the hole. Returns whether the object was a connection state (and so is not an update).
 * The first connect is before the handler exists and says nothing.
 */
export function watchConnection(emit: (change: Change) => void): (update: Raw) => boolean {
  let dropped = false
  return (update) => {
    if (!update || update.className !== undefined || typeof update.state !== 'number') return false
    if (update.state <= 0) dropped = true
    else if (dropped) {
      dropped = false
      emit({ type: 'gap', reason: 'reconnect' })
    }
    return true
  }
}

/** The messages, edits and deletions in some updates and new messages, mapped: the part a difference and a channel's difference share. */
function contentOf(
  newMessages: Raw[],
  otherUpdates: Raw[],
  users: Map<string, Raw>,
  chats: Map<string, Raw>,
  nowSeconds: number,
  keep: (chatId: string) => boolean,
): { messages: PortMessage[]; edits: PortEdit[]; deletions: PortDeletion[]; reads?: PortRead[] } {
  const messages: PortMessage[] = []
  for (const m of newMessages) {
    const mapped = messageOf(m, users, chats)
    if (mapped && mapped.kind !== 'other' && keep(mapped.chatId)) messages.push(mapped)
  }
  const edits: PortEdit[] = []
  const deletions: PortDeletion[] = []
  const reads: PortRead[] = []
  for (const u of otherUpdates) {
    if (u?.className === 'UpdateEditMessage' || u?.className === 'UpdateEditChannelMessage') {
      const edit = editOf(u.message, users, chats)
      if (edit && keep(edit.chatId)) edits.push(edit)
    } else if (u?.className === 'UpdateDeleteMessages' || u?.className === 'UpdateDeleteChannelMessages') {
      const deletion = deletionOf(u, nowSeconds)
      if (deletion && keep(deletion.chatId ?? '')) deletions.push(deletion)
    } else if (u?.className === 'UpdateReadHistoryInbox' || u?.className === 'UpdateReadChannelInbox') {
      const read = readOf(u, nowSeconds)
      if (read && keep(read.chatId)) reads.push(read)
    }
  }
  return { messages, edits, deletions, ...(reads.length > 0 && { reads }) }
}

/**
 * `updates.getDifference`'s answer, mapped. The new messages are the account's (a person's chats and basic groups); an edit or a deletion rides in `otherUpdates`. A supergroup and a
 * channel have a position of their own and are asked for by their own difference (`channelChangesOf`), so what the account's answer holds of them is left out. The position to
 * continue from is `state` (a whole difference) or `intermediateState` (a slice).
 */
export function differenceOf(r: Raw, nowSeconds: number): Omit<Changes, 'next'> & { state: Raw | null } {
  const className: unknown = r?.className
  if (className === 'updates.DifferenceEmpty') return { kind: 'empty', messages: [], edits: [], deletions: [], state: null }
  if (className === 'updates.DifferenceTooLong') return { kind: 'too-long', messages: [], edits: [], deletions: [], state: null }
  const content = contentOf(r.newMessages ?? [], r.otherUpdates ?? [], usersById(r.users), chatsByKey(r.chats), nowSeconds, (chatId) => !hasOwnPosition(chatId))
  const slice = className === 'updates.DifferenceSlice'
  return { kind: slice ? 'slice' : 'changes', ...content, state: slice ? r.intermediateState : r.state }
}

/**
 * `updates.getChannelDifference`'s answer for one supergroup or channel, mapped. `final` false means more to ask for from the position this answer ends at (`pts`); a gap too long to ask
 * for is the sync's to read the chat instead.
 */
export function channelChangesOf(r: Raw, nowSeconds: number): ChannelChanges {
  const className: unknown = r?.className
  const pts = typeof r?.pts === 'number' ? r.pts : undefined
  if (className === 'updates.ChannelDifferenceEmpty') return { kind: 'empty', messages: [], edits: [], deletions: [], ...(pts !== undefined && { next: pts }) }
  if (className === 'updates.ChannelDifferenceTooLong') return { kind: 'too-long', messages: [], edits: [], deletions: [] }
  const content = contentOf(r.newMessages ?? [], r.otherUpdates ?? [], usersById(r.users), chatsByKey(r.chats), nowSeconds, () => true)
  return { kind: r.final === false ? 'slice' : 'changes', ...content, ...(pts !== undefined && { next: pts }) }
}

/** `UpdateDeleteMessages` (ids and no chat) and `UpdateDeleteChannelMessages` (the channel's ids, and the channel). */
export function deletionOf(update: Raw, atSeconds: number): PortDeletion | null {
  const className = update?.className
  if ((className !== 'UpdateDeleteMessages' && className !== 'UpdateDeleteChannelMessages') || !Array.isArray(update.messages) || update.messages.length === 0) return null
  const ids = update.messages.filter((n: unknown): n is number => typeof n === 'number')
  if (className === 'UpdateDeleteChannelMessages') {
    return update.channelId === undefined ? null : { chatId: channelChatId(idString(update.channelId)), ids, at: iso(atSeconds) }
  }
  return { ids, at: iso(atSeconds) }
}
