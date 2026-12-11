// A connected chat's rules (src/chats.ts, docs/adr/0010), at the highest seam this package has for it: the chats core's door over the real SQL (bun's SQLite behind Cloudflare's limits), with the real
// Workspace core beside it, as the Workspace object builds them. A bridge's calls are made as the Worker hands them on (a chat's id, a call, a body).
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { CHAT_SILENT_AFTER_MS } from '../src/chat-wire'
import { ChatsCore, invokeChats } from '../src/chats'
import type { Sql } from '../src/room'
import { WS_SCHEMA, WorkspaceCore, invokeWorkspace } from '../src/workspace'
import { ANA, BEN, OWNER, T0, memSql } from './helpers'

const CHAT = 'harbor-chat'
const GUEST = 'visitor@elsewhere.example'
let now = T0
const MIN = 60_000

const installWith = (named: string[] = [], switchOn = true, listening = OWNER) =>
  createInstall({
    ...declaration,
    people: [
      { address: OWNER, name: 'Tessa', role: 'owner' },
      { address: ANA, name: 'Ana', role: 'member' },
      { address: BEN, name: 'Ben', role: 'member' },
    ],
    phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
    connectedChats: switchOn ? [{ id: CHAT, name: 'Harbor Chat', person: listening, ...(named.length > 0 && { people: named }), path: '/agent/chat-harbor' }] : undefined,
    switches: { ...declaration.switches, connectedChats: switchOn },
  })

interface World {
  sql: Sql
  ws: WorkspaceCore
  chats: ChatsCore
  nudges: string[]
  install: ReturnType<typeof installWith>
  call(call: string, body: unknown, chat?: string): { status: number; body: any }
}

function world(named: string[] = [], opts: { sql?: Sql; switchOn?: boolean } = {}): World {
  const sql = opts.sql ?? memSql()
  let install = installWith(named, opts.switchOn ?? true)
  const ws = new WorkspaceCore(sql, () => install)
  const nudges: string[] = []
  const chats = new ChatsCore(sql, () => install, ws.chatsDesk((c) => nudges.push(c)))
  const w: World = {
    sql,
    ws,
    chats,
    nudges,
    get install() {
      return install
    },
    call: (call, body, chat = CHAT) => chats.door(chat, call, body, now) as { status: number; body: any },
  }
  // The declaration is read at every use, as the Workspace object's is: a test changes who a chat names by replacing it.
  Object.defineProperty(w, 'rename', { value: (to: string[]) => (install = installWith(to)) })
  Object.defineProperty(w, 'switchTo', { value: (on: boolean) => (install = installWith(named, on)) })
  Object.defineProperty(w, 'listenAs', { value: (address: string) => (install = installWith(named, true, address)) })
  return w
}
const rename = (w: World, to: string[]) => (w as unknown as { rename(to: string[]): void }).rename(to)

const author = (id = 'U9', name = 'Rosa', kind = 'person') => ({ id, name, kind })
const room = (id = 'C1', over: Record<string, unknown> = {}) => ({ id, kind: 'channel', name: 'general', ...over })
let n = 0
const msg = (over: Record<string, unknown> = {}) => ({ roomId: 'C1', id: `m${++n}`, at: new Date(now - 1000).toISOString(), author: author(), text: 'hello', ...over })
const push = (over: Record<string, unknown> = {}) => ({ account: { id: 'A1' }, history: false, rooms: [room()], messages: [msg()], ...over })
const rows = <T = any>(w: World, q: string, ...p: unknown[]): T[] => w.sql.all<T>(q, ...p)
const one = <T = any>(w: World, q: string, ...p: unknown[]): T => rows<T>(w, q, ...p)[0] as T
const stored = (w: World) => one<{ n: number }>(w, 'SELECT COUNT(*) AS n FROM messages WHERE ext_id IS NOT NULL').n
const personId = (w: World, email: string) => one<{ id: string }>(w, 'SELECT id FROM people WHERE email = ?', email)?.id
const members = (w: World, conv: number) => rows<{ person_id: string }>(w, 'SELECT person_id FROM chat_members WHERE conv_id = ? ORDER BY person_id', conv).map((r) => r.person_id)

beforeEach(() => {
  now = T0
  n = 0
})

describe('the door', () => {
  test('a chat the install does not declare, a call that is not one, and a chat whose switch is off are each a 404 that stores nothing', () => {
    const w = world()
    expect(w.call('push', push(), 'other-chat').status).toBe(404)
    expect(w.call('nope', {}).status).toBe(404)
    const off = world([], { switchOn: false })
    expect(off.call('push', push()).status).toBe(404)
    expect(stored(w)).toBe(0)
    expect(stored(off)).toBe(0)
  })

  test('a body of the wrong shape is a 422 that names the field and stores nothing', () => {
    const w = world()
    const r = w.call('push', push({ messages: [msg({ at: 'yesterday' })] }))
    expect(r.status).toBe(422)
    expect(r.body.error).toContain('messages[0].at')
    expect(w.call('work', 7).status).toBe(422)
    expect(stored(w)).toBe(0)
    expect(rows(w, 'SELECT * FROM conversations WHERE source IS NOT NULL')).toHaveLength(0)
  })

  test('the Workspace core cannot be asked to do a bridge’s work, and the chats core answers only its own three methods', () => {
    const w = world()
    expect(invokeWorkspace(w.ws, 'chatsDesk', [])).toEqual({ ok: false, status: 400, message: 'unknown method' })
    expect(invokeWorkspace(w.ws, 'door', [CHAT, 'push', {}, now])).toEqual({ ok: false, status: 400, message: 'unknown method' })
    expect(invokeChats(w.chats, 'syncPeople', [now])).toEqual({ ok: false, status: 400, message: 'unknown method' })
    expect(invokeChats(w.chats, 'setPaused', [])).toEqual({ ok: false, status: 400, message: 'unknown method' })
    expect(invokeChats(w.chats, 'door', [CHAT, 'work', { account: { id: 'A1' } }, now])).toMatchObject({ ok: true })
  })
})

describe('what a push stores', () => {
  test('a room arrives Private with the person the chat listens as on it and nobody else', () => {
    const w = world()
    expect(w.call('push', push()).body).toEqual({ stored: 1, repeated: 0, skipped: 0 })
    const c = one(w, 'SELECT * FROM conversations WHERE source = ?', CHAT)
    expect(c).toMatchObject({ kind: 'connected', privacy: 'private', name: 'general', room_id: 'C1', room_kind: 'channel' })
    expect(members(w, c.id)).toEqual([personId(w, OWNER)])
    // Not in the team's membership, which is what keeps every other path of Meet from finding it.
    expect(rows(w, 'SELECT * FROM conv_members WHERE conv_id = ?', c.id)).toHaveLength(0)
  })

  test('a push repeated stores nothing twice', () => {
    const w = world()
    const body = push()
    expect(w.call('push', body).body.stored).toBe(1)
    expect(w.call('push', body).body).toEqual({ stored: 0, repeated: 1, skipped: 0 })
    expect(stored(w)).toBe(1)
    expect(rows(w, `SELECT * FROM changes WHERE kind = 'message'`)).toHaveLength(1)
  })

  test('the account’s own messages are the listening person’s, anyone else’s are the chat’s own sender with their name, kind and organisation', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ author: author('A1', 'Tessa') }), msg({ author: author('B1', 'Deploy bot', 'bot') }), msg({ author: { ...author('U7', 'Pat'), external: true } })] }))
    const [mine, bot, ext] = rows(w, 'SELECT * FROM messages WHERE ext_id IS NOT NULL ORDER BY id')
    expect(mine.person_id).toBe(personId(w, OWNER))
    expect(bot).toMatchObject({ person_id: `chat:${CHAT}`, author_name: 'Deploy bot', author_kind: 'bot', author_external: 0 })
    expect(ext).toMatchObject({ person_id: `chat:${CHAT}`, author_name: 'Pat', author_kind: 'person', author_external: 1 })
    // No person is made for an outside author.
    expect(rows(w, 'SELECT * FROM people').map((p) => p.email).sort()).toEqual([OWNER])
  })

  test('a message with only a file carries its label as its words', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ text: '', file: { kind: 'photo', name: 'lighthouse.png' } })] }))
    expect(one(w, 'SELECT text FROM messages WHERE ext_id IS NOT NULL').text).toBe('[photo: lighthouse.png]')
  })

  test('a time from the future is held to a day ahead, so a bridge cannot pin a message to the top', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ at: '2099-01-01T00:00:00Z' })] }))
    expect(one(w, 'SELECT at FROM messages WHERE ext_id IS NOT NULL').at).toBe(now + 24 * 60 * MIN)
  })

  test('a room that changed its name or link is brought up to date, once, and its Private or Open is untouched', () => {
    const w = world()
    w.call('push', push())
    const id = one(w, 'SELECT id FROM conversations WHERE source = ?', CHAT).id
    w.sql.run(`UPDATE conversations SET privacy = 'open' WHERE id = ?`, id)
    const before = rows(w, `SELECT * FROM changes WHERE kind = 'structure'`).length
    w.call('events', { account: { id: 'A1' }, edits: [], deletions: [], rooms: [room('C1', { name: 'harbor', link: 'https://chat.example/c/C1' })] })
    expect(one(w, 'SELECT name, link, privacy FROM conversations WHERE id = ?', id)).toEqual({ name: 'harbor', link: 'https://chat.example/c/C1', privacy: 'open' })
    expect(rows(w, `SELECT * FROM changes WHERE kind = 'structure'`)).toHaveLength(before + 1)
    w.call('events', { account: { id: 'A1' }, edits: [], deletions: [], rooms: [room('C1', { name: 'harbor', link: 'https://chat.example/c/C1' })] })
    expect(rows(w, `SELECT * FROM changes WHERE kind = 'structure'`)).toHaveLength(before + 1)
  })
})

describe('a copy of the past is history', () => {
  test('stored read for the people on the room, and one structure change per room, none per message', () => {
    const w = world()
    const many = Array.from({ length: 40 }, () => msg())
    const before = rows(w, 'SELECT * FROM changes').length
    expect(w.call('push', push({ history: true, messages: many })).body.stored).toBe(40)
    const c = one(w, 'SELECT id FROM conversations WHERE source = ?', CHAT).id
    const last = one(w, 'SELECT MAX(id) AS m FROM messages WHERE conv_id = ?', c).m
    expect(one(w, 'SELECT last_read FROM chat_members WHERE conv_id = ?', c).last_read).toBe(last)
    expect(rows(w, `SELECT * FROM changes WHERE kind = 'message'`)).toHaveLength(0)
    // The room was made (one change) and its copy was told once (one more): two for the room, never forty.
    expect(rows(w, 'SELECT * FROM changes').length - before).toBe(2)
    expect(rows(w, 'SELECT * FROM messages WHERE history = 1')).toHaveLength(40)
  })

  test('a live message is never marked read by a history push that follows it', () => {
    const w = world()
    w.call('push', push({ history: true, messages: [msg()] }))
    const c = one(w, 'SELECT id FROM conversations WHERE source = ?', CHAT).id
    w.call('push', push({ messages: [msg({ text: 'news' })] }))
    const live = one(w, 'SELECT MAX(id) AS m FROM messages WHERE conv_id = ?', c).m
    w.call('push', push({ history: true, messages: [msg({ text: 'older' })] }))
    const read = one(w, 'SELECT last_read FROM chat_members WHERE conv_id = ?', c).last_read
    expect(read).toBeLessThan(live)
  })
})

describe('threads, edits and deletions', () => {
  test('a reply is tied to its thread’s first message, also when it arrives first', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ id: 'r1', threadOf: 'p1', text: 'reply' }), msg({ id: 'p1', text: 'parent' }), msg({ id: 'r2', threadOf: 'p1', alsoInRoom: true })] }))
    const idOf = (ext: string) => one(w, 'SELECT id FROM messages WHERE ext_id = ?', ext).id
    expect(one(w, 'SELECT reply_to FROM messages WHERE ext_id = ?', 'p1').reply_to).toBeNull()
    expect(one(w, 'SELECT reply_to FROM messages WHERE ext_id = ?', 'r1').reply_to).toBe(idOf('p1'))
    expect(one(w, 'SELECT reply_to, also_in_room FROM messages WHERE ext_id = ?', 'r2')).toEqual({ reply_to: idOf('p1'), also_in_room: 1 })
  })

  test('an edit replaces the words and says so; the feed keeps one edit per message', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ id: 'e1', text: 'first' })] }))
    const edit = (text: string) => w.call('events', { account: { id: 'A1' }, edits: [{ roomId: 'C1', id: 'e1', text, at: new Date(now).toISOString() }], deletions: [] })
    expect(edit('second').body).toEqual({ edited: 1, deleted: 0, unknown: 0 })
    expect(edit('third').body.edited).toBe(1)
    const row = one(w, 'SELECT text, edited_at FROM messages WHERE ext_id = ?', 'e1')
    expect(row.text).toBe('third')
    expect(row.edited_at).toBe(now)
    expect(rows(w, `SELECT * FROM changes WHERE kind = 'edit'`)).toHaveLength(1)
    // The first copy in the feed says what it says now, so a page that catches up sees one line.
    expect(JSON.parse(one(w, `SELECT data FROM changes WHERE kind = 'message'`).data).message.text).toBe('third')
  })

  test('a deletion removes the words and keeps the line, so a thread still has its first message', () => {
    const w = world()
    w.call('push', push({ messages: [msg({ id: 'p1', text: 'parent' }), msg({ id: 'r1', threadOf: 'p1' })] }))
    const r = w.call('events', { account: { id: 'A1' }, edits: [], deletions: [{ roomId: 'C1', ids: ['p1', 'nope'], at: new Date(now).toISOString() }] })
    expect(r.body).toEqual({ edited: 0, deleted: 1, unknown: 1 })
    expect(one(w, 'SELECT text, deleted_at FROM messages WHERE ext_id = ?', 'p1')).toEqual({ text: '', deleted_at: now })
    // The change feed marks it as a deletion, not as an edit to empty words.
    expect(JSON.parse(one(w, `SELECT data FROM changes WHERE kind = 'edit' AND ref = (SELECT id FROM messages WHERE ext_id = 'p1')`).data)).toMatchObject({ text: '', deleted: true })
    expect(one(w, 'SELECT reply_to FROM messages WHERE ext_id = ?', 'r1').reply_to).not.toBeNull()
    // A deleted message is not edited back to life.
    expect(w.call('events', { account: { id: 'A1' }, edits: [{ roomId: 'C1', id: 'p1', text: 'again', at: new Date(now).toISOString() }], deletions: [] }).body.unknown).toBe(1)
  })

  test('an edit of a room or message the space does not hold is counted and changes nothing', () => {
    const w = world()
    w.call('push', push())
    expect(w.call('events', { account: { id: 'A1' }, edits: [{ roomId: 'ZZ', id: 'x', text: 't', at: new Date(now).toISOString() }, { roomId: 'C1', id: 'nope', text: 't', at: new Date(now).toISOString() }], deletions: [] }).body).toEqual({ edited: 0, deleted: 0, unknown: 2 })
  })
})

describe('who is on a room', () => {
  test('the people the declaration names are on a channel and never on a direct message or a group chat; a guest is on none', () => {
    const w = world([ANA, BEN])
    w.call('push', push({ rooms: [room('C1'), room('D1', { kind: 'direct', name: 'Rosa' }), room('G1', { kind: 'group', name: 'Rosa, Pat' })], messages: [] }))
    const idOf = (r: string) => one(w, 'SELECT id FROM conversations WHERE room_id = ?', r).id
    const ids = [OWNER, ANA, BEN].map((e) => personId(w, e) as string).sort()
    expect(members(w, idOf('C1'))).toEqual(ids)
    expect(members(w, idOf('D1'))).toEqual([personId(w, OWNER)])
    expect(members(w, idOf('G1'))).toEqual([personId(w, OWNER)])
    // Every room is Private, whatever its kind.
    expect(rows(w, `SELECT DISTINCT privacy FROM conversations WHERE source = ?`, CHAT)).toEqual([{ privacy: 'private' }])
    // No one outside the install is made a person.
    expect(rows(w, 'SELECT email FROM people WHERE kind != ?', 'teammate')).toHaveLength(0)
  })

  test('a guest of Meet is never put on one, even by an address that matches the declaration', () => {
    const w = world([])
    w.sql.run(`INSERT INTO people (id, email, name, kind, status, created_at) VALUES ('g1', ?, 'Visitor', 'guest', 'active', 1)`, GUEST)
    w.call('push', push())
    expect(rows(w, 'SELECT * FROM chat_members WHERE person_id = ?', 'g1')).toHaveLength(0)
  })

  test('when the install changes who a chat names, the next call brings every channel in step, and a person the listening person took out is not put back in between', () => {
    const w = world([ANA])
    w.call('push', push({ rooms: [room('C1'), room('D1', { kind: 'direct', name: 'Rosa' })], messages: [] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    const ana = personId(w, ANA) as string
    expect(members(w, c1)).toContain(ana)
    // Taken out on the listening person's say: stays out while the declaration is unchanged.
    w.sql.run('DELETE FROM chat_members WHERE conv_id = ? AND person_id = ?', c1, ana)
    w.call('work', { account: { id: 'A1' } })
    expect(members(w, c1)).not.toContain(ana)
    // The declaration now names Ben instead of Ana.
    rename(w, [BEN])
    w.call('work', { account: { id: 'A1' } })
    expect(members(w, c1)).toContain(personId(w, BEN) as string)
    expect(members(w, c1)).not.toContain(ana)
    const d1 = one(w, `SELECT id FROM conversations WHERE room_id = 'D1'`).id
    expect(members(w, d1)).toEqual([personId(w, OWNER)])
  })
})

describe('membership follows change', () => {
  test('a room pushed again as another kind takes the people its new kind has: a channel that became a direct message drops the named people, and back again brings them', () => {
    const w = world([ANA, BEN])
    w.call('push', push({ messages: [] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    expect(members(w, c1)).toHaveLength(3)
    w.call('push', push({ rooms: [room('C1', { kind: 'direct', name: 'Rosa' })], messages: [] }))
    expect(members(w, c1)).toEqual([personId(w, OWNER)])
    expect(rows(w, `SELECT data FROM changes WHERE kind = 'structure' AND data LIKE '%removed%'`)).toHaveLength(2)
    w.call('push', push({ messages: [] }))
    expect(members(w, c1)).toHaveLength(3)
  })

  test('a room that becomes a direct message or a group chat has only the person the chat listens as, whoever added the others, and is Private', () => {
    const w = world([ANA, BEN])
    w.call('push', push({ messages: [] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    // A person the listening person added themself, and a teammate who joined it when it was Open.
    w.sql.run('UPDATE chat_members SET added_by = ? WHERE conv_id = ? AND person_id = ?', personId(w, OWNER), c1, personId(w, BEN))
    w.sql.run(`UPDATE conversations SET privacy = 'open' WHERE id = ?`, c1)
    w.call('push', push({ rooms: [room('C1', { kind: 'group', name: 'Rosa, Pat' })], messages: [] }))
    expect(members(w, c1)).toEqual([personId(w, OWNER)])
    expect(one(w, 'SELECT privacy FROM conversations WHERE id = ?', c1).privacy).toBe('private')
    expect(rows(w, `SELECT action, detail FROM chat_audit WHERE conv_id = ?`, c1)).toEqual([{ action: 'private', detail: 'became a direct message or a group chat' }])
  })

  test('a change of the person a chat listens as hands nobody the old person’s rooms: they stay as they were, and the door refuses until the chat is started afresh', () => {
    const w = world([])
    w.call('push', push({ rooms: [room('C1'), room('D1', { kind: 'direct', name: 'Rosa' })], messages: [] }))
    const idOf = (r: string) => one(w, `SELECT id FROM conversations WHERE room_id = ?`, r).id
    ;(w as unknown as { listenAs(a: string): void }).listenAs(ANA)
    w.chats.syncPeople(now)
    for (const r of ['C1', 'D1']) expect(members(w, idOf(r))).toEqual([personId(w, OWNER)])
    for (const call of ['push', 'events', 'work', 'outcomes']) expect([call, w.call(call, call === 'push' ? push({ messages: [] }) : call === 'events' ? { account: { id: 'A1' }, edits: [], deletions: [] } : call === 'work' ? { account: { id: 'A1' } } : { account: { id: 'A1' }, outcomes: [] }).status]).toEqual([call, 409])
    // What the new person sees on the chat's card says why.
    const card = w.chats.cardsFor(ANA, now)[0]
    expect(card?.state).toBe('signed-out')
    expect(card?.reason).toContain('not handed over')
  })

  test('syncPeople on its own (a start, a sweep) brings the rooms in step, with no call at the door', () => {
    const w = world([ANA])
    w.call('push', push({ messages: [] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    rename(w, [BEN])
    w.chats.syncPeople(now)
    expect(members(w, c1)).toContain(personId(w, BEN) as string)
    expect(members(w, c1)).not.toContain(personId(w, ANA) as string)
  })
})

describe('the account, pausing and the heartbeat', () => {
  test('a chat paused before its first push is refused with nothing stored, nobody made and no account bound', () => {
    const w = world([ANA])
    w.chats.pauseBy(OWNER, CHAT, true, now)
    const people = one(w, 'SELECT COUNT(*) AS n FROM people').n
    expect(w.call('push', push()).status).toBe(423)
    expect(w.call('events', { account: { id: 'A1' }, edits: [], deletions: [] }).status).toBe(423)
    expect(one(w, 'SELECT COUNT(*) AS n FROM conversations').n).toBe(0)
    expect(one(w, 'SELECT COUNT(*) AS n FROM people').n).toBe(people)
    expect(one(w, 'SELECT account_id FROM chat_state WHERE chat_id = ?', CHAT).account_id).toBeNull()
    // Resumed, the first push binds the account it names.
    w.chats.pauseBy(OWNER, CHAT, false, now)
    expect(w.call('push', push({ account: { id: 'A2' } })).status).toBe(200)
    expect(one(w, 'SELECT account_id FROM chat_state WHERE chat_id = ?', CHAT).account_id).toBe('A2')
  })

  test('a call that names another account than the one held is a 409 and stores nothing', () => {
    const w = world()
    w.call('push', push())
    const r = w.call('push', push({ account: { id: 'A2' }, messages: [msg()] }))
    expect(r.status).toBe(409)
    expect(stored(w)).toBe(1)
    expect(w.call('work', { account: { id: 'A2' } }).status).toBe(409)
    expect(w.call('status', { account: { id: 'A2' }, state: 'live' }).status).toBe(409)
  })

  test('paused: a push and events are a 423 with nothing stored, work says so, and resuming lets them through and asks the bridge to ask now', () => {
    const w = world()
    w.call('push', push())
    const before = stored(w)
    expect(w.chats.pauseBy(OWNER, CHAT, true, now)).toMatchObject({ paused: true, state: 'paused' })
    expect(w.nudges).toEqual([CHAT])
    const r = w.call('push', push({ messages: [msg()] }))
    expect(r.status).toBe(423)
    expect(w.call('events', { account: { id: 'A1' }, edits: [], deletions: [] }).status).toBe(423)
    expect(stored(w)).toBe(before)
    expect(w.call('work', { account: { id: 'A1' } }).body).toMatchObject({ paused: true, owed: [] })
    w.chats.pauseBy(OWNER, CHAT, false, now)
    expect(w.nudges).toEqual([CHAT, CHAT])
    expect(w.call('push', push({ messages: [msg()] })).status).toBe(200)
    expect(stored(w)).toBe(before + 1)
    expect(rows(w, 'SELECT action FROM chat_audit ORDER BY id').map((a) => a.action)).toEqual(['pause', 'resume'])
    // Pressing it again changes nothing and records nothing.
    w.chats.pauseBy(OWNER, CHAT, false, now)
    expect(rows(w, 'SELECT * FROM chat_audit')).toHaveLength(2)
  })

  test('only the person the chat listens as may pause it', () => {
    const w = world([ANA])
    expect(() => w.chats.pauseBy(ANA, CHAT, true, now)).toThrow('Only the person this chat listens as')
    expect(() => w.chats.pauseBy(OWNER, 'other', true, now)).toThrow('no such chat')
    expect(w.chats.cardsFor(ANA, now)).toEqual([])
    expect(w.chats.cardsFor(null, now)).toEqual([])
  })

  test('a chat nothing is sent for: work offers no send and an outcome names nothing owed', () => {
    const w = world()
    expect(w.call('work', { account: { id: 'A1' }, sends: true }).body).toEqual({ paused: false, owed: [] })
    const key = '0b6f0a9e-7c4d-4a53-9a1e-3f6f1d3b9c11'
    expect(w.call('outcomes', { account: { id: 'A1' }, outcomes: [{ kind: 'send', id: '1', key, ok: false, reason: 'GONE' }] }).body).toEqual({ settled: 0, unknown: 1 })
  })

  test('work with newest answers the newest message held per room, in the service’s order', () => {
    const w = world()
    w.call('push', push({ rooms: [room('C1'), room('C2')], messages: [msg({ id: 'a', at: '2026-01-05T10:00:00Z' }), msg({ id: 'b', at: '2026-01-05T11:00:00Z' }), msg({ roomId: 'C2', id: 'c', at: '2026-01-05T09:00:00Z' })] }))
    const r = w.call('work', { account: { id: 'A1' }, newest: true })
    expect(r.body.newest).toEqual({ C1: { id: 'b', at: '2026-01-05T11:00:00.000Z' }, C2: { id: 'c', at: '2026-01-05T09:00:00.000Z' } })
    expect(w.call('work', { account: { id: 'A1' } }).body.newest).toBeUndefined()
  })

  test('the card: waiting, then live, silent after five minutes, paused, and what the bridge says of itself', () => {
    const w = world()
    const card = () => w.chats.cardsFor(OWNER, now)[0]
    expect(card()).toMatchObject({ id: CHAT, name: 'Harbor Chat', state: 'waiting', rooms: 0, messages: 0, mayPause: true, checkedInAt: null, listensAs: { name: 'Tessa', address: OWNER } })
    w.call('work', { account: { id: 'A1' } })
    w.call('push', push({ messages: [msg(), msg()] }))
    expect(card()).toMatchObject({ state: 'live', rooms: 1, messages: 2, checkedInAt: now, paused: false })
    now += CHAT_SILENT_AFTER_MS + 1
    expect(card()).toMatchObject({ state: 'silent', since: now - CHAT_SILENT_AFTER_MS - 1 })
    w.call('work', { account: { id: 'A1' } })
    w.call('status', { account: { id: 'A1' }, state: 'signed-out', reason: 'SESSION_ENDED' })
    expect(card()).toMatchObject({ state: 'signed-out', reason: 'SESSION_ENDED' })
    w.call('status', { account: { id: 'A1' }, state: 'service-unreachable', since: new Date(now - 1000).toISOString() })
    expect(card()).toMatchObject({ state: 'service-unreachable', since: now - 1000, reason: null })
    w.call('status', { account: { id: 'A1' }, state: 'live' })
    w.chats.pauseBy(OWNER, CHAT, true, now)
    expect(card()).toMatchObject({ state: 'paused', paused: true })
    // The card holds numbers, never a message's words.
    expect(JSON.stringify(card())).not.toContain('hello')
  })

  test('the heartbeat is written at most once a minute', () => {
    let writes = 0
    const sql = memSql(() => writes++)
    const w = world([], { sql })
    w.call('work', { account: { id: 'A1' } })
    const after = writes
    now += 10_000
    w.call('work', { account: { id: 'A1' } })
    expect(writes).toBe(after)
    now += 60_000
    w.call('work', { account: { id: 'A1' } })
    expect(writes).toBeGreaterThan(after)
  })
})

describe('what of a connected chat reaches the rest of Meet', () => {
  test('the people on it find it in their lists and read it, nobody else does, and none can join a Private one or browse it', () => {
    const w = world([ANA])
    w.call('push', push())
    const c = one(w, 'SELECT id FROM conversations WHERE source = ?', CHAT).id
    const tessa = { via: 'access', email: OWNER } as const
    const ana = { via: 'access', email: ANA } as const
    const ben = { via: 'access', email: BEN } as const
    expect(w.ws.bootstrap(tessa, now).conversations.filter((x) => x.id === c).map((x) => x.kind)).toEqual(['connected'])
    expect(w.ws.history(tessa, c, null, now).messages).toHaveLength(1)
    expect(w.ws.history(ana, c, null, now).messages).toHaveLength(1)
    // Ben is on neither: a Private room does not exist for him, in his list, his Browse, his reads and his joins.
    expect(w.ws.bootstrap(ben, now).conversations.filter((x) => x.id === c)).toHaveLength(0)
    expect(w.ws.bootstrap(ben, now).browse).toEqual([])
    expect(() => w.ws.history(ben, c, null, now)).toThrow('no such conversation')
    expect(() => w.ws.joinChannel(ben, c, now)).toThrow()
    expect(w.ws.catchUp(ben, 0, now)).toMatchObject({ changes: [] })
  })
})

// The previous version of the space, over a store that now holds a connected chat: it must find no member in it, so it lists, reads and posts as before and shows nothing of it. The previous version's own statements
// are asked here (they are what its listing, its membership check and its change feed read); running its code is not possible in the same tree.
describe('the previous version over a store that holds a connected chat', () => {
  test('its listing, its membership check and its change feed find nothing of it', () => {
    const w = world([ANA])
    w.call('push', push({ messages: [msg(), msg()] }))
    const c = one(w, 'SELECT id FROM conversations WHERE source = ?', CHAT).id
    const owner = personId(w, OWNER) as string
    // The previous listing of a person's conversations (workspace.ts, `bootstrap`): members only, the Phone conversation left out.
    expect(rows(w, `SELECT c.* FROM conversations c JOIN conv_members m ON m.conv_id = c.id WHERE m.person_id = ? AND c.archived_at IS NULL AND c.kind != 'phone' ORDER BY c.id`, owner).map((r) => r.id)).not.toContain(c)
    // Its membership check, and the list of Open channels to browse.
    expect(rows(w, 'SELECT 1 FROM conv_members WHERE conv_id = ? AND person_id = ?', c, owner)).toHaveLength(0)
    expect(rows(w, `SELECT c.id FROM conversations c WHERE c.kind = 'channel' AND c.privacy = 'open' AND c.archived_at IS NULL`).map((r) => r.id)).not.toContain(c)
    // Its read of a change: the person it is limited to, the subject, the conversation's members, an Open channel's structure. None is true of a connected room's.
    for (const ch of rows(w, 'SELECT * FROM changes WHERE conv_id = ?', c)) {
      expect(ch.person_id).toBeNull()
      expect(ch.subject).toBeNull()
      expect(rows(w, 'SELECT 1 FROM conv_members WHERE conv_id = ?', c)).toHaveLength(0)
    }
    expect(one(w, 'SELECT privacy FROM conversations WHERE id = ?', c).privacy).toBe('private')
  })
})

describe('a store made before this version', () => {
  const oldStorage = (): Sql => {
    const db = new Database(':memory:')
    const sql: Sql = {
      all: <T>(q: string, ...params: unknown[]) => db.query(q).all(...(params as never[])) as T[],
      run: (q: string, ...params: unknown[]) => {
        db.query(q).run(...(params as never[]))
      },
    }
    for (const stmt of WS_SCHEMA) sql.run(stmt)
    return sql
  }
  const counts = (sql: Sql, tables: string[]) => Object.fromEntries(tables.map((t) => [t, (sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)[0] as { n: number }).n]))
  const dump = (sql: Sql, table: string) => JSON.stringify(sql.all(`SELECT * FROM ${table} ORDER BY 1`))

  test('opens with the new tables, columns and indexes, keeps every row as it was, and a second start changes nothing', () => {
    const sql = oldStorage()
    sql.run(`INSERT INTO people (id, email, name, kind, status, created_at) VALUES ('p1', ?, 'Tessa', 'teammate', 'active', 1)`, OWNER)
    sql.run(`INSERT INTO conversations (kind, name, privacy, created_at) VALUES ('channel', 'Acme', 'private', 1)`)
    sql.run(`INSERT INTO conv_members (conv_id, person_id, added_at) VALUES (1, 'p1', 1)`)
    sql.run(`INSERT INTO messages (conv_id, person_id, text, at) VALUES (1, 'p1', 'kept', 1)`)
    const tables = ['people', 'conversations', 'conv_members', 'messages', 'changes']
    const before = counts(sql, tables)
    const wasMessages = dump(sql, 'messages')
    const wasConvs = dump(sql, 'conversations')

    const ws = new WorkspaceCore(sql, () => installWith())
    const after = counts(sql, tables)
    expect(after).toEqual(before)
    new WorkspaceCore(sql, () => installWith())
    expect(counts(sql, tables)).toEqual(after)
    const cols = (t: string) => new Set(sql.all<{ name: string }>(`PRAGMA table_info(${t})`).map((c) => c.name))
    for (const c of ['source', 'room_id', 'room_kind', 'link', 'left_at', 'service_private']) expect(cols('conversations').has(c)).toBe(true)
    for (const c of ['ext_id', 'author_id', 'author_name', 'author_kind', 'author_external', 'reply_to', 'thread_ext', 'also_in_room', 'deleted_at', 'history', 'send_key', 'send_state', 'pressed_by']) expect(cols('messages').has(c)).toBe(true)
    const names = new Set(sql.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((t) => t.name))
    for (const t of ['chat_state', 'chat_members', 'chat_drafts', 'chat_sends', 'chat_audit']) expect(names.has(t)).toBe(true)
    // The rows are as they were, the new columns null or zero.
    expect(sql.all(`SELECT text, ext_id, author_external, history FROM messages`)).toEqual([{ text: 'kept', ext_id: null, author_external: 0, history: 0 }])
    expect(dump(sql, 'messages').startsWith('[{"id":1,"conv_id":1,"person_id":"p1","text":"kept"')).toBe(true)
    expect(wasMessages).not.toBe('')
    expect(wasConvs).not.toBe('')
    // Meet still answers as it did (the person's arrival makes the Phone conversation, as it always has).
    expect(ws.bootstrap({ via: 'access', email: OWNER }, T0).conversations.map((c) => c.kind)).toContain('channel')
  })
})

describe('what was shared as a channel is not shared on when the room is something else', () => {
  test('a channel opened to the team and joined, then pushed again as a group chat, is Private, nobody else is in it, and its words are found by nobody else', () => {
    const w = world([ANA])
    w.call('push', push({ messages: [msg({ text: 'before' })] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    const tessa = { via: 'access', email: OWNER } as const
    const ben = { via: 'access', email: BEN } as const
    w.ws.setPrivacy(tessa, c1, 'open', now)
    w.ws.joinChannel(ben, c1, now)
    expect(w.ws.search(ben, 'before', null, null, now).hits).toHaveLength(1)
    w.call('push', push({ rooms: [room('C1', { kind: 'group', name: 'Rosa, Pat' })], messages: [msg({ id: 'm-secret', text: 'secret group words' })] }))
    expect(one(w, 'SELECT privacy FROM conversations WHERE id = ?', c1).privacy).toBe('private')
    expect(members(w, c1)).toEqual([personId(w, OWNER)])
    expect(w.ws.bootstrap(ben, now).conversations.filter((x) => x.id === c1)).toHaveLength(0)
    expect(w.ws.bootstrap(ben, now).browse).toEqual([])
    expect(w.ws.search(ben, 'secret', null, null, now).hits).toEqual([])
    expect(w.ws.search(ben, 'before', null, null, now).hits).toEqual([])
    expect(() => w.ws.history(ben, c1, null, now)).toThrow('no such conversation')
    expect(w.ws.search(tessa, 'secret', null, null, now).hits).toHaveLength(1)
    // The teammates' pages are told it is no longer open and that they are out of it.
    expect(rows(w, `SELECT data FROM changes WHERE kind = 'structure' AND data LIKE '%privacy%'`).length).toBeGreaterThanOrEqual(2)
  })
})

describe('a chat that is taken out of the declaration, or switched off', () => {
  test('keeps no room listed, in Browse, joinable or searchable, and has them back when it is declared again', () => {
    const w = world([ANA])
    w.call('push', push({ messages: [msg({ text: 'harbour lights' })] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    const tessa = { via: 'access', email: OWNER } as const
    const ben = { via: 'access', email: BEN } as const
    w.ws.setPrivacy(tessa, c1, 'open', now)
    const switchTo = (on: boolean) => (w as unknown as { switchTo(on: boolean): void }).switchTo(on)
    expect(w.ws.bootstrap(ben, now).browse.map((b) => b.id)).toEqual([c1])
    switchTo(false)
    w.chats.syncPeople(now)
    for (const who of [tessa, ben]) {
      expect(w.ws.bootstrap(who, now).conversations.filter((x) => x.id === c1)).toHaveLength(0)
      expect(w.ws.search(who, 'harbour', null, null, now).hits).toEqual([])
    }
    expect(w.ws.bootstrap(ben, now).browse).toEqual([])
    expect(() => w.ws.joinChannel(ben, c1, now)).toThrow()
    switchTo(true)
    w.chats.syncPeople(now)
    expect(w.ws.bootstrap(tessa, now).conversations.filter((x) => x.id === c1)).toHaveLength(1)
    expect(w.ws.search(tessa, 'harbour', null, null, now).hits).toHaveLength(1)
  })
})

describe('leaving an Open channel of a chat', () => {
  test('a teammate who joined leaves it; a person the company list puts on it, and a direct message, cannot be left', () => {
    const w = world([ANA])
    w.call('push', push({ rooms: [room('C1'), room('D1', { kind: 'direct', name: 'Rosa' })], messages: [] }))
    const c1 = one(w, `SELECT id FROM conversations WHERE room_id = 'C1'`).id
    const d1 = one(w, `SELECT id FROM conversations WHERE room_id = 'D1'`).id
    const tessa = { via: 'access', email: OWNER } as const
    const ana = { via: 'access', email: ANA } as const
    const ben = { via: 'access', email: BEN } as const
    w.ws.setPrivacy(tessa, c1, 'open', now)
    w.ws.joinChannel(ben, c1, now)
    expect(members(w, c1)).toHaveLength(3)
    w.ws.leaveChannel(ben, c1, now)
    expect(members(w, c1)).toHaveLength(2)
    // He may come back, being Open.
    w.ws.joinChannel(ben, c1, now)
    expect(members(w, c1)).toHaveLength(3)
    expect(() => w.ws.leaveChannel(ana, c1, now)).toThrow('stay on it')
    expect(() => w.ws.leaveChannel(tessa, d1, now)).toThrow('cannot be left')
  })
})
