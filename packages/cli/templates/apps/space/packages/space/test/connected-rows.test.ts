// A room of a connected chat on the space's side (src/conversations.ts, chat.ts, reach.ts): it is a row of its own kind of channel, opened by the same key as any conversation of meet's, marked with where it comes from;
// its unread counts in the tab's title; and meet's answer is read strictly, so an answer of a shape it does not know is not drawn.
import { describe, expect, test } from 'bun:test'
import type { MeetConnectedConversation, MeetOverview } from '@space/workspace'
import { createInstall } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { unreadIn } from '../src/chat'
import { MAIN, mergeConversations } from '../src/conversations'
import { isMeetOverview } from '../src/reach'
import { meetViewOf, narrowMeet } from '../src/client/format'
import { meetTreeOf } from '../src/client/nav'

const me = { id: 'p-tessa', name: 'Tessa', kind: 'teammate' as const, address: 'tessa@northfield.example' }
const install = createInstall(declaration)
const room = (id: number, over: Partial<MeetConnectedConversation> = {}): MeetConnectedConversation => ({
  conversationId: id,
  chat: { id: 'harbor-chat', name: 'Harbor Chat' },
  roomKind: 'channel',
  name: 'general',
  privacy: 'private',
  memberCount: 2,
  createdAt: 1_000,
  link: 'https://chat.example/general',
  left: false,
  newest: { messageId: 5, at: 5_000, text: 'good morning', authorId: 'chat:harbor-chat', authorName: 'Rosa', mine: false },
  unread: 3,
  ...over,
})
const overview = (connected: MeetConnectedConversation[]): MeetOverview => ({ me, direct: [], channels: [], connected })

describe('rows', () => {
  test('a room of a connected chat is a channel row with its chat, kind and link, opened at the key any conversation of meet’s is', () => {
    const rows = mergeConversations({ install, self: [me.address], view: MAIN, inbox: null, meet: overview([room(31), room(32, { roomKind: 'direct', name: 'Rosa', newest: null, unread: 0 })]) }).rows
    expect(rows.filter((r) => r.type === 'channel').map((r) => r.type === 'channel' && [r.key, r.name, r.connected?.roomKind, r.connected?.chat.name, r.privacy, r.text, r.unread, r.lastBy])).toEqual([
      ['chat:channel:31', 'general', 'channel', 'Harbor Chat', 'private', 'good morning', 3, { name: 'Rosa' }],
      ['chat:channel:32', 'Rosa', 'direct', 'Harbor Chat', 'private', 'No messages yet.', 0, 'nobody'],
    ])
  })

  test('a meet that does not list connected rooms leaves none', () => {
    const rows = mergeConversations({ install, self: [me.address], view: MAIN, inbox: null, meet: { me, direct: [], channels: [] } }).rows
    expect(rows).toEqual([])
  })
})

describe('what the tab counts', () => {
  test('a room’s unread is in the number of the tab’s title', () => {
    expect(unreadIn({ direct: [], channels: [], connected: [room(31), room(32, { unread: 4 })], phone: null })).toBe(7)
    expect(unreadIn({ direct: [], channels: [], phone: null })).toBe(0)
  })
})

describe('what is read of meet’s answer', () => {
  test('a well-formed room is accepted and one with a wrong kind or privacy is not', () => {
    expect(isMeetOverview(overview([room(31)]))).toBe(true)
    expect(isMeetOverview({ me, direct: [], channels: [] })).toBe(true)
    expect(isMeetOverview(overview([room(31, { roomKind: 'forum' as never })]))).toBe(false)
    expect(isMeetOverview(overview([room(31, { privacy: 'public' as never })]))).toBe(false)
    expect(isMeetOverview({ me, direct: [], channels: [], connected: 'x' })).toBe(false)
  })
})

describe('the lists and the menu', () => {
  const rows = () =>
    mergeConversations({ install, self: [me.address], view: MAIN, inbox: null, meet: overview([room(31), room(32, { roomKind: 'direct', name: 'Rosa' }), room(33, { chat: { id: 'other', name: 'Other Chat' }, name: 'ops' })]) }).rows

  test('a connected channel is among the Channels, a connected direct message among Chat, and each chat has a list of its own', () => {
    const names = (view: Parameters<typeof narrowMeet>[1]) => narrowMeet(rows(), view).map((r) => r.name).sort()
    expect(names('channels')).toEqual(['general', 'ops'])
    expect(names('chat')).toEqual(['Rosa'])
    expect(names('in:harbor-chat')).toEqual(['Rosa', 'general'])
    expect(names('all')).toEqual(['Rosa', 'general', 'ops'])
  })

  test('the menu has an indented item for each chat under Channels, with the unread of its rooms', () => {
    const tree = meetTreeOf('in:harbor-chat', true, false, false, true, [{ id: 'harbor-chat', name: 'Harbor Chat', unread: 3 }])
    expect(tree.map((i) => [i.key, i.child === true, i.unread, i.active])).toEqual([
      ['all', false, 0, false],
      ['chat', false, 0, false],
      ['channels', false, 0, false],
      ['in:harbor-chat', true, 3, true],
      ['calls', false, 0, false],
    ])
    expect(meetTreeOf('all', true, false, false, true).map((i) => i.key)).toEqual(['all', 'chat', 'channels', 'calls'])
  })

  test('the address names a chat’s list only by a plain id', () => {
    expect(meetViewOf('?view=in:harbor-chat')).toBe('in:harbor-chat')
    expect(meetViewOf('?view=in:<script>')).toBe('all')
  })
})
