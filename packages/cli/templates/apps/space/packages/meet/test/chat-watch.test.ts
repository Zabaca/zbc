// What Claude's watch is told of Meet and the connected chats (the space's ADR 0027, decision 8): one item per change worth a session's attention, with ids and times and never a word of a message. Over the real core, the
// real chats core and one SQL, at Meet's face for Claude's door.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall, type MeetClaudeChanges, type SpaceReply } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { SEND_CHECK_AFTER_MS, SEND_UNTAKEN_MS } from '../src/chat-sends'
import { CHAT_SILENT_AFTER_MS } from '../src/chat-wire'
import { ChatsCore, chatsClient, invokeChats } from '../src/chats'
import { claudeMeet, type SpaceMeetDeps, spaceMeet } from '../src/space-meet'
import { ANA, BEN, OWNER, harness, signedAs } from './helpers'

const CHAT = 'harbor-chat'
const MIN = 60_000

const install = createInstall({
  ...declaration,
  people: [
    { address: OWNER, name: 'Tessa Field', role: 'owner' },
    { address: ANA, name: 'Ana', role: 'member' },
    { address: BEN, name: 'Ben', role: 'member' },
  ],
  phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
  connectedChats: [{ id: CHAT, name: 'Harbor Chat', person: OWNER, people: [ANA], path: '/agent/chat-harbor' }],
  switches: { ...declaration.switches, connectedChats: true },
})

async function setup() {
  const h = await harness({ devBypass: false, install })
  const chats = new ChatsCore(h.workspaceSql, () => install, h.workspaceCore.chatsDesk(() => {}))
  const deps: SpaceMeetDeps = {
    install,
    workspace: h.deps.workspace,
    room: h.deps.room,
    ledger: h.deps.ledger,
    appOrigin: h.deps.appOrigin,
    mailer: h.deps.mailer,
    now: () => h.clock.now,
    randomBytes: h.deps.randomBytes,
    chats: () => chatsClient((method, args) => invokeChats(chats, method, args)),
  }
  const meet = spaceMeet(deps)
  const claude = claudeMeet(deps)
  const as = async (email: string) => signedAs(install, email, Math.floor(h.clock.now / 1000) + 3600)
  const door = (call: string, body: unknown) => chats.door(CHAT, call, body, h.clock.now) as { status: number; body: any }
  const room = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'channel', name: 'general', link: `https://chat.example/${id}`, ...over })
  let n = 0
  const msg = (roomId: string, over: Record<string, unknown> = {}) => ({ roomId, id: `m${++n}`, at: new Date(h.clock.now - 1000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text: 'hello there', ...over })
  const push = (rooms: unknown[], messages: unknown[], history = false) => door('push', { account: { id: 'A1' }, history, rooms, messages })
  const work = (over: Record<string, unknown> = {}) => door('work', { account: { id: 'A1' }, sends: true, ...over })
  return { h, meet, claude, chats, as, door, room, msg, push, work }
}

const ok = <T>(r: SpaceReply<T> | { ok: boolean }): T => {
  expect(r).toMatchObject({ ok: true })
  return (r as { value: T }).value
}

let s: Awaited<ReturnType<typeof setup>>
let conv: number
const rows = <T = any>(q: string, ...p: unknown[]): T[] => s.h.workspaceSql.all<T>(q, ...p)
const changes = async (since: number | null) => ok(await s.claude.changes(since))
/** Where the feed stands now: what a first run is told, from which everything after is read. */
const head = async () => (await changes(null)).number

beforeEach(async () => {
  s = await setup()
  expect(s.push([s.room('C1')], [s.msg('C1', { id: 'root1', text: 'the first message' })]).status).toBe(200)
  expect(s.work().status).toBe(200)
  conv = rows<{ id: number }>(`SELECT id FROM conversations WHERE source = ?`, CHAT)[0]?.id as number
})

describe('a first run, and what a read is told', () => {
  test('a first run says where the store stands and lists nothing; nothing since is nothing', async () => {
    const first = await changes(null)
    expect(first).toMatchObject({ more: false, reset: false, items: [] })
    expect(first.number).toBeGreaterThan(0)
    expect(await changes(first.number)).toMatchObject({ number: first.number, items: [], more: false, reset: false })
  })

  test('a number beyond the store’s is a restore, told as a reset with where the store stands', async () => {
    const first = await changes(null)
    expect(await changes(first.number + 50)).toMatchObject({ reset: true, items: [], number: first.number })
  })
})

describe('a new message from someone else in a room the owner is in', () => {
  test('is one item with the room, the message, the time and no words; the number moves on', async () => {
    const since = await head()
    s.push([s.room('C1')], [s.msg('C1', { id: 'm-new', text: 'a secret sentence' })])
    const got = await changes(since)
    expect(got.items).toHaveLength(1)
    expect(got.items[0]).toMatchObject({ kind: 'message', conversationId: conv, mention: false, thread: null, source: CHAT, roomKind: 'channel' })
    expect(got.items[0]?.messageId).toBeGreaterThan(0)
    expect(got.items[0]?.at).toBeGreaterThan(0)
    expect(got.number).toBeGreaterThan(since)
    expect(JSON.stringify(got)).not.toContain('secret')
    expect((await changes(got.number)).items).toEqual([])
  })

  test('is not made for the owner’s own message, a history push, or a room the owner is not in', async () => {
    const since = await head()
    s.push([s.room('C1')], [s.msg('C1', { id: 'old1', text: 'older words' })], true)
    // The owner's own message at the service (the account is the listening person).
    s.push([s.room('C1')], [s.msg('C1', { id: 'mine1', author: { id: 'A1', name: 'Tessa Field', kind: 'person' } })])
    // A private room the owner is not in (a direct message between others in another chat) does not exist for them; a Meet channel they are not in is theirs not to see.
    const lone = ok(await s.meet.createChannel(await s.as(ANA), { key: 'compose-key-aaaaaaaa', name: 'ana-only', privacy: 'private' })) as { conversationId: number }
    ok(await s.meet.post(await s.as(ANA), { key: 'compose-key-bbbbbbbb', target: { conversationId: lone.conversationId }, text: 'not for the owner' }))
    expect((await changes(since)).items).toEqual([])
  })

  test('a message in Meet’s own channel or direct message the owner is in is one too, and the owner’s own is not', async () => {
    const since = await head()
    const ownerId = rows<{ id: string }>(`SELECT id FROM people WHERE email = ?`, OWNER)[0]?.id as string
    const dm = ok(await s.meet.post(await s.as(ANA), { key: 'compose-key-cccccccc', target: { personId: ownerId }, text: 'hi Tessa' })) as { conversationId: number }
    ok(await s.meet.post(await s.as(OWNER), { key: 'compose-key-dddddddd', target: { conversationId: dm.conversationId }, text: 'hi back' }))
    const got = await changes(since)
    expect(got.items.map((i) => [i.kind, i.conversationId])).toEqual([['message', dm.conversationId]])
    // Meet's own direct message: no connected chat, and a direct room.
    expect(got.items[0]).toMatchObject({ source: null, roomKind: 'direct' })
  })

  test('is not made for a call’s or the phone’s conversation', async () => {
    const since = await head()
    const phone = rows<{ id: number }>(`SELECT id FROM conversations WHERE kind = 'phone'`)[0]
    expect(phone).toBeDefined()
    if (phone) {
        s.h.workspaceSql.run(`INSERT INTO messages (conv_id, person_id, text, at) VALUES (?, ?, 'voicemail', ?)`, phone.id, 'phone', s.h.clock.now)
    }
    expect((await changes(since)).items).toEqual([])
  })
})

describe('a mention of the owner', () => {
  test('is flagged by the owner’s name or first name or the start of their address after an @, and the kind says so', async () => {
    const since = await head()
    for (const text of ['hey @Tessa Field can you look', 'ping @tessa please', 'cc @Tessa.', 'mail @' + OWNER.split('@')[0]]) s.push([s.room('C1')], [s.msg('C1', { text })])
    const got = await changes(since)
    expect(got.items.map((i) => [i.kind, i.mention])).toEqual([['mention', true], ['mention', true], ['mention', true], ['mention', true]])
  })

  test('is not made by the name without an @, nor by a longer name, nor by an email address that merely contains it', async () => {
    const since = await head()
    for (const text of ['Tessa is away', '@Tessara hello', 'write to ana@tessa.example', 'a@tessa mention']) s.push([s.room('C1')], [s.msg('C1', { text })])
    const got = await changes(since)
    expect(got.items.map((i) => [i.kind, i.mention])).toEqual([['message', false], ['message', false], ['message', false], ['message', false]])
  })
})

describe('a new reply in a thread the owner took part in', () => {
  test('is a reply, with the thread it belongs to; a reply in a thread the owner is not in is a plain message', async () => {
    // The owner answers the first message of C1 as a message of their own at the service.
    s.push([s.room('C1')], [s.msg('C1', { id: 'mine-reply', threadOf: 'root1', author: { id: 'A1', name: 'Tessa Field', kind: 'person' }, text: 'on it' })])
    s.push([s.room('C1')], [s.msg('C1', { id: 'other-root', text: 'another root' })])
    const since = await head()
    s.push([s.room('C1')], [s.msg('C1', { id: 'r1', threadOf: 'root1', text: 'someone answers' }), s.msg('C1', { id: 'r2', threadOf: 'other-root', text: 'someone answers elsewhere' })])
    const got = await changes(since)
    const root = rows<{ id: number }>(`SELECT id FROM messages WHERE ext_id = 'root1'`)[0]?.id as number
    const other = rows<{ id: number }>(`SELECT id FROM messages WHERE ext_id = 'other-root'`)[0]?.id as number
    // Each names the thread it belongs to; only the first is one the owner took part in.
    expect(got.items.map((i) => [i.kind, i.thread])).toEqual([['reply', root], ['message', other]])
  })

  test('is the owner’s own root: a reply to a message the owner wrote is a reply', async () => {
    s.push([s.room('C1')], [s.msg('C1', { id: 'mine-root', author: { id: 'A1', name: 'Tessa Field', kind: 'person' } })])
    const since = await head()
    s.push([s.room('C1')], [s.msg('C1', { id: 'ans', threadOf: 'mine-root', text: 'an answer' })])
    expect((await changes(since)).items.map((i) => i.kind)).toEqual(['reply'])
  })

  test('a mention in a reply is told as a mention, with the thread still named', async () => {
    s.push([s.room('C1')], [s.msg('C1', { id: 'mine-root', author: { id: 'A1', name: 'Tessa Field', kind: 'person' } })])
    const since = await head()
    s.push([s.room('C1')], [s.msg('C1', { id: 'ans', threadOf: 'mine-root', text: '@Tessa what do you think' })])
    const [item] = (await changes(since)).items
    expect(item).toMatchObject({ kind: 'mention', mention: true })
    expect(item?.thread).not.toBeNull()
  })
})

describe('a send of the owner’s that did not go or needs settling', () => {
  const press = async (text: string) => {
    const posted = ok(await s.meet.post(await s.as(OWNER), { key: `compose-key-${text.replace(/\W/g, '').padEnd(8, 'x').slice(0, 24)}`, target: { conversationId: conv }, text } as never)) as { message: { id: number } }
    return posted.message.id
  }

  test('a send that was never taken is "send-failed" once the sweep has moved it, with the message and no words', async () => {
    const id = await press('words that must not show')
    const since = await head()
    s.h.clock.now += SEND_UNTAKEN_MS + MIN
    s.h.workspaceCore.sweepAllSends(s.h.clock.now)
    const got = await changes(since)
    expect(got.items).toEqual([expect.objectContaining({ kind: 'send-failed', conversationId: conv, messageId: id, mention: false, thread: null })])
    expect(JSON.stringify(got)).not.toContain('must not show')
  })

  test('a send offered and not answered is "send-check"', async () => {
    const id = await press('check me')
    expect(s.work().body.owed).toHaveLength(1)
    const since = await head()
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    s.h.workspaceCore.sweepAllSends(s.h.clock.now)
    expect((await changes(since)).items).toEqual([expect.objectContaining({ kind: 'send-check', conversationId: conv, messageId: id })])
  })

  test('a send that is waiting, and one that went, are not told', async () => {
    await press('waiting')
    const owed = s.work().body.owed[0]
    const since = await head()
    s.door('outcomes', { account: { id: 'A1' }, outcomes: [{ kind: 'send', id: owed.id, key: owed.key, ok: true, messageId: 'svc-ok', at: new Date(s.h.clock.now).toISOString() }] })
    expect((await changes(since)).items).toEqual([])
  })

  test('a send the owner themselves said did not go is not told as one that did not go, and settling a "check" before it was read leaves nothing to tell', async () => {
    const second = await press('second words')
    s.work()
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    s.h.workspaceCore.sweepAllSends(s.h.clock.now)
    const before = await head()
    ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: second, went: false }))
    expect((await changes(before)).items).toEqual([])
  })
})

describe('paging', () => {
  test('a long run is cut at a page and read on from the number it ends at, losing nothing', async () => {
    const since = await head()
    for (let i = 0; i < 130; i++) s.push([s.room('C1')], [s.msg('C1', { id: `bulk${i}` })])
    const seen: number[] = []
    let from = since
    for (let i = 0; i < 10; i++) {
      const page = await changes(from)
      seen.push(...page.items.map((x) => x.messageId))
      from = page.number
      if (!page.more) break
    }
    expect(seen).toHaveLength(130)
    expect(new Set(seen).size).toBe(130)
  })
})

describe('the chats the owner listens as', () => {
  test('are told with their state, so a pause or a silence can be told when it begins', async () => {
    expect((await changes(null)).chats).toEqual([expect.objectContaining({ chat: CHAT, state: 'live' })])
    s.chats.pauseBy(OWNER, CHAT, true, s.h.clock.now)
    expect((await changes(null)).chats[0]).toMatchObject({ chat: CHAT, state: 'paused' })
    s.chats.pauseBy(OWNER, CHAT, false, s.h.clock.now)
    s.h.clock.now += CHAT_SILENT_AFTER_MS + MIN
    expect((await changes(null)).chats[0]).toMatchObject({ chat: CHAT, state: 'silent' })
  })
})

describe('the per-minute read of the chats’ states', () => {
  test('leaves out what a card counts: the watch reads the state and when it began, and does not count every message of a chat', async () => {
    const full = s.chats.cardsFor(OWNER, s.h.clock.now)[0]
    const lean = s.chats.cardsFor(OWNER, s.h.clock.now, false)[0]
    expect(full?.messages).toBeGreaterThan(0)
    expect([lean?.rooms, lean?.messages]).toEqual([0, 0])
    expect([lean?.state, lean?.since]).toEqual([full?.state, full?.since])
  })
})

describe('who may ask', () => {
  test('the core refuses anyone but the owner', async () => {
    const ws = s.h.deps.workspace()
    await expect(Promise.resolve().then(() => ws.spaceClaudeChanges({ via: 'access', email: ANA }, null, s.h.clock.now))).rejects.toMatchObject({ status: 403 })
    await expect(Promise.resolve().then(() => ws.spaceClaudeChanges({ via: 'access', email: BEN }, null, s.h.clock.now))).rejects.toMatchObject({ status: 403 })
  })

  test('a number that is not one is a bad request', async () => {
    expect(await s.claude.changes(-1 as never)).toMatchObject({ ok: false, reason: 'bad-request' })
    expect(await s.claude.changes('x' as never)).toMatchObject({ ok: false, reason: 'bad-request' })
  })
})

export type { MeetClaudeChanges }
