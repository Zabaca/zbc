import { describe, expect, test } from 'bun:test'
import { hasOwnPosition, rawChatId } from '../../inbox/src/telegram/wire'
import { affectedOf, changesOf, channelChangesOf, readOf, chatOf, chatsByKey, differenceOf, editOf, entitiesOf, mediaLabel, messageOf, messagesByTop, offsetOf, personOf, sentOf, textOf, usersById, watchConnection } from '../src/mapping'
import type { Change } from '../src/sync-port'

/**
 * The mappers over objects of the shape GramJS gives (className, camelCase fields, ids that print as decimal numbers). The shapes are read from GramJS's types, not from a live Telegram:
 * the hand test is what proves them against the real thing. What these pin is that an odd object is left out and never throws, and that the fields the bridge sends are the right ones.
 */

// Nothing described: the groups and channels an answer names, when a test has none.
const none = new Map<string, any>()
const big = (n: string) => ({ toString: () => n })
const DATE = 1_794_000_000
const iso = (s: number) => new Date(s * 1000).toISOString()

const dana = { className: 'User', id: big('2001'), accessHash: big('77'), firstName: 'Dana', lastName: 'Reyes', username: 'dana_r', phone: '16265550123', bot: false }
const bot = { className: 'User', id: big('5001'), accessHash: big('78'), firstName: 'Weather', bot: true }
const users = usersById([dana, bot])

const privateMessage = (over: Record<string, unknown> = {}) => ({
  className: 'Message',
  id: 41,
  peerId: { className: 'PeerUser', userId: big('2001') },
  date: DATE,
  out: false,
  message: 'Friday works',
  ...over,
})

describe('people', () => {
  test('a user is a person with the name as the server gives it, a bot flag and a phone only when it is digits', () => {
    expect(personOf(dana)).toEqual({ id: '2001', name: 'Dana Reyes', bot: false, username: 'dana_r', phone: '16265550123' })
    expect(personOf(bot)).toEqual({ id: '5001', name: 'Weather', bot: true })
    expect(personOf({ ...dana, phone: '+1 626' })?.phone).toBeUndefined()
    expect(personOf({ ...dana, firstName: undefined, lastName: undefined })?.name).toBe('')
  })

  test('anything that is not a user is nobody', () => {
    expect(personOf(undefined)).toBeNull()
    expect(personOf({ className: 'Channel', id: big('1') })).toBeNull()
    expect(personOf({ className: 'UserEmpty', id: big('1') })).toBeNull()
  })
})

describe('messages', () => {
  test('a message in a chat with a person is that chat’s, with its text, time, direction and the person', () => {
    expect(messageOf(privateMessage(), users, none)).toEqual({
      chatId: '2001',
      kind: 'user',
      id: 41,
      at: iso(DATE),
      out: false,
      text: 'Friday works',
      person: { id: '2001', name: 'Dana Reyes', bot: false, username: 'dana_r', phone: '16265550123' },
    })
  })

  test('the owner’s own message in the same chat is out, and the chat is still the other person’s', () => {
    expect(messageOf(privateMessage({ out: true }), users, none)).toMatchObject({ chatId: '2001', out: true })
  })

  test('a chat with a bot is a bot’s; a group or a channel carries no person, and its id is the wire’s, which a user’s can never be', () => {
    expect(messageOf(privateMessage({ peerId: { className: 'PeerUser', userId: big('5001') } }), users, none)).toMatchObject({ chatId: '5001', kind: 'bot' })
    expect(messageOf(privateMessage({ peerId: { className: 'PeerChat', chatId: big('9') } }), users, none)).toMatchObject({ chatId: '-9', kind: 'group' })
    expect(messageOf(privateMessage({ peerId: { className: 'PeerChannel', channelId: big('10') } }), users, none)?.person).toBeUndefined()
  })

  test('an edit carries its edit time; a service message, an empty one and a malformed one are left out', () => {
    expect(messageOf(privateMessage({ editDate: DATE + 60 }), users, none)?.editedAt).toBe(iso(DATE + 60))
    expect(messageOf({ className: 'MessageService', id: 1 }, users, none)).toBeNull()
    expect(messageOf({ className: 'MessageEmpty', id: 1 }, users, none)).toBeNull()
    expect(messageOf(privateMessage({ date: undefined }), users, none)).toBeNull()
    expect(messageOf(privateMessage({ peerId: undefined }), users, none)).toBeNull()
    expect(messageOf(null, users, none)).toBeNull()
  })

  test('a message with no text is the label of what it carries, in words and never a file name', () => {
    const photo = { className: 'MessageMediaPhoto' }
    const voice = { className: 'MessageMediaDocument', document: { attributes: [{ className: 'DocumentAttributeAudio', voice: true }] } }
    const file = { className: 'MessageMediaDocument', document: { attributes: [{ className: 'DocumentAttributeFilename', fileName: 'secret-plans.pdf' }] } }
    expect(mediaLabel(photo)).toBe('[Photo]')
    expect(mediaLabel(voice)).toBe('[Voice note]')
    expect(mediaLabel(file)).toBe('[File]')
    expect(mediaLabel({ className: 'MessageMediaGeo' })).toBe('[Location]')
    expect(mediaLabel({ className: 'MessageMediaWebPage' })).toBe('')
    expect(mediaLabel(undefined)).toBe('')
    expect(textOf({ message: '', media: photo })).toBe('[Photo]')
    expect(textOf({ message: 'Look', media: photo })).toBe('Look')
    expect(textOf({ message: '', media: file })).not.toContain('secret-plans')
  })

  test('an edit is a port edit of a chat the bridge can name: a person, a group, a channel; not a channel with no description', () => {
    expect(editOf(privateMessage({ editDate: DATE + 5, message: 'fixed' }), users, none)).toEqual({ chatId: '2001', id: 41, text: 'fixed', at: iso(DATE + 5) })
    expect(editOf(privateMessage({ peerId: { className: 'PeerChat', chatId: big('9') }, editDate: DATE + 5, message: 'fixed' }), users, none)).toEqual({ chatId: '-9', id: 41, text: 'fixed', at: iso(DATE + 5) })
    expect(editOf(privateMessage({ peerId: { className: 'PeerChannel', channelId: big('10') } }), users, none)).toBeNull()
  })
})

describe('dialogs', () => {
  const dialog = (over: Record<string, unknown> = {}) => ({
    className: 'Dialog',
    peer: { className: 'PeerUser', userId: big('2001') },
    topMessage: 41,
    readInboxMaxId: 40,
    folderId: undefined,
    notifySettings: { muteUntil: undefined },
    ...over,
  })
  const tops = messagesByTop([privateMessage()])

  test('a chat with a person: its read mark, whether it is muted or archived, its top message and what to ask about it again', () => {
    expect(chatOf(dialog(), users, tops, DATE, none)).toEqual({
      id: '2001',
      kind: 'user',
      person: { id: '2001', name: 'Dana Reyes', bot: false, username: 'dana_r', phone: '16265550123' },
      peer: 'user',
      accessHash: '77',
      muted: false,
      archived: false,
      readInboxMaxId: 40,
      topMessageId: 41,
      topMessageAt: iso(DATE),
    })
    expect(chatOf(dialog({ notifySettings: { muteUntil: DATE + 1000 } }), users, tops, DATE, none)?.muted).toBe(true)
    expect(chatOf(dialog({ notifySettings: { muteUntil: DATE - 1000 } }), users, tops, DATE, none)?.muted).toBe(false)
    expect(chatOf(dialog({ folderId: 1 }), users, tops, DATE, none)?.archived).toBe(true)
  })

  test('a bot is a bot; a group or channel the answer did not include, and a user it did not include, are other', () => {
    expect(chatOf(dialog({ peer: { className: 'PeerUser', userId: big('5001') } }), users, new Map(), DATE, none)?.kind).toBe('bot')
    expect(chatOf(dialog({ peer: { className: 'PeerChat', chatId: big('9') } }), users, tops, DATE, none)).toMatchObject({ id: '-9', kind: 'other' })
    expect(chatOf(dialog({ peer: { className: 'PeerChannel', channelId: big('9000') } }), users, tops, DATE, none)).toMatchObject({ id: '-1009000', kind: 'other' })
    expect(chatOf(dialog({ peer: { className: 'PeerUser', userId: big('3999') } }), users, tops, DATE, none)?.kind).toBe('other')
    expect(chatOf({ className: 'Dialog', peer: undefined }, users, tops, DATE, none)).toBeNull()
  })

  test('a basic group, a supergroup and a broadcast channel: title, kind, the id the wire spells, and the channel’s own position from the dialog', () => {
    const groups = chatsByKey([
      { className: 'Chat', id: big('9'), title: 'Founders' },
      { className: 'Channel', id: big('9000'), megagroup: true, title: 'Neighbours', accessHash: big('55') },
      { className: 'Channel', id: big('9001'), broadcast: true, title: 'Status', accessHash: big('56') },
    ])
    const base = { muted: false, archived: false, readInboxMaxId: 0, topMessageId: 0, topMessageAt: null }
    expect(chatOf(dialog({ peer: { className: 'PeerChat', chatId: big('9') }, topMessage: 0, readInboxMaxId: 0 }), users, new Map(), DATE, groups)).toEqual({
      id: '-9',
      kind: 'group',
      title: 'Founders',
      peer: 'chat',
      accessHash: '0',
      ...base,
    })
    expect(chatOf(dialog({ peer: { className: 'PeerChannel', channelId: big('9000') }, topMessage: 0, readInboxMaxId: 0, pts: 4410 }), users, new Map(), DATE, groups)).toEqual({
      id: '-1009000',
      kind: 'group',
      title: 'Neighbours',
      peer: 'channel',
      accessHash: '55',
      pts: 4410,
      ...base,
    })
    expect(chatOf(dialog({ peer: { className: 'PeerChannel', channelId: big('9001') }, topMessage: 0, readInboxMaxId: 0 }), users, new Map(), DATE, groups)).toMatchObject({ id: '-1009001', kind: 'channel', title: 'Status' })
    // Whose archive and mute it is are read as for a person.
    expect(chatOf(dialog({ peer: { className: 'PeerChat', chatId: big('9') }, folderId: 1, notifySettings: { muteUntil: DATE + 9 } }), users, new Map(), DATE, groups)).toMatchObject({ archived: true, muted: true })
  })

  test('a group the answer marks forbidden is other, and a basic group and a channel with one number are not mixed', () => {
    const forbidden = chatsByKey([{ className: 'ChatForbidden', id: big('9'), title: 'Gone' }])
    expect(chatOf(dialog({ peer: { className: 'PeerChat', chatId: big('9') } }), users, new Map(), DATE, forbidden)?.kind).toBe('other')
    const both = chatsByKey([{ className: 'Chat', id: big('9'), title: 'Basic' }, { className: 'Channel', id: big('9'), broadcast: true, title: 'Cast', accessHash: big('1') }])
    expect(chatOf(dialog({ peer: { className: 'PeerChat', chatId: big('9') } }), users, new Map(), DATE, both)).toMatchObject({ id: '-9', title: 'Basic' })
    expect(chatOf(dialog({ peer: { className: 'PeerChannel', channelId: big('9') } }), users, new Map(), DATE, both)).toMatchObject({ id: '-1009', title: 'Cast', kind: 'channel' })
  })
})

describe('live updates', () => {
  test('a new message in a chat with a person is a message with the account’s position after it', () => {
    expect(changesOf({ className: 'UpdateNewMessage', message: privateMessage(), pts: 501, ptsCount: 1 }, users, 1, none)).toEqual([
      { type: 'message', message: expect.objectContaining({ chatId: '2001', id: 41 }), pts: 501, ptsCount: 1, date: DATE },
    ])
  })

  test('the short form of a private message is the same thing', () => {
    const [c] = changesOf({ className: 'UpdateShortMessage', id: 42, userId: big('2001'), message: 'On my way', date: DATE, out: true, pts: 502, ptsCount: 1 }, users, 1, none)
    expect(c).toEqual({
      type: 'message',
      message: { chatId: '2001', kind: 'user', id: 42, at: iso(DATE), out: true, text: 'On my way' },
      pts: 502,
      ptsCount: 1,
      date: DATE,
    })
  })

  test('an edit and a deletion; a deletion names ids and no chat', () => {
    expect(changesOf({ className: 'UpdateEditMessage', message: privateMessage({ editDate: DATE + 9, message: 'fixed' }), pts: 503, ptsCount: 1 }, users, 1, none)).toEqual([
      { type: 'edit', edit: { chatId: '2001', id: 41, text: 'fixed', at: iso(DATE + 9) }, pts: 503, ptsCount: 1, date: DATE + 9 },
    ])
    expect(changesOf({ className: 'UpdateDeleteMessages', messages: [41, 42], pts: 504, ptsCount: 2 }, users, DATE, none)).toEqual([
      { type: 'delete', deletion: { ids: [41, 42], at: iso(DATE) }, pts: 504, ptsCount: 2, date: DATE },
    ])
  })

  test('a read mark that cannot be read is a hole, never a position: the read would be lost behind it, so the sync catches up from the stored position', () => {
    expect(changesOf({ className: 'UpdateReadHistoryInbox', pts: 506, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    // In a channel's line it is that channel's hole alone.
    expect(changesOf({ className: 'UpdateReadChannelInbox', channelId: big('9000'), pts: 4421 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update', box: '-1009000' }])
    // A peer with no id is unreadable too; it must never become the chat "undefined", which the space would refuse for ever.
    expect(changesOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerUser' }, maxId: 4, pts: 508, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    expect(changesOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerChat' }, maxId: 4, pts: 508, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
  })

  test('other updates that are not a read mark: a user status is nothing, and nothing at all is nothing', () => {
    expect(changesOf({ className: 'UpdateUserStatus' }, users, DATE, none)).toEqual([])
    expect(changesOf({}, users, DATE, none)).toEqual([])
    expect(changesOf(undefined, users, DATE, none)).toEqual([])
  })

  test('the owner reading a chat is a read change that keeps its place in the line: a person’s, a basic group’s, a supergroup’s or a channel’s, each under its own chat id', () => {
    const at = iso(DATE)
    expect(changesOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerUser', userId: big('2001') }, maxId: 41, stillUnreadCount: 0, pts: 506, ptsCount: 1 }, users, DATE, none)).toEqual([
      { type: 'read', read: { chatId: '2001', upTo: 41, at }, pts: 506, ptsCount: 1, date: DATE },
    ])
    expect(changesOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerChat', chatId: big('9') }, maxId: 7, pts: 507, ptsCount: 1 }, users, DATE, none)).toEqual([
      { type: 'read', read: { chatId: '-9', upTo: 7, at }, pts: 507, ptsCount: 1, date: DATE },
    ])
    // A channel's read mark carries the channel's own position and no count: it names its box and moves nothing by itself.
    expect(changesOf({ className: 'UpdateReadChannelInbox', channelId: big('9000'), maxId: 8, stillUnreadCount: 0, pts: 4421 }, users, DATE, none)).toEqual([
      { type: 'read', read: { chatId: '-1009000', upTo: 8, at }, pts: 4421, ptsCount: null, date: DATE, box: '-1009000' },
    ])
  })

  test('the other side reading the owner’s messages (the outbox forms) is not the owner reading: only a position', () => {
    expect(changesOf({ className: 'UpdateReadHistoryOutbox', peer: { className: 'PeerUser', userId: big('2001') }, maxId: 41, pts: 11, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'pts', pts: 11, ptsCount: 1, date: DATE }])
    expect(readOf({ className: 'UpdateReadChannelOutbox', channelId: big('9000'), maxId: 8 }, DATE)).toBeNull()
  })

  test('a read mark that names no message, or a peer it cannot place, reads as nothing', () => {
    expect(readOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerUser', userId: big('2001') }, maxId: 0 }, DATE)).toBeNull()
    expect(readOf({ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerSomething' }, maxId: 4 }, DATE)).toBeNull()
    expect(readOf({ className: 'UpdateReadChannelInbox', maxId: 4 }, DATE)).toBeNull()
  })

  test('a peer or channel with no id, or one that is not a number, names no chat: it is never the chat "undefined"', () => {
    for (const peer of [{ className: 'PeerUser' }, { className: 'PeerUser', userId: null }, { className: 'PeerUser', userId: big('undefined') }, { className: 'PeerChat' }, { className: 'PeerChannel' }, { className: 'PeerChannel', channelId: big('x9') }]) {
      expect(readOf({ className: 'UpdateReadHistoryInbox', peer, maxId: 4 }, DATE), JSON.stringify(peer)).toBeNull()
    }
    expect(readOf({ className: 'UpdateReadChannelInbox', channelId: big('undefined'), maxId: 4 }, DATE)).toBeNull()
    expect(readOf({ className: 'UpdateReadChannelInbox', channelId: null, maxId: 4 }, DATE)).toBeNull()
  })

  test('a read mark in a difference whose chat is unreadable is left out, never sent with an id of "undefined"', () => {
    const r = { className: 'updates.Difference', users: [], chats: [], newMessages: [], otherUpdates: [{ className: 'UpdateReadHistoryInbox', peer: { className: 'PeerUser' }, maxId: 4 }], state: { pts: 9 } }
    expect(differenceOf(r, DATE).reads).toBeUndefined()
  })

  test('what messages.ReadHistory answers (AffectedMessages) is its position, and a channel’s plain Bool is none', () => {
    expect(affectedOf({ className: 'messages.AffectedMessages', pts: 510, ptsCount: 1 })).toEqual({ pts: 510, ptsCount: 1 })
    expect(affectedOf({ className: 'BoolTrue' })).toBeNull()
    expect(affectedOf(true)).toBeNull()
    expect(affectedOf(undefined)).toBeNull()
  })

  test('updatesTooLong is a gap: Telegram says the live updates have a hole', () => {
    expect(changesOf({ className: 'UpdatesTooLong' }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'updates too long' }])
  })

  test('a private message that cannot be read is a gap, not a position to pass; a service message and a group’s are only positions', () => {
    expect(changesOf({ className: 'UpdateShortMessage', userId: big('2001'), pts: 7, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    const unreadable = privateMessage({ date: undefined })
    expect(changesOf({ className: 'UpdateNewMessage', message: unreadable, pts: 8, ptsCount: 1 }, users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    expect(changesOf({ className: 'UpdateNewMessage', message: { className: 'MessageService', id: 9 }, pts: 9, ptsCount: 1 }, users, DATE, none)).toEqual([
      { type: 'pts', pts: 9, ptsCount: 1, date: DATE },
    ])
  })
})

describe('the account’s difference', () => {
  test('empty and too-long carry nothing', () => {
    expect(differenceOf({ className: 'updates.DifferenceEmpty' }, DATE)).toMatchObject({ kind: 'empty', messages: [], state: null })
    expect(differenceOf({ className: 'updates.DifferenceTooLong' }, DATE)).toMatchObject({ kind: 'too-long', messages: [], state: null })
  })

  test('a difference carries the new messages (a basic group’s too), edits and deletions, leaves supergroups and channels to their own difference, and continues from its state', () => {
    const state = { pts: 600, qts: 0, date: DATE, seq: 3 }
    const channelMessage = privateMessage({ id: 77, peerId: { className: 'PeerChannel', channelId: big('9000') } })
    const r = {
      className: 'updates.Difference',
      users: [dana],
      chats: [{ className: 'Chat', id: big('9'), title: 'Founders' }, { className: 'Channel', id: big('9000'), megagroup: true, title: 'Neighbours', accessHash: big('55') }],
      newMessages: [privateMessage(), privateMessage({ id: 43, peerId: { className: 'PeerChat', chatId: big('9') } }), channelMessage],
      otherUpdates: [
        { className: 'UpdateEditMessage', message: privateMessage({ editDate: DATE + 1, message: 'fixed' }) },
        { className: 'UpdateDeleteMessages', messages: [30] },
        { className: 'UpdateEditChannelMessage', message: { ...channelMessage, editDate: DATE + 2 } },
        { className: 'UpdateDeleteChannelMessages', channelId: big('9000'), messages: [5] },
        { className: 'UpdateReadHistoryInbox', peer: { className: 'PeerUser', userId: big('2001') }, maxId: 41 },
        { className: 'UpdateReadHistoryOutbox', peer: { className: 'PeerUser', userId: big('2001') }, maxId: 40 },
      ],
      state,
    }
    const d = differenceOf(r, DATE)
    expect(d.kind).toBe('changes')
    expect(d.messages.map((m) => `${m.chatId}:${m.id}`)).toEqual(['2001:41', '-9:43'])
    expect(d.edits).toEqual([{ chatId: '2001', id: 41, text: 'fixed', at: iso(DATE + 1) }])
    expect(d.deletions).toEqual([{ ids: [30], at: iso(DATE) }])
    // The owner read the chat on another device: carried. The other side reading the owner's messages is not.
    expect(d.reads).toEqual([{ chatId: '2001', upTo: 41, at: iso(DATE) }])
    expect(d.state).toBe(state)
  })

  test('a slice continues from its intermediate state', () => {
    const intermediate = { pts: 550 }
    expect(differenceOf({ className: 'updates.DifferenceSlice', users: [], newMessages: [], otherUpdates: [], intermediateState: intermediate, state: { pts: 1 } }, DATE)).toMatchObject({ kind: 'slice', state: intermediate })
  })
})

describe('paging through the dialog list', () => {
  const channel = { className: 'Channel', id: big('9000'), accessHash: big('55') }
  const chats = usersById([channel])
  const groupMessage = { className: 'Message', id: 12, date: DATE - 50, peerId: { className: 'PeerChat', chatId: big('9') }, message: 'hi' }
  const channelMessage = { className: 'Message', id: 13, date: DATE - 60, peerId: { className: 'PeerChannel', channelId: big('9000') }, message: 'post' }
  const messages = messagesByTop([privateMessage(), groupMessage, channelMessage])

  test('a message is found by the kind of peer it is in as well as the ids, so a user and a group with the same number are not mixed', () => {
    const same = { className: 'Message', id: 41, date: DATE, peerId: { className: 'PeerChat', chatId: big('2001') } }
    const both = messagesByTop([privateMessage(), same])
    expect([...both.keys()].sort()).toEqual(['G2001:41', 'U2001:41'])
  })

  test('the next page starts after the last dialog whatever kind it is: a person, a group, a channel', () => {
    expect(offsetOf({ peer: { className: 'PeerUser', userId: big('2001') }, topMessage: 41 }, messages, users, chats)).toEqual({
      date: DATE,
      id: 41,
      peer: { kind: 'user', id: '2001', accessHash: '77' },
    })
    expect(offsetOf({ peer: { className: 'PeerChat', chatId: big('9') }, topMessage: 12 }, messages, users, chats)).toEqual({ date: DATE - 50, id: 12, peer: { kind: 'chat', id: '9' } })
    expect(offsetOf({ peer: { className: 'PeerChannel', channelId: big('9000') }, topMessage: 13 }, messages, users, chats)).toEqual({
      date: DATE - 60,
      id: 13,
      peer: { kind: 'channel', id: '9000', accessHash: '55' },
    })
  })

  test('a peer whose access hash is not in the answer still pages, with an empty peer; a dialog whose top message is not in the answer cannot', () => {
    expect(offsetOf({ peer: { className: 'PeerChannel', channelId: big('9000') }, topMessage: 13 }, messages, users, new Map())?.peer).toEqual({ kind: 'empty' })
    expect(offsetOf({ peer: { className: 'PeerUser', userId: big('2001') }, topMessage: 999 }, messages, users, chats)).toBeNull()
    expect(offsetOf({ peer: undefined, topMessage: 1 }, messages, users, chats)).toBeNull()
  })
})

describe('a connection that drops and comes back', () => {
  test('says reconnect once, when it is connected again after a drop; the first connect and a repeated connected say nothing; these objects are not updates', () => {
    const said: Change[] = []
    const watch = watchConnection((c) => said.push(c))
    expect(watch({ state: 1 })).toBe(true) // the first connect: nothing to catch up
    expect(said).toEqual([])
    expect(watch({ state: -1 })).toBe(true) // disconnected
    expect(watch({ state: 0 })).toBe(true) // broken
    expect(said).toEqual([])
    expect(watch({ state: 1 })).toBe(true)
    expect(said).toEqual([{ type: 'gap', reason: 'reconnect' }])
    expect(watch({ state: 1 })).toBe(true)
    expect(said).toHaveLength(1)
    // An update is not a connection state.
    expect(watch({ className: 'UpdateNewMessage', pts: 1 })).toBe(false)
    expect(watch(undefined)).toBe(false)
  })
})

describe('groups and channels', () => {
  const ana = { className: 'User', id: big('3001'), accessHash: big('90'), firstName: 'Ana', lastName: 'Ruiz', phone: '16265550199' }
  const supergroup = { className: 'Channel', id: big('9000'), megagroup: true, title: 'Neighbours', accessHash: big('55') }
  const cast = { className: 'Channel', id: big('9001'), broadcast: true, title: 'Status', accessHash: big('56') }
  const basic = { className: 'Chat', id: big('9'), title: 'Founders' }
  const everyone = entitiesOf([dana, ana, supergroup, cast, basic])

  const inGroup = (over: Record<string, unknown> = {}) => ({
    className: 'Message',
    id: 70,
    peerId: { className: 'PeerChat', chatId: big('9') },
    fromId: { className: 'PeerUser', userId: big('3001') },
    date: DATE,
    out: false,
    message: 'Lunch?',
    ...over,
  })
  const inSupergroup = (over: Record<string, unknown> = {}) => inGroup({ peerId: { className: 'PeerChannel', channelId: big('9000') }, ...over })
  const post = (over: Record<string, unknown> = {}) => ({
    className: 'Message',
    id: 12,
    peerId: { className: 'PeerChannel', channelId: big('9001') },
    date: DATE,
    out: false,
    post: true,
    message: 'Incident resolved',
    ...over,
  })

  test('ids: a basic group is `-` and its id, a supergroup or channel is `-100` and its id, and only the second has a position of its own', () => {
    expect(rawChatId('-9')).toBe('9')
    expect(rawChatId('-1009000')).toBe('9000')
    expect(rawChatId('2001')).toBe('2001')
    expect(hasOwnPosition('-1009000')).toBe(true)
    expect(hasOwnPosition('-9')).toBe(false)
    expect(hasOwnPosition('2001')).toBe(false)
  })

  test('a message in a group names who wrote it, whether Telegram marks it as a mention of the owner, and the message it answers', () => {
    expect(messageOf(inGroup({ mentioned: true, replyTo: { className: 'MessageReplyHeader', replyToMsgId: 65 } }), everyone.users, everyone.chats)).toEqual({
      chatId: '-9',
      kind: 'group',
      id: 70,
      at: iso(DATE),
      out: false,
      text: 'Lunch?',
      sender: { id: '3001', name: 'Ana Ruiz', bot: false, phone: '16265550199' },
      mentionsMe: true,
      replyTo: 65,
    })
  })

  test('a group message with no mention and no reply carries neither; one from a user the answer did not describe names the id alone', () => {
    const plain = messageOf(inGroup(), everyone.users, everyone.chats)
    expect(plain).not.toHaveProperty('mentionsMe')
    expect(plain).not.toHaveProperty('replyTo')
    expect(messageOf(inGroup({ fromId: { className: 'PeerUser', userId: big('4004') } }), everyone.users, everyone.chats)?.sender).toEqual({ id: '4004', name: '' })
  })

  test('the owner’s own message in a group names no sender, and a reply to a story is no reply to a message', () => {
    const own = messageOf(inGroup({ out: true, fromId: { className: 'PeerUser', userId: big('2001') } }), everyone.users, everyone.chats)
    expect(own).toMatchObject({ out: true })
    expect(own).not.toHaveProperty('sender')
    expect(messageOf(inGroup({ replyTo: { className: 'MessageReplyStoryHeader' } }), everyone.users, everyone.chats)).not.toHaveProperty('replyTo')
  })

  test('a supergroup’s message is a group’s, a broadcast channel’s post is a channel’s with no sender, and a channel the answer did not describe is other', () => {
    expect(messageOf(inSupergroup(), everyone.users, everyone.chats)).toMatchObject({ chatId: '-1009000', kind: 'group', sender: { id: '3001' } })
    const channelPost = messageOf(post(), everyone.users, everyone.chats)
    expect(channelPost).toMatchObject({ chatId: '-1009001', kind: 'channel', text: 'Incident resolved' })
    expect(channelPost).not.toHaveProperty('sender')
    expect(channelPost).not.toHaveProperty('mentionsMe')
    expect(messageOf(post(), everyone.users, none)?.kind).toBe('other')
  })

  test('a live message in a supergroup or channel carries the channel’s own position and names the channel; a basic group’s is the account’s', () => {
    expect(changesOf({ className: 'UpdateNewChannelMessage', message: inSupergroup(), pts: 4411, ptsCount: 1 }, everyone.users, 1, everyone.chats)).toEqual([
      { type: 'message', message: expect.objectContaining({ chatId: '-1009000', id: 70 }), pts: 4411, ptsCount: 1, date: DATE, box: '-1009000' },
    ])
    expect(changesOf({ className: 'UpdateNewMessage', message: inGroup(), pts: 505, ptsCount: 1 }, everyone.users, 1, everyone.chats)).toEqual([
      { type: 'message', message: expect.objectContaining({ chatId: '-9' }), pts: 505, ptsCount: 1, date: DATE },
    ])
  })

  test('an edit and a deletion in a channel name it: the edit by its message, the deletion by the channel’s own ids', () => {
    expect(changesOf({ className: 'UpdateEditChannelMessage', message: post({ editDate: DATE + 5, message: 'fixed' }), pts: 31, ptsCount: 1 }, everyone.users, 1, everyone.chats)).toEqual([
      { type: 'edit', edit: { chatId: '-1009001', id: 12, text: 'fixed', at: iso(DATE + 5) }, pts: 31, ptsCount: 1, date: DATE + 5, box: '-1009001' },
    ])
    expect(changesOf({ className: 'UpdateDeleteChannelMessages', channelId: big('9001'), messages: [12, 13], pts: 32, ptsCount: 2 }, everyone.users, DATE, everyone.chats)).toEqual([
      { type: 'delete', deletion: { chatId: '-1009001', ids: [12, 13], at: iso(DATE) }, pts: 32, ptsCount: 2, date: DATE, box: '-1009001' },
    ])
  })

  test('another update of a channel that took a position (a pin) only moves its position; one that took none is nothing; a channel message that cannot be read is that channel’s gap', () => {
    expect(changesOf({ className: 'UpdatePinnedChannelMessages', channelId: big('9001'), pts: 33, ptsCount: 1 }, everyone.users, DATE, everyone.chats)).toEqual([
      { type: 'pts', pts: 33, ptsCount: 1, date: DATE, box: '-1009001' },
    ])
    expect(changesOf({ className: 'UpdateChannelTooLong', channelId: big('9001') }, everyone.users, DATE, everyone.chats)).toEqual([])
    expect(changesOf({ className: 'UpdateNewChannelMessage', message: post({ date: undefined }), pts: 34, ptsCount: 1 }, everyone.users, DATE, everyone.chats)).toEqual([
      { type: 'gap', reason: 'unreadable update', box: '-1009001' },
    ])
    expect(changesOf({ className: 'UpdateNewChannelMessage', message: post(), pts: 35, ptsCount: 1 }, everyone.users, DATE, none)).toEqual([{ type: 'gap', reason: 'unreadable update', box: '-1009001' }])
    expect(changesOf({ className: 'UpdateNewChannelMessage', message: { className: 'MessageService', id: 9, peerId: { className: 'PeerChannel', channelId: big('9001') } }, pts: 36, ptsCount: 1 }, everyone.users, DATE, everyone.chats)).toEqual([
      { type: 'pts', pts: 36, ptsCount: 1, date: DATE, box: '-1009001' },
    ])
  })

  test('a channel’s own difference: new messages and edits and deletions with the channel’s position, final or a slice, empty, too long', () => {
    const answer = {
      className: 'updates.ChannelDifference',
      final: true,
      pts: 4420,
      users: [ana],
      chats: [supergroup],
      newMessages: [inSupergroup({ id: 71 })],
      otherUpdates: [
        { className: 'UpdateEditChannelMessage', message: inSupergroup({ id: 70, editDate: DATE + 3, message: 'Lunch at 1?' }) },
        { className: 'UpdateDeleteChannelMessages', channelId: big('9000'), messages: [60] },
        { className: 'UpdateReadChannelInbox', channelId: big('9000'), maxId: 72 },
      ],
    }
    expect(channelChangesOf(answer, DATE)).toEqual({
      kind: 'changes',
      messages: [expect.objectContaining({ chatId: '-1009000', id: 71, sender: expect.objectContaining({ id: '3001' }) })],
      edits: [{ chatId: '-1009000', id: 70, text: 'Lunch at 1?', at: iso(DATE + 3) }],
      deletions: [{ chatId: '-1009000', ids: [60], at: iso(DATE) }],
      reads: [{ chatId: '-1009000', upTo: 72, at: iso(DATE) }],
      next: 4420,
    })
    expect(channelChangesOf({ ...answer, final: false }, DATE).kind).toBe('slice')
    expect(channelChangesOf({ className: 'updates.ChannelDifferenceEmpty', final: true, pts: 4420 }, DATE)).toEqual({ kind: 'empty', messages: [], edits: [], deletions: [], next: 4420 })
    expect(channelChangesOf({ className: 'updates.ChannelDifferenceTooLong' }, DATE)).toEqual({ kind: 'too-long', messages: [], edits: [], deletions: [] })
  })
})

describe('review round: no update that carries a message is ever only a position', () => {
  const ana = { className: 'User', id: big('3001'), accessHash: big('90'), firstName: 'Ana', lastName: 'Ruiz' }
  const buddy = { className: 'User', id: big('5001'), accessHash: big('91'), firstName: 'Build', bot: true }
  const known = entitiesOf([ana, buddy])
  const shortChat = (over: Record<string, unknown> = {}) => ({
    className: 'UpdateShortChatMessage',
    id: 90,
    fromId: big('3001'),
    chatId: big('9'),
    message: 'Lunch?',
    date: DATE,
    pts: 800,
    ptsCount: 1,
    ...over,
  })

  test('a basic group’s short form is a group message with its sender, mention and reply, and the account’s position after it', () => {
    expect(changesOf(shortChat({ mentioned: true, replyTo: { className: 'MessageReplyHeader', replyToMsgId: 61 } }), known.users, 1, known.chats)).toEqual([
      {
        type: 'message',
        message: { chatId: '-9', kind: 'group', id: 90, at: iso(DATE), out: false, text: 'Lunch?', sender: { id: '3001', name: 'Ana Ruiz', bot: false }, mentionsMe: true, replyTo: 61 },
        pts: 800,
        ptsCount: 1,
        date: DATE,
      },
    ])
  })

  test('the owner’s own short group message names no sender; a sender the update did not describe is the id alone, and a bot is a bot', () => {
    const [own] = changesOf(shortChat({ out: true, fromId: big('2001') }), known.users, 1, known.chats)
    expect(own).toMatchObject({ type: 'message', message: { out: true } })
    expect((own as { message: object }).message).not.toHaveProperty('sender')
    const [stranger] = changesOf(shortChat({ fromId: big('4004') }), known.users, 1, known.chats)
    expect((stranger as { message: { sender: unknown } }).message.sender).toEqual({ id: '4004', name: '' })
    const [bot] = changesOf(shortChat({ fromId: big('5001') }), known.users, 1, known.chats)
    expect((bot as { message: { sender: unknown } }).message.sender).toEqual({ id: '5001', name: 'Build', bot: true })
  })

  test('a short group message that cannot be read is a gap, never a position to pass', () => {
    for (const broken of [{ id: undefined }, { date: undefined }, { chatId: undefined }, { fromId: undefined }]) {
      expect(changesOf(shortChat(broken), known.users, DATE, known.chats)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    }
  })

  test('any other update that carries a message and a position is a gap, in the account’s line and in a channel’s; one with no position is nothing', () => {
    const unknown = { className: 'UpdateSomeFutureMessage', message: { className: 'Message', id: 5, date: DATE }, pts: 900, ptsCount: 1 }
    expect(changesOf(unknown, known.users, DATE, known.chats)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    expect(changesOf({ ...unknown, className: 'UpdateSomeFutureChannelMessage', channelId: big('9001') }, known.users, DATE, known.chats)).toEqual([
      { type: 'gap', reason: 'unreadable update', box: '-1009001' },
    ])
    expect(changesOf({ className: 'UpdateSomeFutureText', message: 'words', pts: 901, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    // A scheduled message is not delivered yet and takes no position.
    expect(changesOf({ className: 'UpdateNewScheduledMessage', message: { className: 'Message', id: 6, date: DATE } }, known.users, DATE, known.chats)).toEqual([])
    // A service message (an `Update` that carries a MessageService) is only a position, as before.
    expect(changesOf({ className: 'UpdateNewMessage', message: { className: 'MessageService', id: 9 }, pts: 9, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([
      { type: 'pts', pts: 9, ptsCount: 1, date: DATE },
    ])
  })

  test('every update class this build maps to a message, an edit or a deletion carries its position with it, and every position-only update carries no message', () => {
    const messageBearing = ['UpdateNewMessage', 'UpdateEditMessage', 'UpdateNewChannelMessage', 'UpdateEditChannelMessage']
    const message = { className: 'Message', id: 5, peerId: { className: 'PeerChat', chatId: big('9') }, fromId: { className: 'PeerUser', userId: big('3001') }, date: DATE, message: 'hi' }
    for (const className of messageBearing) {
      const [c] = changesOf({ className, message, pts: 10, ptsCount: 1 }, known.users, DATE, known.chats)
      expect(c?.type === 'pts', className).toBe(false)
    }
    for (const className of ['UpdateReadHistoryOutbox', 'UpdatePinnedMessages', 'UpdateWebPage', 'UpdateFolderPeers']) {
      expect(changesOf({ className, pts: 11, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([{ type: 'pts', pts: 11, ptsCount: 1, date: DATE }])
    }
  })
})

describe('review round 2: an edit that cannot be mapped is a hole', () => {
  const known = entitiesOf([])
  test('an edit of a plain message nobody can map is a gap, in the account’s line and a channel’s; an edit of a service message is only a position', () => {
    const broken = { className: 'Message', id: 5, peerId: { className: 'PeerChannel', channelId: big('9001') }, date: undefined }
    expect(changesOf({ className: 'UpdateEditMessage', message: { ...broken, peerId: undefined }, pts: 20, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([{ type: 'gap', reason: 'unreadable update' }])
    // A channel the update did not describe: that channel's gap.
    const edited = { className: 'Message', id: 5, peerId: { className: 'PeerChannel', channelId: big('9001') }, date: DATE, message: 'x', editDate: DATE + 1 }
    expect(changesOf({ className: 'UpdateEditChannelMessage', message: edited, pts: 21, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([{ type: 'gap', reason: 'unreadable update', box: '-1009001' }])
    expect(changesOf({ className: 'UpdateEditMessage', message: { className: 'MessageService', id: 6 }, pts: 22, ptsCount: 1 }, known.users, DATE, known.chats)).toEqual([{ type: 'pts', pts: 22, ptsCount: 1, date: DATE }])
  })
})

describe('what Telegram answers a send with', () => {
  const RANDOM = '4611686018427387000'
  test('a chat with a person: the short form carries the id, the time and the position the send took', () => {
    expect(sentOf({ className: 'UpdateShortSentMessage', id: 77, date: DATE, pts: 101, ptsCount: 1, out: true }, RANDOM, DATE + 5)).toEqual({ id: 77, at: iso(DATE), pts: 101, ptsCount: 1 })
  })
  test('a basic group: the envelope names the id by the random id, and the new message carries the account’s position', () => {
    const r = {
      className: 'Updates',
      updates: [
        { className: 'UpdateMessageID', id: 12, randomId: big(RANDOM) },
        { className: 'UpdateNewMessage', pts: 102, ptsCount: 1, message: { className: 'Message', id: 12, out: true, date: DATE + 1, peerId: { className: 'PeerChat', chatId: big('4455') } } },
      ],
    }
    expect(sentOf(r, RANDOM, DATE + 5)).toEqual({ id: 12, at: iso(DATE + 1), pts: 102, ptsCount: 1 })
  })
  test('a supergroup or channel: the position is the channel’s own and names its box', () => {
    const r = {
      className: 'Updates',
      updates: [
        { className: 'UpdateMessageID', id: 30, randomId: big(RANDOM) },
        { className: 'UpdateNewChannelMessage', pts: 51, ptsCount: 1, message: { className: 'Message', id: 30, out: true, date: DATE, peerId: { className: 'PeerChannel', channelId: big('1234567') } } },
      ],
    }
    expect(sentOf(r, RANDOM, DATE)).toEqual({ id: 30, at: iso(DATE), pts: 51, ptsCount: 1, box: '-1001234567' })
  })
  test('another random id in the answer is not ours; with none named, the one new message is; an answer with no id is null, never a guess', () => {
    const other = { className: 'UpdateMessageID', id: 9, randomId: big('1') }
    expect(sentOf({ className: 'Updates', updates: [other] }, RANDOM, DATE)).toBeNull()
    const one = { className: 'UpdateNewMessage', pts: 5, ptsCount: 1, message: { className: 'Message', id: 8, out: true, date: DATE } }
    expect(sentOf({ className: 'Updates', updates: [one] }, RANDOM, DATE)).toMatchObject({ id: 8, pts: 5 })
    expect(sentOf({ className: 'Updates', updates: [one, { ...one, message: { ...one.message, id: 9 } }] }, RANDOM, DATE)).toBeNull()
    expect(sentOf({ className: 'Whatever' }, RANDOM, DATE)).toBeNull()
    expect(sentOf(undefined, RANDOM, DATE)).toBeNull()
  })
})
