// Sending into a connected chat (docs/adr/0012), at Meet's space face over the real core, the real chats core and one SQL: a press of Send, the one offer to the bridge, what the bridge answers, the copy that comes
// back, the settling of a send that may have gone, a retry, and drafts. Every test here is a rule that keeps a message from going out as a person without their press, or going out twice.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall, type MeetMessage, type MeetPosted, type SpaceReply, type WriteReply } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { SEND_CHECK_AFTER_MS, SEND_UNTAKEN_MS, SENDS_FRESH_MS } from '../src/chat-sends'
import { ChatsCore } from '../src/chats'
import { type SpaceMeetDeps, spaceMeet } from '../src/space-meet'
import { ANA, BEN, OWNER, harness, signedAs } from './helpers'

const CHAT = 'harbor-chat'
const OTHER = 'second-chat'
const MIN = 60_000

const install = createInstall({
  ...declaration,
  people: [
    { address: OWNER, name: 'Tessa', role: 'owner' },
    { address: ANA, name: 'Ana', role: 'member' },
    { address: BEN, name: 'Ben', role: 'member' },
  ],
  phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
  connectedChats: [
    { id: CHAT, name: 'Harbor Chat', person: OWNER, people: [ANA], path: '/agent/chat-harbor' },
    { id: OTHER, name: 'Second Chat', person: OWNER, path: '/agent/chat-second' },
  ],
  switches: { ...declaration.switches, connectedChats: true },
})

async function setup() {
  const h = await harness({ devBypass: false, install })
  const deps: SpaceMeetDeps = { install, workspace: h.deps.workspace, room: h.deps.room, ledger: h.deps.ledger, appOrigin: h.deps.appOrigin, mailer: h.deps.mailer, now: () => h.clock.now, randomBytes: h.deps.randomBytes }
  const meet = spaceMeet(deps)
  const nudges: string[] = []
  const chats = new ChatsCore(h.workspaceSql, () => install, h.workspaceCore.chatsDesk((c) => nudges.push(c)))
  const as = async (email: string) => signedAs(install, email, Math.floor(h.clock.now / 1000) + 3600)
  const door = (call: string, body: unknown, chat = CHAT) => chats.door(chat, call, body, h.clock.now) as { status: number; body: any }
  const room = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'channel', name: 'general', link: `https://chat.example/${id}`, ...over })
  let n = 0
  const msg = (roomId: string, over: Record<string, unknown> = {}) => ({ roomId, id: `m${++n}`, at: new Date(h.clock.now - 1000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text: 'hello there', ...over })
  const push = (rooms: unknown[], messages: unknown[], chat = CHAT, account = 'A1') => door('push', { account: { id: account }, history: false, rooms, messages }, chat)
  const work = (over: Record<string, unknown> = {}, chat = CHAT, account = 'A1') => door('work', { account: { id: account }, sends: true, ...over }, chat)
  const outcome = (o: Record<string, unknown>, chat = CHAT, account = 'A1') => door('outcomes', { account: { id: account }, outcomes: [{ kind: 'send', ...o }] }, chat)
  let k = 0
  const key = () => `compose-key-${String(++k).padStart(8, '0')}`
  return { h, meet, chats, nudges, as, door, room, msg, push, work, outcome, key }
}

const ok = <T>(r: SpaceReply<T> | WriteReply<T> | { ok: boolean }): T => {
  expect(r).toMatchObject({ ok: true })
  return (r as { value: T }).value
}
const refusal = (r: unknown) => r as { ok: false; kind: string; reason: string; message: string }

let s: Awaited<ReturnType<typeof setup>>
let conv: number
const rows = <T = any>(q: string, ...p: unknown[]): T[] => s.h.workspaceSql.all<T>(q, ...p)

/** A chat with one channel, its bridge asked once as one that makes sends (so the composer is on), and the person it listens as. */
async function ready() {
  s = await setup()
  expect(s.push([s.room('C1')], [s.msg('C1', { id: 'root1', text: 'the first message' })]).status).toBe(200)
  expect(s.work().status).toBe(200)
  conv = rows<{ id: number }>(`SELECT id FROM conversations WHERE source = ?`, CHAT)[0]?.id as number
}

const say = async (who: string, text: string, over: Record<string, unknown> = {}, key = s.key()) => s.meet.post(await s.as(who), { key, target: { conversationId: conv }, text, ...over } as never)
const linesFor = async (who: string, id = conv): Promise<MeetMessage[]> => ok(await s.meet.history(await s.as(who), id)).messages
const sendRows = () => rows<{ id: number; send_key: string; offered_at: number | null; settled_at: number | null; outcome: string | null; reason: string | null; message_id: number }>('SELECT * FROM chat_sends ORDER BY id')

beforeEach(async () => {
  await ready()
})

describe('who may send, and when', () => {
  test('the person the chat listens as sends; the line is theirs alone, "sending", and the bridge is nudged', async () => {
    const posted = ok(await say(OWNER, 'on my way')) as MeetPosted
    expect(posted.message).toMatchObject({ text: 'on my way', mine: true, send: 'sending' })
    expect(posted.message.readOnly).toBeUndefined()
    expect(posted.message.may).toEqual({ edit: false, delete: false })
    expect(s.nudges).toContain(CHAT)
    expect(sendRows()).toHaveLength(1)
  })

  test('a teammate who is in the channel is told who can send, and nothing is stored; a person who is not in it finds no such conversation', async () => {
    const refused = refusal(await say(ANA, 'let me in'))
    expect(refused).toMatchObject({ ok: false, reason: 'not-admitted', message: 'Only Tessa can send here.' })
    expect(refusal(await say(BEN, 'me too'))).toMatchObject({ ok: false, reason: 'not-found' })
    expect(sendRows()).toHaveLength(0)
    expect(rows(`SELECT * FROM messages WHERE send_key IS NOT NULL`)).toHaveLength(0)
  })

  test('the page is told who may send and whether sending is on', async () => {
    const tessa = ok(await s.meet.conversations(await s.as(OWNER))).connected?.[0]?.send
    const ana = ok(await s.meet.conversations(await s.as(ANA))).connected?.[0]?.send
    expect(tessa).toEqual({ you: true, on: true, who: 'Tessa' })
    expect(ana).toEqual({ you: false, on: true, who: 'Tessa' })
  })

  test('a bridge that has not said it makes sends has no composer: nothing is stored, and the person is told in words', async () => {
    const fresh = await setup()
    s = fresh
    s.push([s.room('C1')], [s.msg('C1')])
    s.work({ sends: false })
    conv = rows<{ id: number }>(`SELECT id FROM conversations WHERE source = ?`, CHAT)[0]?.id as number
    expect(ok(await s.meet.conversations(await s.as(OWNER))).connected?.[0]?.send).toEqual({ you: true, on: false, who: 'Tessa' })
    expect(refusal(await say(OWNER, 'hello'))).toMatchObject({ ok: false, reason: 'conflict', message: 'Sending from here is not switched on for Harbor Chat yet. Open it there to write.' })
    expect(sendRows()).toHaveLength(0)
  })

  test('a bridge that was last heard saying so more than five minutes ago is no longer one the composer is offered for', async () => {
    s.h.clock.now += SENDS_FRESH_MS + MIN
    expect(ok(await s.meet.conversations(await s.as(OWNER))).connected?.[0]?.send?.on).toBe(false)
    expect(refusal(await say(OWNER, 'hello'))).toMatchObject({ reason: 'conflict' })
  })

  test('a paused chat takes no send, and one pressed before the pause is not offered while paused', async () => {
    const pressed = ok(await say(OWNER, 'before the pause')) as MeetPosted
    expect(pressed.message.send).toBe('sending')
    s.chats.pauseBy(OWNER, CHAT, true, s.h.clock.now)
    expect(refusal(await say(OWNER, 'during the pause'))).toMatchObject({ reason: 'conflict' })
    // The heartbeat says the chat is paused and offers nothing; after the pause, the send waiting is offered (it is not yet five minutes old).
    expect(s.work().body).toMatchObject({ paused: true, owed: [] })
    s.chats.pauseBy(OWNER, CHAT, false, s.h.clock.now)
    expect(s.work().body.owed).toHaveLength(1)
  })

  test('a room the account has left takes no send', async () => {
    s.push([s.room('C1', { left: new Date(s.h.clock.now).toISOString() })], [])
    expect(refusal(await say(OWNER, 'hello'))).toMatchObject({ reason: 'conflict', message: 'The account has left this room, so nothing can be sent in it.' })
  })

  test('the words are held to the service’s 4,000 characters, not Meet’s 2,000, and an empty message is refused; nothing is stored for a refusal', async () => {
    expect(refusal(await say(OWNER, 'x'.repeat(4001)))).toMatchObject({ reason: 'bad-request' })
    expect(refusal(await say(OWNER, '   '))).toMatchObject({ reason: 'bad-request' })
    expect(sendRows()).toHaveLength(0)
    ok(await say(OWNER, 'y'.repeat(4000)))
    expect(sendRows()).toHaveLength(1)
  })

  test('a send is made once per compose key: the same key again answers the first line and stores nothing more', async () => {
    const key = s.key()
    const first = ok(await say(OWNER, 'once', {}, key)) as MeetPosted
    const again = await say(OWNER, 'once', {}, key)
    expect(again).toMatchObject({ ok: false, reason: 'repeated' })
    expect(sendRows()).toHaveLength(1)
    expect(first.message.send).toBe('sending')
  })

  test('a refused press releases its key: the same key posts when the thing that refused it is fixed', async () => {
    const key = s.key()
    expect(refusal(await say(OWNER, 'x'.repeat(5000), {}, key)).reason).toBe('bad-request')
    ok(await say(OWNER, 'short', {}, key))
    expect(sendRows()).toHaveLength(1)
  })
})

describe('what nobody else can see before the service has it', () => {
  test('a line not yet sent is not in a teammate’s history, search, thread, unread count or newest line; it is in the sender’s', async () => {
    // Ana is named for the channel; she has read what was there.
    const ana = await s.as(ANA)
    ok(await s.meet.markRead(ana, conv, 9999))
    ok(await say(OWNER, 'nobody else may read this yet'))
    expect((await linesFor(ANA)).map((m) => m.text)).toEqual(['the first message'])
    expect((await linesFor(OWNER)).map((m) => m.text)).toEqual(['the first message', 'nobody else may read this yet'])
    const listed = ok(await s.meet.conversations(ana)).connected?.[0]
    expect(listed?.unread).toBe(0)
    expect(listed?.newest?.text).toBe('the first message')
    expect(ok(await s.meet.search(ana, { words: 'nobody else' })).hits).toEqual([])
    expect(ok(await s.meet.search(await s.as(OWNER), { words: 'nobody else' })).hits).toHaveLength(1)
  })

  test('the change feed holds the line for the person alone until the service has it, and then for the conversation', async () => {
    ok(await say(OWNER, 'in the feed'))
    const mine = rows<{ person_id: string | null }>(`SELECT person_id FROM changes WHERE kind = 'message' AND data LIKE '%in the feed%'`)
    expect(mine).toHaveLength(1)
    expect(mine[0]?.person_id).not.toBeNull()
    const [owed] = s.work().body.owed
    s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc1', at: new Date(s.h.clock.now).toISOString() })
    const after = rows<{ person_id: string | null }>(`SELECT person_id FROM changes WHERE kind = 'message' AND data LIKE '%in the feed%'`)
    expect(after).toHaveLength(1)
    expect(after[0]?.person_id).toBeNull()
  })
})

describe('what the bridge is offered', () => {
  test('a send is offered once, with its key, the room and the words; asked again, nothing is owed, however long it waits', async () => {
    ok(await say(OWNER, 'offered once'))
    const first = s.work().body.owed
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ kind: 'send', roomId: 'C1', text: 'offered once' })
    expect(first[0].key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(first[0].threadOf).toBeUndefined()
    expect(s.work().body.owed).toEqual([])
    s.h.clock.now += 3 * 60 * MIN
    expect(s.work().body.owed).toEqual([])
    // Still offered exactly once in the book.
    expect(sendRows()[0]?.offered_at).not.toBeNull()
  })

  test('a bridge that does not say it makes sends is offered none, and the send is not marked offered', async () => {
    ok(await say(OWNER, 'wait'))
    expect(s.work({ sends: false }).body.owed).toEqual([])
    expect(sendRows()[0]?.offered_at).toBeNull()
    expect(s.work().body.owed).toHaveLength(1)
  })

  test('at most five at a time, oldest first, each once', async () => {
    for (let i = 0; i < 7; i++) {
      s.h.clock.now += 11_000
      ok(await say(OWNER, `message ${i}`))
    }
    const a = s.work().body.owed.map((o: any) => o.text)
    const b = s.work().body.owed.map((o: any) => o.text)
    const c = s.work().body.owed.map((o: any) => o.text)
    expect(a).toEqual(['message 0', 'message 1', 'message 2', 'message 3', 'message 4'])
    expect(b).toEqual(['message 5', 'message 6'])
    expect(c).toEqual([])
  })

  test('a send is never offered to another chat’s bridge', async () => {
    ok(await say(OWNER, 'only for harbor'))
    expect(s.work({}, OTHER).body.owed).toEqual([])
    expect(s.work().body.owed).toHaveLength(1)
  })

  test('a reply carries the thread’s first message as the service knows it', async () => {
    const root = (await linesFor(OWNER))[0] as MeetMessage
    ok(await say(OWNER, 'in the thread', { replyTo: root.id }))
    const [owed] = s.work().body.owed
    expect(owed).toMatchObject({ threadOf: 'root1', text: 'in the thread' })
    expect((await linesFor(OWNER)).find((m) => m.text === 'in the thread')).toMatchObject({ replyTo: root.id, send: 'sending' })
  })

  test('a reply to a reply goes under the thread’s first message; a reply to a line the service has not given an id is refused; "also in the channel" is refused', async () => {
    const root = (await linesFor(OWNER))[0] as MeetMessage
    ok(await say(OWNER, 'one'))
    const pending = (await linesFor(OWNER)).find((m) => m.text === 'one') as MeetMessage
    expect(refusal(await say(OWNER, 'to a line that has no id yet', { replyTo: pending.id }))).toMatchObject({ reason: 'conflict' })
    expect(refusal(await say(OWNER, 'also', { replyTo: root.id, alsoInChannel: true }))).toMatchObject({ reason: 'bad-request' })
    expect(refusal(await say(OWNER, 'nowhere', { replyTo: 99999 }))).toMatchObject({ reason: 'not-found' })
  })
})

describe('what the bridge answers', () => {
  test('went: the line takes the service’s id and time and is everyone’s; the same outcome again changes nothing', async () => {
    ok(await say(OWNER, 'it went'))
    const [owed] = s.work().body.owed
    const at = new Date(s.h.clock.now + 2_000).toISOString()
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-1', at }).body).toEqual({ settled: 1, unknown: 0 })
    const line = (await linesFor(ANA)).find((m) => m.text === 'it went') as MeetMessage
    expect(line).toMatchObject({ readOnly: true, mine: false, authorName: 'Tessa' })
    expect(line.send).toBeUndefined()
    expect(rows(`SELECT ext_id, send_state FROM messages WHERE id = ?`, line.id)[0]).toEqual({ ext_id: 'svc-1', send_state: null })
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-1', at }).body).toEqual({ settled: 1, unknown: 0 })
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE text = 'it went'`)[0].n).toBe(1)
    // Ana now has it as unread news.
    expect(ok(await s.meet.conversations(await s.as(ANA))).connected?.[0]?.unread).toBeGreaterThan(0)
  })

  test('the copy of it that comes back from the bridge is the same line: stored once', async () => {
    ok(await say(OWNER, 'one line please'))
    const [owed] = s.work().body.owed
    s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-2', at: new Date(s.h.clock.now).toISOString() })
    const copy = s.msg('C1', { id: 'svc-2', text: 'one line please', author: { id: 'A1', name: 'Tessa', kind: 'person' }, key: owed.key })
    expect(s.push([s.room('C1')], [copy]).body).toEqual({ stored: 0, repeated: 1, skipped: 0 })
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE text = 'one line please'`)[0].n).toBe(1)
  })

  test('the copy can come back FIRST, with the send’s key: it is the line, and the outcome after it changes nothing', async () => {
    ok(await say(OWNER, 'copy first'))
    const [owed] = s.work().body.owed
    const copy = s.msg('C1', { id: 'svc-3', text: 'copy first', author: { id: 'A1', name: 'Tessa', kind: 'person' }, key: owed.key })
    expect(s.push([s.room('C1')], [copy]).body).toEqual({ stored: 0, repeated: 1, skipped: 0 })
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE text = 'copy first'`)[0].n).toBe(1)
    expect((await linesFor(OWNER)).find((m) => m.text === 'copy first')?.send).toBeUndefined()
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-3', at: new Date(s.h.clock.now).toISOString() }).body).toEqual({ settled: 1, unknown: 0 })
    expect(sendRows()[0]?.outcome).toBe('sent')
  })

  test('a key that matches no send, a key of another chat’s send, or a key in another room is no more than a message: it is stored as one', async () => {
    ok(await say(OWNER, 'mine'))
    const [owed] = s.work().body.owed
    // The right key, but from another chat's door: nothing is matched.
    s.push([s.room('X1')], [s.msg('X1', { id: 'x1', text: 'mine', key: owed.key })], OTHER)
    expect(rows(`SELECT send_state FROM messages WHERE send_key = ?`, owed.key)[0]).toEqual({ send_state: 'sending' })
    // The right key in another room of the same chat.
    s.push([s.room('C2', { name: 'elsewhere' })], [s.msg('C2', { id: 'e1', text: 'mine', key: owed.key })])
    expect(rows(`SELECT send_state FROM messages WHERE send_key = ?`, owed.key)[0]).toEqual({ send_state: 'sending' })
    // A key made up.
    s.push([s.room('C1')], [s.msg('C1', { id: 'e2', text: 'mine', key: '00000000-0000-4000-8000-000000000000' })])
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE ext_id IN ('x1', 'e1', 'e2')`)[0].n).toBe(3)
  })

  test('did not go: the line is "did not send" with the reason in words (not the bridge’s), and nothing offers it again', async () => {
    ok(await say(OWNER, 'refused'))
    const [owed] = s.work().body.owed
    expect(s.outcome({ id: owed.id, key: owed.key, ok: false, reason: 'FREDRIN_403' }).body).toEqual({ settled: 1, unknown: 0 })
    const line = (await linesFor(OWNER)).find((m) => m.text === 'refused') as MeetMessage
    expect(line).toMatchObject({ send: 'failed', sendNote: 'Harbor Chat refused it (403). Nothing was sent.', may: { edit: false, delete: true } })
    expect(JSON.stringify(line)).not.toContain('FREDRIN')
    expect(s.work().body.owed).toEqual([])
    expect((await linesFor(ANA)).map((m) => m.text)).not.toContain('refused')
  })

  test('a reason the space does not know is "did not take it"; the bridge’s own words are never shown', async () => {
    ok(await say(OWNER, 'strange'))
    const [owed] = s.work().body.owed
    s.outcome({ id: owed.id, key: owed.key, ok: false, reason: 'something odd happened' })
    const line = (await linesFor(OWNER)).find((m) => m.text === 'strange') as MeetMessage
    expect(line.sendNote).toBe('Harbor Chat did not take it. Nothing was sent.')
  })

  test('an outcome settles only a send of the chat whose door it came to, named by its id AND its key, that was offered', async () => {
    ok(await say(OWNER, 'guarded'))
    const [owed] = s.work().body.owed
    const at = new Date(s.h.clock.now).toISOString()
    // Another chat's door, the right id and key.
    s.door('status', { account: { id: 'A1' }, state: 'live' }, OTHER)
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'bad1', at }, OTHER).body).toEqual({ settled: 0, unknown: 1 })
    // This chat's door, the right id and another key; another id and the right key; both made up.
    expect(s.outcome({ id: owed.id, key: '11111111-1111-4111-8111-111111111111', ok: true, messageId: 'bad2', at }).body).toEqual({ settled: 0, unknown: 1 })
    expect(s.outcome({ id: '99999', key: owed.key, ok: true, messageId: 'bad3', at }).body).toEqual({ settled: 0, unknown: 1 })
    expect(s.outcome({ id: 'abc', key: owed.key, ok: true, messageId: 'bad4', at }).body).toEqual({ settled: 0, unknown: 1 })
    expect(rows(`SELECT ext_id, send_state FROM messages WHERE send_key = ?`, owed.key)[0]).toEqual({ ext_id: null, send_state: 'sending' })
  })

  test('an outcome for a send that was never offered settles nothing', async () => {
    ok(await say(OWNER, 'never offered'))
    const row = sendRows()[0] as { id: number; send_key: string }
    expect(s.outcome({ id: String(row.id), key: row.send_key, ok: true, messageId: 'early', at: new Date(s.h.clock.now).toISOString() }).body).toEqual({ settled: 0, unknown: 1 })
    expect(sendRows()[0]?.outcome).toBeNull()
  })

  test('what is already known is not undone: a late "did not" after the copy came back, or after the person said it went, changes nothing', async () => {
    ok(await say(OWNER, 'known'))
    const [owed] = s.work().body.owed
    s.push([s.room('C1')], [s.msg('C1', { id: 'svc-k', text: 'known', author: { id: 'A1', name: 'Tessa', kind: 'person' }, key: owed.key })])
    expect(s.outcome({ id: owed.id, key: owed.key, ok: false, reason: 'FREDRIN_500' }).body).toEqual({ settled: 0, unknown: 1 })
    expect((await linesFor(OWNER)).find((m) => m.text === 'known')?.send).toBeUndefined()
  })
})

describe('time and the send that nobody answered', () => {
  test('never offered within five minutes: it is "did not send" (nothing was sent, since nothing was offered), and a bridge that comes back later is not offered it', async () => {
    ok(await say(OWNER, 'too late'))
    s.h.clock.now += SEND_UNTAKEN_MS + MIN
    const line = (await linesFor(OWNER)).find((m) => m.text === 'too late') as MeetMessage
    expect(line.send).toBe('failed')
    expect(line.sendNote).toContain('Nothing was sent.')
    expect(s.work().body.owed).toEqual([])
    expect(sendRows()[0]).toMatchObject({ outcome: 'refused', offered_at: null })
  })

  test('offered and not answered for ten minutes: "check Harbor Chat", never offered again, even by a bridge that asks every second', async () => {
    ok(await say(OWNER, 'did it go'))
    expect(s.work().body.owed).toHaveLength(1)
    expect((await linesFor(OWNER)).find((m) => m.text === 'did it go')?.send).toBe('sending')
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    expect((await linesFor(OWNER)).find((m) => m.text === 'did it go')?.send).toBe('check')
    for (let i = 0; i < 5; i++) expect(s.work().body.owed).toEqual([])
    expect(sendRows()[0]).toMatchObject({ outcome: 'unknown', settled_at: null })
  })

  test('a send in "check" is settled by the person: "it went" keeps the line as sent; the service’s keyed copy that arrives later is that line', async () => {
    ok(await say(OWNER, 'went quietly'))
    const [owed] = s.work().body.owed
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    const line = (await linesFor(OWNER)).find((m) => m.text === 'went quietly') as MeetMessage
    const settled = ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: true }))
    expect(settled.message?.send).toBeUndefined()
    // Settled "it went" with no copy back yet: the service's message in all but its id, so nothing is offered to edit or delete it.
    expect(settled.message).toMatchObject({ readOnly: true, may: { edit: false, delete: false } })
    expect(sendRows()[0]).toMatchObject({ outcome: 'went' })
    expect(s.work().body.owed).toEqual([])
    s.push([s.room('C1')], [s.msg('C1', { id: 'svc-q', text: 'went quietly', author: { id: 'A1', name: 'Tessa', kind: 'person' }, key: owed.key })])
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE text = 'went quietly'`)[0].n).toBe(1)
    expect(rows(`SELECT ext_id FROM messages WHERE id = ?`, line.id)[0]).toEqual({ ext_id: 'svc-q' })
  })

  test('"it went" finds the copy that came back with no key (the bridge restarted): one line, not two', async () => {
    ok(await say(OWNER, 'restarted between'))
    s.work()
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    s.push([s.room('C1')], [s.msg('C1', { id: 'svc-r', text: 'restarted between', at: new Date(s.h.clock.now - 5 * MIN).toISOString(), author: { id: 'A1', name: 'Tessa', kind: 'person' } })])
    const line = (await linesFor(OWNER)).find((m) => m.send === 'check') as MeetMessage
    expect((await linesFor(OWNER)).filter((m) => m.text === 'restarted between')).toHaveLength(2)
    const settled = ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: true }))
    expect(settled.message).toBeNull()
    expect((await linesFor(OWNER)).filter((m) => m.text === 'restarted between')).toHaveLength(1)
    expect(sendRows()[0]).toMatchObject({ outcome: 'went' })
  })

  test('a lookalike message the person typed in the service is never removed: "it went" may merge into it, and a late "ok" for the real copy leaves it standing', async () => {
    // The person types "ok" in the service (Y), then within a minute presses Send "ok" here; the real copy (X) comes back with no key.
    s.push([s.room('C1')], [s.msg('C1', { id: 'svc-Y', text: 'ok', at: new Date(s.h.clock.now - 30_000).toISOString(), author: { id: 'A1', name: 'Tessa', kind: 'person' } })])
    ok(await say(OWNER, 'ok'))
    const [owed] = s.work().body.owed
    s.push([s.room('C1')], [s.msg('C1', { id: 'svc-X', text: 'ok', at: new Date(s.h.clock.now).toISOString(), author: { id: 'A1', name: 'Tessa', kind: 'person' } })])
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    const line = (await linesFor(OWNER)).find((m) => m.send === 'check') as MeetMessage
    ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: true }))
    // Merged into the lookalike (the earlier of the two): the pending line is gone, both service messages stand.
    expect(rows(`SELECT ext_id FROM messages WHERE text = 'ok' ORDER BY ext_id`)).toEqual([{ ext_id: 'svc-X' }, { ext_id: 'svc-Y' }])
    // The bridge's late, certain "it went" for the real copy: it must not remove the lookalike (a real message of the service's).
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-X', at: new Date(s.h.clock.now).toISOString() }).body).toEqual({ settled: 1, unknown: 0 })
    expect(rows(`SELECT ext_id FROM messages WHERE text = 'ok' ORDER BY ext_id`)).toEqual([{ ext_id: 'svc-X' }, { ext_id: 'svc-Y' }])
    expect(sendRows()[0]).toMatchObject({ outcome: 'sent' })
  })

  test('"it did not": the line is a send that did not go, to try again or discard; it is not offered', async () => {
    ok(await say(OWNER, 'did not go'))
    s.work()
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    const line = (await linesFor(OWNER)).find((m) => m.send === 'check') as MeetMessage
    const settled = ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: false }))
    expect(settled.message).toMatchObject({ send: 'failed', sendNote: 'You said it did not go.' })
    expect(s.work().body.owed).toEqual([])
  })

  test('only a send waiting to be settled is settled: one still going out, or one that did not go, is a conflict in words; another person cannot settle it; a message that is not a send is not found', async () => {
    ok(await say(OWNER, 'still going'))
    const line = (await linesFor(OWNER)).find((m) => m.send === 'sending') as MeetMessage
    expect(refusal(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: true }))).toMatchObject({ reason: 'conflict' })
    expect(refusal(await s.meet.settleChatSend(await s.as(ANA), { messageId: line.id, went: true }))).toMatchObject({ reason: 'not-found' })
    const root = (await linesFor(OWNER))[0] as MeetMessage
    expect(refusal(await s.meet.settleChatSend(await s.as(OWNER), { messageId: root.id, went: true }))).toMatchObject({ reason: 'not-found' })
    expect(refusal(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: 'yes' as never }))).toMatchObject({ reason: 'bad-request' })
  })

  test('a late "went" from the bridge for a send the person called failed is the truth: the line is the message', async () => {
    ok(await say(OWNER, 'called wrong'))
    const [owed] = s.work().body.owed
    s.h.clock.now += SEND_CHECK_AFTER_MS + MIN
    const line = (await linesFor(OWNER)).find((m) => m.send === 'check') as MeetMessage
    ok(await s.meet.settleChatSend(await s.as(OWNER), { messageId: line.id, went: false }))
    expect(s.outcome({ id: owed.id, key: owed.key, ok: true, messageId: 'svc-late', at: new Date(s.h.clock.now).toISOString() }).body).toEqual({ settled: 1, unknown: 0 })
    expect((await linesFor(OWNER)).find((m) => m.text === 'called wrong')?.send).toBeUndefined()
  })
})

describe('trying again and giving up', () => {
  test('a retry is a NEW send with a new key: the failed line goes, the words and thread are the failed line’s, and the old key is never offered', async () => {
    const root = (await linesFor(OWNER))[0] as MeetMessage
    ok(await say(OWNER, 'try me twice', { replyTo: root.id }))
    const [first] = s.work().body.owed
    s.outcome({ id: first.id, key: first.key, ok: false, reason: 'FREDRIN_500' })
    const failed = (await linesFor(OWNER)).find((m) => m.send === 'failed') as MeetMessage
    ok(await say(OWNER, 'ignored', { retryOf: failed.id, replyTo: undefined }))
    expect((await linesFor(OWNER)).filter((m) => m.text === 'try me twice')).toHaveLength(1)
    expect((await linesFor(OWNER)).find((m) => m.text === 'try me twice')).toMatchObject({ send: 'sending', replyTo: root.id })
    const [second] = s.work().body.owed
    expect(second.key).not.toBe(first.key)
    expect(second).toMatchObject({ text: 'try me twice', threadOf: 'root1' })
    // The old key settles nothing now.
    expect(s.outcome({ id: first.id, key: first.key, ok: true, messageId: 'old', at: new Date(s.h.clock.now).toISOString() }).body.settled).toBe(1)
    expect(rows(`SELECT COUNT(*) AS n FROM messages WHERE ext_id = 'old'`)[0].n).toBe(0)
  })

  test('only a failed line of the person’s own is retried', async () => {
    ok(await say(OWNER, 'going'))
    const going = (await linesFor(OWNER)).find((m) => m.send === 'sending') as MeetMessage
    expect(refusal(await say(OWNER, 'x', { retryOf: going.id }))).toMatchObject({ reason: 'not-found' })
    const root = (await linesFor(OWNER))[0] as MeetMessage
    expect(refusal(await say(OWNER, 'x', { retryOf: root.id }))).toMatchObject({ reason: 'not-found' })
    expect(sendRows()).toHaveLength(1)
  })

  test('a failed line is discarded by the person; nothing else of a connected chat is deleted from the space', async () => {
    ok(await say(OWNER, 'give up'))
    const [owed] = s.work().body.owed
    s.outcome({ id: owed.id, key: owed.key, ok: false, reason: 'BAD_TEXT' })
    const failed = (await linesFor(OWNER)).find((m) => m.send === 'failed') as MeetMessage
    expect(refusal(await s.meet.deleteMessage(await s.as(ANA), failed.id))).toMatchObject({ ok: false })
    ok(await s.meet.deleteMessage(await s.as(OWNER), failed.id))
    expect((await linesFor(OWNER)).map((m) => m.text)).toEqual(['the first message'])
    const root = (await linesFor(OWNER))[0] as MeetMessage
    expect(refusal(await s.meet.deleteMessage(await s.as(OWNER), root.id))).toMatchObject({ ok: false })
    ok(await say(OWNER, 'going'))
    const going = (await linesFor(OWNER)).find((m) => m.send === 'sending') as MeetMessage
    expect(refusal(await s.meet.deleteMessage(await s.as(OWNER), going.id))).toMatchObject({ ok: false })
    expect(refusal(await s.meet.editMessage(await s.as(OWNER), { messageId: going.id, text: 'changed' }))).toMatchObject({ ok: false })
  })
})

describe('drafts', () => {
  const draft = (text: string, thread: number | null = null, by = 'claude') =>
    rows(`INSERT INTO chat_drafts (conv_id, thread_id, text, revision, made_by, changed_by, created_at, changed_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?) RETURNING id`, conv, thread, text, by, by, s.h.clock.now, s.h.clock.now)[0].id as number

  test('the person the chat listens as sees the drafts above the composer, marked as Claude’s; nobody else sees any', async () => {
    draft('a draft from Claude')
    expect(ok(await s.meet.chatDrafts(await s.as(OWNER), conv))).toEqual([expect.objectContaining({ text: 'a draft from Claude', madeBy: 'claude', changedBy: 'claude', revision: 1, threadId: null })])
    expect(ok(await s.meet.chatDrafts(await s.as(ANA), conv))).toEqual([])
    expect(refusal(await s.meet.chatDrafts(await s.as(BEN), conv)).reason).toBe('not-found')
  })

  test('changing a draft needs the revision read; a stale one is a conflict; the words change and say who changed them', async () => {
    const id = draft('first words')
    const changed = ok(await s.meet.changeChatDraft(await s.as(OWNER), { draftId: id, revision: 1, text: 'better words' }))
    expect(changed).toMatchObject({ text: 'better words', revision: 2, madeBy: 'claude', changedBy: 'you' })
    expect(refusal(await s.meet.changeChatDraft(await s.as(OWNER), { draftId: id, revision: 1, text: 'again' }))).toMatchObject({ reason: 'conflict' })
    expect(refusal(await s.meet.changeChatDraft(await s.as(ANA), { draftId: id, revision: 2, text: 'not mine' }))).toMatchObject({ reason: 'not-found' })
  })

  test('sending a draft is a press: the same send as a typed one, once per key, and the draft goes; it names the revision read', async () => {
    const id = draft('send me')
    const key = s.key()
    expect(refusal(await s.meet.sendChatDraft(await s.as(OWNER), { key, draftId: id, revision: 7 }))).toMatchObject({ reason: 'conflict' })
    expect(sendRows()).toHaveLength(0)
    const sent = ok(await s.meet.sendChatDraft(await s.as(OWNER), { key, draftId: id, revision: 1 })) as MeetPosted
    expect(sent.message).toMatchObject({ text: 'send me', send: 'sending' })
    expect(rows(`SELECT * FROM chat_drafts`)).toEqual([])
    const [owed] = s.work().body.owed
    expect(owed.text).toBe('send me')
    expect(await s.meet.sendChatDraft(await s.as(OWNER), { key, draftId: id, revision: 1 })).toMatchObject({ ok: false, reason: 'repeated' })
    expect(sendRows()).toHaveLength(1)
  })

  test('a teammate cannot send, change or discard the person’s draft; and a draft in a thread goes into that thread', async () => {
    const root = (await linesFor(OWNER))[0] as MeetMessage
    const id = draft('a thread draft', root.id)
    expect(refusal(await s.meet.sendChatDraft(await s.as(ANA), { key: s.key(), draftId: id, revision: 1 })).reason).toBe('not-found')
    expect(refusal(await s.meet.discardChatDraft(await s.as(ANA), id)).reason).toBe('not-found')
    expect(rows(`SELECT * FROM chat_drafts`)).toHaveLength(1)
    ok(await s.meet.sendChatDraft(await s.as(OWNER), { key: s.key(), draftId: id, revision: 1 }))
    expect(s.work().body.owed[0]).toMatchObject({ text: 'a thread draft', threadOf: 'root1' })
  })

  test('a refused send leaves the draft where it was', async () => {
    const id = draft('stays')
    s.h.clock.now += SENDS_FRESH_MS + MIN
    expect(refusal(await s.meet.sendChatDraft(await s.as(OWNER), { key: s.key(), draftId: id, revision: 1 })).reason).toBe('conflict')
    expect(rows(`SELECT * FROM chat_drafts`)).toHaveLength(1)
    expect(sendRows()).toHaveLength(0)
  })

  test('discarding removes it', async () => {
    const id = draft('go away')
    ok(await s.meet.discardChatDraft(await s.as(OWNER), id))
    expect(rows(`SELECT * FROM chat_drafts`)).toEqual([])
    expect(refusal(await s.meet.discardChatDraft(await s.as(OWNER), id)).reason).toBe('not-found')
  })
})

describe('the record', () => {
  test('who pressed is on record by id, with when, and never the words', async () => {
    ok(await say(OWNER, 'a secret sentence'))
    const [owed] = s.work().body.owed
    s.outcome({ id: owed.id, key: owed.key, ok: false, reason: 'FREDRIN_403' })
    const audit = rows<{ actor: string; action: string; detail: string | null }>(`SELECT actor, action, detail FROM chat_audit WHERE action = 'send'`)
    const tessa = rows<{ id: string }>(`SELECT id FROM people WHERE email = ?`, OWNER)[0]?.id
    expect(audit).toEqual([{ actor: tessa as string, action: 'send', detail: null }])
    expect(JSON.stringify(rows(`SELECT * FROM chat_audit`))).not.toContain('secret sentence')
  })
})

describe('a person who is not on the chat, or who is made someone else', () => {
  test('when the company list names another person for the chat, nothing more is sent and the page is told sending is off', async () => {
    ok(await say(OWNER, 'before'))
    const changed = createInstall({
      ...declaration,
      people: [
        { address: OWNER, name: 'Tessa', role: 'owner' },
        { address: ANA, name: 'Ana', role: 'member' },
        { address: BEN, name: 'Ben', role: 'member' },
      ],
      phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
      connectedChats: [{ id: CHAT, name: 'Harbor Chat', person: ANA, path: '/agent/chat-harbor' }],
      switches: { ...declaration.switches, connectedChats: true },
    })
    const swapped = new ChatsCore(s.h.workspaceSql, () => changed, s.h.workspaceCore.chatsDesk(() => undefined))
    // The door refuses a bridge's call for a chat whose person changed: nothing is offered.
    expect(swapped.door(CHAT, 'work', { account: { id: 'A1' }, sends: true }, s.h.clock.now).status).toBe(409)
    expect(sendRows()[0]?.offered_at).toBeNull()
  })
})
