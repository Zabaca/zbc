// The rooms of an outside chat in the space, through the real router with a stand-in meet behind the binding (meet's own rules for them, who sees which and who may switch one, are proved over the real core in
// packages/meet/test/connected-in-meet.test.ts). What is asserted here is what a person sees or what is refused: that the new read is behind the sign-in, that a room is a row of Meet's list that opens at the key any
// conversation does, read only (a post to it is meet's refusal in meet's words), that its details say where it lives and who may switch it, and that the one switch goes through the same guarded write as a channel's.
import { describe, expect, test } from 'bun:test'
import type { MeetChanged, MeetConnectedDetail } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import type { ConversationAnswer } from '../src/conversation'
import type { ConversationsAnswer } from '../src/conversations'
import type { ViewAnswer } from '../src/views'
import { standInInbox, standInMeet } from '../src/stand-ins'
import { NORTHFIELD_TEAM, ago, contact, world } from './world'

const ORIGIN = 'https://space.northfield.example'
const harbor = { id: 'harbor-chat', name: 'Harbor Chat' }
const room = (conversationId: number, roomKind: 'channel' | 'direct' | 'group', name: string, over: Record<string, unknown> = {}) => ({
  conversationId,
  chat: harbor,
  roomKind,
  name,
  privacy: 'private' as const,
  memberCount: 2,
  createdAt: ago(600),
  link: `https://chat.example/${conversationId}`,
  left: false,
  newest: { messageId: conversationId * 10, at: ago(9), text: `Latest in ${name}`, authorId: 'chat:harbor-chat', authorName: 'Rosa', mine: false },
  unread: 2,
  ...over,
})
const said = (id: number, text: string, over: Record<string, unknown> = {}) => ({ id, at: ago(20 - id), authorId: 'chat:harbor-chat', authorName: 'Rosa', text, mine: false, from: { kind: 'person' as const, external: true }, readOnly: true as const, ...over })

async function asOwner(o: { owner?: boolean } = {}) {
  const inbox = standInInbox([contact('c-dana', 'Dana Reyes', 'dana@harbor.example')], [])
  const meet = standInMeet(
    { direct: [], channels: [], connected: [room(41, 'channel', 'dock'), room(42, 'direct', 'Rosa Alvarez')] },
    { history: { 41: [said(1, 'Berth 4 is free.'), said(2, 'Marta’s note', { authorName: 'Harbor Bot', from: { kind: 'bot' as const, external: true } }), { ...said(3, ''), deleted: true as const }] }, channels: { owner: o.owner ?? true, people: [], rooms: {}, open: [] } },
  )
  const w = await world(northfield(), NORTHFIELD_TEAM, { inbox: inbox, meet: meet }, undefined, { answerWithinMs: 60, writeWithinMs: 200 })
  const jwt = await w.signIn('tessa@northfield.example')
  const get = async <T>(path: string): Promise<{ status: number; body: T }> => {
    const res = await w.call(path, { jwt })
    return { status: res.status, body: (await res.json().catch(() => null)) as T }
  }
  const post = (path: string, body: unknown) => w.call(path, { method: 'POST', jwt, headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { w, meet, get, post }
}

describe('the details of a room of an outside chat', () => {
  test('are behind the sign-in, and a bad or unknown conversation is refused in words', async () => {
    const s = await asOwner()
    expect((await s.w.call('/api/meet/connected?conversation=41')).status).toBe(401)
    expect((await s.get('/api/meet/connected')).status).toBe(400)
    expect((await s.get('/api/meet/connected?conversation=abc')).status).toBe(400)
    const unknown = await s.get<ViewAnswer<MeetConnectedDetail>>('/api/meet/connected?conversation=999')
    expect(unknown.body).toMatchObject({ result: 'refused', reason: 'not-found' })
  })

  test('say where it lives, how to open it there and who may switch it', async () => {
    const s = await asOwner()
    const channel = await s.get<ViewAnswer<MeetConnectedDetail>>('/api/meet/connected?conversation=41')
    expect(channel.body).toMatchObject({ result: 'ok', value: { chat: harbor, roomKind: 'channel', privacy: 'private', link: 'https://chat.example/41', mayChangePrivacy: true } })
    const direct = await s.get<ViewAnswer<MeetConnectedDetail>>('/api/meet/connected?conversation=42')
    expect(direct.body).toMatchObject({ result: 'ok', value: { roomKind: 'direct', mayChangePrivacy: false } })
    const other = await asOwner({ owner: false })
    expect((await other.get<ViewAnswer<MeetConnectedDetail>>('/api/meet/connected?conversation=41')).body).toMatchObject({ result: 'ok', value: { mayChangePrivacy: false } })
  })
})

describe('the list and the conversation', () => {
  test('a room is a row with where it comes from, opens at the key any conversation of meet’s does, and its messages are read only', async () => {
    const s = await asOwner()
    const list = await s.get<ConversationsAnswer>('/api/conversations?scope=chat')
    const rows = list.body.rows.filter((r) => r.type === 'channel')
    expect(rows.map((r) => r.type === 'channel' && [r.key, r.connected?.roomKind, r.connected?.chat.name, r.unread])).toEqual([
      ['chat:channel:41', 'channel', 'Harbor Chat', 2],
      ['chat:channel:42', 'direct', 'Harbor Chat', 2],
    ])
    const opened = await s.get<ConversationAnswer>('/api/conversation?key=chat%3Achannel%3A41&scope=chat')
    expect(opened.status).toBe(200)
    expect(opened.body.profile).toMatchObject({ kind: 'channel', name: 'dock', connected: { chat: harbor, roomKind: 'channel' } })
    const sources = opened.body.sources.flatMap((x) => (x.kind === 'chat' ? (x as unknown as { messages: { text: string; readOnly?: true; may: { edit: boolean; delete: boolean }; from?: { kind: string } }[] }).messages : []))
    expect(sources.map((m) => [m.text, m.readOnly === true, m.may.edit || m.may.delete, m.from?.kind])).toEqual([
      ['Berth 4 is free.', true, false, 'person'],
      ['Marta’s note', true, false, 'bot'],
      ['', true, false, 'person'],
    ])
  })

  test('a post to one where sending is not switched on is meet’s refusal in its words, and nothing is stored', async () => {
    const s = await asOwner()
    const res = await s.post('/api/chat', { key: 'compose-key-00000001', conversationId: 41, text: 'hello' })
    expect(await res.json()).toMatchObject({ result: 'refused', reason: 'not-admitted' })
    expect(s.meet.posted).toHaveLength(0)
  })
})

describe('the switch between Private and Open', () => {
  test('goes through the channel change and answers the room as it stands now', async () => {
    const s = await asOwner()
    const res = await s.post('/api/meet/channel-change', { do: 'privacy', conversationId: 41, privacy: 'open' })
    const answer = (await res.json()) as ViewAnswer<MeetChanged>
    expect(answer).toMatchObject({ result: 'ok', value: { conversationId: 41, connected: { privacy: 'open' } } })
    const again = await s.get<ViewAnswer<MeetConnectedDetail>>('/api/meet/connected?conversation=41')
    expect(again.body).toMatchObject({ result: 'ok', value: { privacy: 'open' } })
  })

  test('is refused for a direct message in meet’s words, and for a person who may not', async () => {
    const s = await asOwner()
    const dm = (await (await s.post('/api/meet/channel-change', { do: 'privacy', conversationId: 42, privacy: 'open' })).json()) as ViewAnswer<MeetChanged>
    expect(dm).toMatchObject({ result: 'refused', reason: 'not-admitted', message: 'A direct message or a group chat is never open to everyone.' })
    const other = await asOwner({ owner: false })
    const no = (await (await other.post('/api/meet/channel-change', { do: 'privacy', conversationId: 41, privacy: 'open' })).json()) as ViewAnswer<MeetChanged>
    expect(no).toMatchObject({ result: 'refused', reason: 'not-admitted' })
  })
})

describe('the chat’s own list searches that chat', () => {
  test('the search names the chat, and a name that is not an id is refused', async () => {
    const s = await asOwner()
    const hits = async (q: string) => (await s.get<{ result: string; value: { hits: { id: number }[] } }>(`/api/meet/search?q=${q}`)).body.value.hits.length
    expect(await hits('berth&chat=harbor-chat')).toBe(1)
    expect(await hits('berth&chat=other-chat')).toBe(0)
    expect((await s.get('/api/meet/search?q=berth&chat=a%20b%2F')).status).toBe(400)
    expect(s.meet.searched.at(-1)).toMatchObject({ words: 'berth', chatId: 'other-chat' })
  })
})

describe('sending into one', () => {
  async function sender() {
    const inbox = standInInbox([contact('c-dana', 'Dana Reyes', 'dana@harbor.example')], [])
    const meet = standInMeet(
      {
        direct: [],
        channels: [],
        connected: [
          room(41, 'channel', 'dock', { send: { you: true, on: true, who: 'Tessa' } }),
          room(42, 'direct', 'Rosa Alvarez', { send: { you: false, on: true, who: 'Tessa' } }),
          room(43, 'group', 'Gate crew', { send: { you: true, on: false, who: 'Tessa' } }),
        ],
      },
      { history: { 41: [said(1, 'Berth 4 is free.')], 42: [said(2, 'Hi')], 43: [said(3, 'Gate')] }, channels: { owner: true, people: [], rooms: {}, open: [] } },
    )
    const w = await world(northfield(), NORTHFIELD_TEAM, { inbox, meet }, undefined, { answerWithinMs: 60, writeWithinMs: 200 })
    const jwt = await w.signIn('tessa@northfield.example')
    const post = (path: string, body: unknown, origin: string | null = ORIGIN) => w.call(path, { method: 'POST', jwt, headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const get = async <T>(path: string) => ((await w.call(path, { jwt })).json() as Promise<T>)
    return { w, meet, post, get }
  }

  test('where the person may, the post is stored as a line still sending, once per key, and the conversation says so', async () => {
    const s = await sender()
    const first = await s.post('/api/chat', { key: 'compose-key-00000001', conversationId: 41, text: 'Berth 3 is mine' })
    expect(await first.json()).toMatchObject({ result: 'done' })
    expect(s.meet.posted).toHaveLength(1)
    const again = await s.post('/api/chat', { key: 'compose-key-00000001', conversationId: 41, text: 'Berth 3 is mine' })
    expect((await again.json()) as { result: string }).toMatchObject({ result: 'repeated' })
    expect(s.meet.posted).toHaveLength(1)
    const opened = await s.get<ConversationAnswer>('/api/conversation?key=chat%3Achannel%3A41&scope=chat')
    const lines = opened.sources.flatMap((x) => (x.kind === 'chat' ? x.messages : []))
    expect(lines.filter((m) => m.text === 'Berth 3 is mine').map((m) => [m.send, m.may?.edit, m.may?.delete])).toEqual([['sending', false, false]])
    const list = await s.get<ConversationsAnswer>('/api/conversations?scope=chat')
    const facts = Object.fromEntries(list.rows.flatMap((r) => (r.type === 'channel' ? [[r.key, r.connected?.send]] : [])))
    expect(facts).toEqual({
      'chat:channel:41': { you: true, on: true, who: 'Tessa' },
      'chat:channel:42': { you: false, on: true, who: 'Tessa' },
      'chat:channel:43': { you: true, on: false, who: 'Tessa' },
    })
  })

  test('a person who is not the one the chat listens as, and a chat that makes no sends, are refused in words and nothing is stored', async () => {
    const s = await sender()
    const other = (await (await s.post('/api/chat', { key: 'compose-key-00000002', conversationId: 42, text: 'hello' })).json()) as { result: string; message: string }
    expect(other).toMatchObject({ result: 'refused', reason: 'not-admitted' })
    expect(other.message).toContain('Only Tessa can send here')
    const off = await s.post('/api/chat', { key: 'compose-key-00000003', conversationId: 43, text: 'hello' })
    expect(await off.json()).toMatchObject({ result: 'refused', reason: 'not-admitted' })
    expect(s.meet.posted).toHaveLength(0)
  })

  test('the new writes and the drafts read are behind the sign-in and the origin check, and a malformed body is refused before meet is asked', async () => {
    const s = await sender()
    for (const path of ['send-settle', 'draft-change', 'draft-discard', 'draft-send']) {
      expect((await s.w.call(`/api/meet/${path}`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)
      expect((await s.post(`/api/meet/${path}`, {}, null)).status).toBe(403)
      expect((await s.post(`/api/meet/${path}`, {})).status).toBe(400)
    }
    expect((await s.w.call('/api/meet/chat-drafts?conversation=41')).status).toBe(401)
    expect((await s.w.call('/api/meet/chat-drafts', {})).status).toBe(401)
    expect(s.meet.sendAsked).toEqual({ settles: [], draftChanges: [], draftDiscards: [], draftSends: [] })
  })

  test('a draft is sent only by the person’s press with a key, once, and the send is the post of its words', async () => {
    const s = await sender()
    s.meet.drafts.push({ id: 7, conversationId: 41, threadId: null, text: 'Berth 3 is free after noon.', revision: 1, madeBy: 'claude', changedBy: 'claude', at: ago(3), changedAt: ago(3) })
    const read = await s.get<ViewAnswer<{ id: number }[]>>('/api/meet/chat-drafts?conversation=41')
    expect(read).toMatchObject({ result: 'ok', value: [{ id: 7 }] })
    expect((await s.post('/api/meet/draft-send', { draftId: 7, revision: 1 })).status).toBe(400)
    expect(s.meet.posted).toHaveLength(0)
    const sent = await s.post('/api/meet/draft-send', { key: 'compose-key-00000004', draftId: 7, revision: 1 })
    expect(await sent.json()).toMatchObject({ result: 'ok' })
    const twice = await s.post('/api/meet/draft-send', { key: 'compose-key-00000004', draftId: 7, revision: 1 })
    expect(s.meet.posted).toHaveLength(1)
    expect(s.meet.posted[0]).toMatchObject({ text: 'Berth 3 is free after noon.', target: { conversationId: 41 } })
    expect(twice.status).toBe(200)
  })

  test('settling a send that is not waiting for the person, and a draft that is gone, are refused in words', async () => {
    const s = await sender()
    expect(await (await s.post('/api/meet/send-settle', { messageId: 1, went: true })).json()).toMatchObject({ result: 'refused' })
    expect(await (await s.post('/api/meet/draft-discard', { draftId: 99 })).json()).toMatchObject({ result: 'refused', reason: 'not-found' })
  })
})
