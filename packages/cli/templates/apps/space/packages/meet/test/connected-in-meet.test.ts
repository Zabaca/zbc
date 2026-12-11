// Connected chats shown in Meet, read only (docs/adr/0010): at Meet's space face (`spaceMeet`) over the real core, the real chats core and one SQL. What the person the chat listens as and the people it names see in their
// overview, in Browse and in a conversation's details; who may switch a channel between Private and Open; that nothing can be written, edited or deleted from the space; what a search finds; and that a page of a
// person who cannot see a chat is not asked to reload for what happens in it.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall, type MeetChannelDetail, type SpaceReply } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { ChatsCore } from '../src/chats'
import { type SpaceMeetDeps, spaceMeet } from '../src/space-meet'
import { ANA, BEN, OWNER, harness, signedAs } from './helpers'
import { actors } from './workspace.helpers'

const CHAT = 'harbor-chat'

const install = createInstall({
  ...declaration,
  people: [
    { address: OWNER, name: 'Tessa', role: 'owner' },
    { address: ANA, name: 'Ana', role: 'member' },
    { address: BEN, name: 'Ben', role: 'member' },
  ],
  phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
  connectedChats: [{ id: CHAT, name: 'Harbor Chat', person: OWNER, people: [ANA], path: '/agent/chat-harbor' }],
  switches: { ...declaration.switches, connectedChats: true },
})

async function setup() {
  const h = await harness({ devBypass: false, install })
  const a = actors(h)
  const deps: SpaceMeetDeps = {
    install,
    workspace: h.deps.workspace,
    room: h.deps.room,
    ledger: h.deps.ledger,
    appOrigin: h.deps.appOrigin,
    mailer: h.deps.mailer,
    now: () => h.clock.now,
    randomBytes: h.deps.randomBytes,
  }
  const meet = spaceMeet(deps)
  const chats = new ChatsCore(h.workspaceSql, () => install, h.workspaceCore.chatsDesk(() => undefined))
  const as = async (email: string) => signedAs(install, email, Math.floor(h.clock.now / 1000) + 3600)
  const door = (call: string, body: unknown) => chats.door(CHAT, call, body, h.clock.now) as { status: number; body: any }
  const room = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'channel', name: 'general', link: `https://chat.example/${id}`, ...over })
  let n = 0
  const msg = (roomId: string, over: Record<string, unknown> = {}) => ({ roomId, id: `m${++n}`, at: new Date(h.clock.now - 1000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person', external: true }, text: 'hello there', ...over })
  const push = (rooms: unknown[], messages: unknown[]) => expect(door('push', { account: { id: 'A1' }, history: false, rooms, messages }).status).toBe(200)
  return { h, a, meet, chats, as, door, room, msg, push }
}

const ok = <T>(r: SpaceReply<T> | { ok: boolean }): T => {
  expect(r).toMatchObject({ ok: true })
  return (r as { value: T }).value
}
const refusal = (r: unknown) => r as { ok: false; kind: string; reason: string; message: string }

let s: Awaited<ReturnType<typeof setup>>
beforeEach(async () => {
  s = await setup()
})

describe('what the overview lists', () => {
  test('a room of a connected chat is in the overview of the people on it, in its own list with its chat, and in nobody else’s; never among direct messages or channels', async () => {
    s.push([s.room('C1'), s.room('D1', { kind: 'direct', name: 'Rosa' }), s.room('G1', { kind: 'group', name: 'Rosa, Pat' })], [s.msg('C1'), s.msg('D1', { text: 'a private word' })])
    const tessa = ok(await s.meet.conversations(await s.as(OWNER)))
    expect(tessa.connected?.map((c) => [c.name, c.roomKind, c.chat, c.privacy, c.unread])).toEqual([
      ['general', 'channel', { id: CHAT, name: 'Harbor Chat' }, 'private', 1],
      ['Rosa', 'direct', { id: CHAT, name: 'Harbor Chat' }, 'private', 1],
      ['Rosa, Pat', 'group', { id: CHAT, name: 'Harbor Chat' }, 'private', 0],
    ].map((r) => r) as never)
    expect(tessa.channels).toEqual([])
    expect(tessa.direct).toEqual([])
    // Ana is named by the declaration: the channel only. Ben is on none.
    expect(ok(await s.meet.conversations(await s.as(ANA))).connected?.map((c) => c.name)).toEqual(['general'])
    expect(ok(await s.meet.conversations(await s.as(BEN))).connected).toEqual([])
  })

  test('the newest line is the message’s words, a deleted one says so, and a file is its name', async () => {
    s.push([s.room('C1')], [s.msg('C1', { id: 'a', text: '', file: { kind: 'photo', name: 'lighthouse.png' } })])
    const newest = async () => ok(await s.meet.conversations(await s.as(OWNER))).connected?.[0]?.newest?.text
    expect(await newest()).toBe('[photo: lighthouse.png]')
    expect(s.door('events', { account: { id: 'A1' }, edits: [], deletions: [{ roomId: 'C1', ids: ['a'], at: new Date(s.h.clock.now).toISOString() }] }).status).toBe(200)
    expect(await newest()).toBe('Message deleted')
  })

  test('reading a connected conversation moves the person’s mark and its unread count', async () => {
    s.push([s.room('C1')], [s.msg('C1'), s.msg('C1')])
    const tessa = await s.as(OWNER)
    const conv = ok(await s.meet.conversations(tessa)).connected?.[0]
    expect(conv?.unread).toBe(2)
    const history = ok(await s.meet.history(tessa, conv?.conversationId as number))
    expect(history.messages.map((m) => [m.text, m.mine, m.may, m.readOnly, m.from])).toEqual([
      ['hello there', false, { edit: false, delete: false }, true, { kind: 'person', external: true }],
      ['hello there', false, { edit: false, delete: false }, true, { kind: 'person', external: true }],
    ])
    ok(await s.meet.markRead(tessa, conv?.conversationId as number, history.messages[1]?.id as number))
    expect(ok(await s.meet.conversations(tessa)).connected?.[0]?.unread).toBe(0)
  })
})

describe('what is not written from the space', () => {
  test('a post while the chat’s bridge does not make sends, and an edit, a delete, a rename and an archive of the service’s own messages, are refused in words and change nothing (sending is chat-sends.test.ts)', async () => {
    s.push([s.room('C1')], [s.msg('C1')])
    const tessa = await s.as(OWNER)
    const conv = ok(await s.meet.conversations(tessa)).connected?.[0]?.conversationId as number
    const message = ok(await s.meet.history(tessa, conv)).messages[0]?.id as number
    const key = (w: string) => `${w}-key`.padEnd(24, 'x')
    expect(refusal(await s.meet.post(tessa, { key: key('post'), target: { conversationId: conv }, text: 'hi' })).reason).toBe('conflict')
    expect(refusal(await s.meet.editMessage(tessa, { messageId: message, text: 'x' })).reason).toBe('not-admitted')
    expect(refusal(await s.meet.deleteMessage(tessa, message)).reason).toBe('not-admitted')
    for (const c of [{ do: 'archive' }, { do: 'rename', name: 'x' }, { do: 'leave' }] as const) expect([c.do, refusal(await s.meet.changeChannel(tessa, { ...c, conversationId: conv } as never)).ok]).toEqual([c.do, false])
    expect(s.h.workspaceSql.all('SELECT 1 FROM messages WHERE text = ?', 'hi')).toHaveLength(0)
  })
})

describe('who can see it, and who may open it', () => {
  test('a connected channel is Private; only the person the chat listens as may open it, and then every teammate finds it in Browse and may join it', async () => {
    s.push([s.room('C1', { name: 'ops' })], [s.msg('C1')])
    const tessa = await s.as(OWNER)
    const conv = ok(await s.meet.conversations(tessa)).connected?.[0]?.conversationId as number
    const detail = ok(await s.meet.connectedConversation(tessa, conv))
    expect(detail).toMatchObject({ roomKind: 'channel', privacy: 'private', mayChangePrivacy: true, link: 'https://chat.example/C1', chat: { id: CHAT, name: 'Harbor Chat' } })
    expect(detail.members.map((m) => m.name)).toEqual(['Tessa', 'Ana'])
    // Ana is in it and may not switch it; Ben cannot see it at all.
    const ana = await s.as(ANA)
    expect(ok(await s.meet.connectedConversation(ana, conv)).mayChangePrivacy).toBe(false)
    expect(refusal(await s.meet.changeChannel(ana, { do: 'privacy', conversationId: conv, privacy: 'open' }))).toMatchObject({ reason: 'not-admitted' })
    const ben = await s.as(BEN)
    expect(refusal(await s.meet.connectedConversation(ben, conv)).reason).toBe('not-found')
    expect(ok(await s.meet.browseChannels(ben))).toEqual([])
    // Opened by the listening person, with the change told to every teammate.
    const opened = ok(await s.meet.changeChannel(tessa, { do: 'privacy', conversationId: conv, privacy: 'open' }))
    expect(opened.connected).toMatchObject({ privacy: 'open' })
    expect(ok(await s.meet.browseChannels(ben))).toEqual([{ conversationId: conv, name: 'ops', memberCount: 2, chat: { id: CHAT, name: 'Harbor Chat' } }])
    // Joining it is reading it, from there on; its history before is not unread.
    ok(await s.meet.changeChannel(ben, { do: 'join', conversationId: conv }))
    const joined = ok(await s.meet.conversations(ben)).connected?.[0]
    expect(joined).toMatchObject({ name: 'ops', unread: 0, privacy: 'open' })
    expect(ok(await s.meet.browseChannels(ben))).toEqual([])
    // Made Private again it leaves Browse for the others and Ben, who joined, stays in it.
    ok(await s.meet.changeChannel(tessa, { do: 'privacy', conversationId: conv, privacy: 'private' }))
    expect(ok(await s.meet.conversations(ben)).connected).toHaveLength(1)
    // The switch is recorded with who and when, never a word.
    expect(s.h.workspaceSql.all<{ chat_id: string; action: string }>('SELECT chat_id, action FROM chat_audit ORDER BY id').map((r) => [r.chat_id, r.action])).toEqual([[CHAT, 'open'], [CHAT, 'private']])
  })

  test('a direct message and a group chat are never open, whoever asks', async () => {
    s.push([s.room('D1', { kind: 'direct', name: 'Rosa' }), s.room('G1', { kind: 'group', name: 'Rosa, Pat' })], [])
    const tessa = await s.as(OWNER)
    for (const c of ok(await s.meet.conversations(tessa)).connected ?? []) {
      expect(ok(await s.meet.connectedConversation(tessa, c.conversationId)).mayChangePrivacy).toBe(false)
      const r = refusal(await s.meet.changeChannel(tessa, { do: 'privacy', conversationId: c.conversationId, privacy: 'open' }))
      expect([c.roomKind, r.reason, r.message]).toEqual([c.roomKind, 'not-admitted', 'A direct message or a group chat is never open to everyone.'])
    }
  })

  test('a team channel’s details and a connected conversation’s are not each other’s: asking one for the other is not-found', async () => {
    s.push([s.room('C1')], [])
    const tessa = await s.as(OWNER)
    const conv = ok(await s.meet.conversations(tessa)).connected?.[0]?.conversationId as number
    expect(refusal(await s.meet.channel(tessa, conv)).reason).toBe('not-found')
    const team = ok(await s.meet.createChannel(tessa, { key: 'team-channel-key-123456', name: 'ops', privacy: 'private' })) as MeetChannelDetail
    expect(refusal(await s.meet.connectedConversation(tessa, team.conversationId)).reason).toBe('not-found')
  })
})

describe('search and threads over a connected chat', () => {
  test('a person finds what was said in the conversations they are in, and only those', async () => {
    s.push([s.room('C1'), s.room('D1', { kind: 'direct', name: 'Rosa' })], [s.msg('C1', { text: 'the harbour lights are green' }), s.msg('D1', { text: 'harbour private word' })])
    expect(ok(await s.meet.search(await s.as(OWNER), { words: 'harbour' })).hits).toHaveLength(2)
    // Ana is on the channel only.
    expect(ok(await s.meet.search(await s.as(ANA), { words: 'harbour' })).hits.map((h) => h.text)).toEqual(['the harbour lights are green'])
    expect(ok(await s.meet.search(await s.as(BEN), { words: 'harbour' })).hits).toEqual([])
  })

  test('the chat’s own list searches that chat alone: the team’s channels are not in it', async () => {
    s.push([s.room('C1')], [s.msg('C1', { text: 'the harbour lights are green' })])
    const tessa = await s.as(OWNER)
    const team = ok(await s.meet.createChannel(tessa, { key: 'team-channel-key-123456', name: 'ops', privacy: 'private' })) as MeetChannelDetail
    ok(await s.meet.post(tessa, { key: 'post-key-1234567890abcd', target: { conversationId: team.conversationId }, text: 'harbour work today' }))
    expect(ok(await s.meet.search(tessa, { words: 'harbour' })).hits).toHaveLength(2)
    expect(ok(await s.meet.search(tessa, { words: 'harbour', chatId: CHAT })).hits.map((h) => h.text)).toEqual(['the harbour lights are green'])
    expect(ok(await s.meet.search(tessa, { words: 'harbour', chatId: 'no-such-chat' })).hits).toEqual([])
  })

  test('a thread of the service is read whole, replies under their first message', async () => {
    s.push([s.room('C1')], [s.msg('C1', { id: 'a', text: 'first' }), s.msg('C1', { id: 'b', text: 'reply', threadOf: 'a' })])
    const tessa = await s.as(OWNER)
    const conv = ok(await s.meet.conversations(tessa)).connected?.[0]?.conversationId as number
    const page = ok(await s.meet.history(tessa, conv)).messages
    expect(page.map((m) => [m.text, m.replyTo === undefined ? null : 'reply', m.replyCount ?? null])).toEqual([['first', null, 1], ['reply', 'reply', null]])
    expect(ok(await s.meet.thread(tessa, conv, page[1]?.id as number)).messages.map((m) => m.text)).toEqual(['first', 'reply'])
    // Nothing can be answered from the space.
    expect(refusal(await s.meet.post(tessa, { key: 'reply-key-1234567890abc', target: { conversationId: conv }, text: 'x', replyTo: page[0]?.id })).ok).toBe(false)
  })
})

describe('a page that cannot see a chat is not asked to reload for it', () => {
  test('a busy chat fills the change window and a teammate who is in none of its rooms still catches up without a reload', async () => {
    s.push([s.room('C1')], [])
    const ben = await s.as(BEN)
    const person = ok(await s.meet.me(ben)).person.id
    const head = s.h.workspaceSql.all<{ m: number }>('SELECT MAX(seq) AS m FROM changes')[0]?.m as number
    for (let i = 0; i < 40; i += 1) s.push([s.room('C1')], [s.msg('C1')])
    // Ben's page last heard at `head`; the window is tiny here by shrinking what counts as too many.
    const caught = s.h.workspaceCore.catchUp({ via: 'socket', person }, head, s.h.clock.now, 10)
    expect(caught).toMatchObject({ reload: false, changes: [] })
    // Tessa, who is in the room, would be told to reload by the same window.
    const tessaId = ok(await s.meet.me(await s.as(OWNER))).person.id
    expect(s.h.workspaceCore.catchUp({ via: 'socket', person: tessaId }, head, s.h.clock.now, 10)).toMatchObject({ reload: true })
  })
})
