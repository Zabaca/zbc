// The wire a connected chat's bridge and meet share (src/chat-wire.ts): every size bounded, every shape checked, a wrong shape refused with the field named, a name mended and not refused.
import { describe, expect, test } from 'bun:test'
import { CHAT_BODY_MAX } from '@space/workspace'
import { CHAT_LIMITS, CHAT_SEND_MAX, parseEvents, parseOutcomes, parsePush, parseStatus, parseWorkRequest } from '../src/chat-wire'

const room = { id: 'C1', kind: 'channel' as const, name: 'general' }
const author = { id: 'U1', name: 'Rosa', kind: 'person' as const }
const msg = (over: Record<string, unknown> = {}) => ({ roomId: 'C1', id: 'm1', at: '2026-01-05T17:03:09Z', author, text: 'hello', ...over })
const push = (over: Record<string, unknown> = {}) => ({ account: { id: 'A1' }, history: false, rooms: [room], messages: [msg()], ...over })

describe('push', () => {
  test('a well-formed push parses, keeps what it knows and drops what it does not', () => {
    const p = parsePush(push({ extra: 1, rooms: [{ ...room, private: true, link: 'https://chat.example/c/C1', members: [{ id: 'U2', name: 'Lee', other: 1 }], whatever: 2 }] }))
    expect(p.ok).toBe(true)
    if (!p.ok) return
    expect(p.value).toEqual({
      account: { id: 'A1' },
      history: false,
      rooms: [{ ...room, private: true, link: 'https://chat.example/c/C1', members: [{ id: 'U2', name: 'Lee' }] }],
      messages: [msg()],
    })
  })

  test('history must say which it is', () => {
    const { history: _h, ...rest } = push()
    expect(parsePush(rest)).toEqual({ ok: false, error: expect.stringContaining('history') })
  })

  test('a message of a room the push did not describe is refused, naming it', () => {
    const p = parsePush(push({ messages: [msg({ roomId: 'C9' })] }))
    expect(p).toEqual({ ok: false, error: expect.stringContaining('messages[0].roomId') })
  })

  test('the limits: 200 rooms and 500 messages pass, one more of either is refused', () => {
    const rooms = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `C${i}`, kind: 'channel', name: `r${i}` }))
    const messages = (n: number) => Array.from({ length: n }, (_, i) => msg({ id: `m${i}` }))
    expect(parsePush(push({ rooms: rooms(CHAT_LIMITS.roomsPerPush), messages: [] })).ok).toBe(true)
    expect(parsePush(push({ rooms: rooms(CHAT_LIMITS.roomsPerPush + 1), messages: [] }))).toEqual({ ok: false, error: expect.stringContaining('rooms: at most 200') })
    expect(parsePush(push({ messages: messages(CHAT_LIMITS.messagesPerPush) })).ok).toBe(true)
    expect(parsePush(push({ messages: messages(CHAT_LIMITS.messagesPerPush + 1) }))).toEqual({ ok: false, error: expect.stringContaining('messages: at most 500') })
  })

  test('text is at most 40,000 characters, and what breaks a line or turns a reader’s text round is removed', () => {
    expect(parsePush(push({ messages: [msg({ text: 'a'.repeat(CHAT_LIMITS.text) })] })).ok).toBe(true)
    expect(parsePush(push({ messages: [msg({ text: 'a'.repeat(CHAT_LIMITS.text + 1) })] }))).toEqual({ ok: false, error: expect.stringContaining('messages[0].text') })
    const p = parsePush(push({ messages: [msg({ text: 'one\ntwo\tx\u0000y‮z' })] }))
    expect(p.ok && p.value.messages[0]?.text).toBe('one\ntwo\txyz')
  })

  test('an id has letters, digits and . _ = ~ - only, never a colon, never empty or past 100', () => {
    for (const bad of ['', 'a:b', 'a b', 'x'.repeat(101), 'é']) expect(parsePush(push({ account: { id: bad } })).ok).toBe(false)
    expect(parsePush(push({ account: { id: 'x'.repeat(100) } })).ok).toBe(true)
    expect(parsePush(push({ messages: [msg({ id: 'a:b' })] }))).toEqual({ ok: false, error: expect.stringContaining('messages[0].id') })
  })

  test('a time has a zone', () => {
    expect(parsePush(push({ messages: [msg({ at: '2026-01-05T17:03:09' })] }))).toEqual({ ok: false, error: expect.stringContaining('messages[0].at') })
    expect(parsePush(push({ messages: [msg({ at: '2026-01-05T17:03:09+02:00' })] })).ok).toBe(true)
  })

  test('a name is mended, never refused: control characters become spaces, white space collapses, it is cut at 200', () => {
    const p = parsePush(push({ rooms: [{ ...room, name: `  a\u0000b \u0001\u0002  c${'x'.repeat(300)}` }], messages: [msg({ author: { ...author, name: 'Ro\nsa' } })] }))
    expect(p.ok).toBe(true)
    if (!p.ok) return
    expect(p.value.rooms[0]?.name.length).toBe(CHAT_LIMITS.name)
    expect(p.value.rooms[0]?.name.startsWith('a b c')).toBe(true)
    expect(p.value.messages[0]?.author.name).toBe('Ro sa')
    expect(parsePush(push({ rooms: [{ ...room, name: 7 }] }))).toEqual({ ok: false, error: expect.stringContaining('rooms[0].name') })
  })

  test('a room link is https only; a kind, an author kind and a boolean are checked', () => {
    expect(parsePush(push({ rooms: [{ ...room, link: 'http://chat.example/c' }] }))).toEqual({ ok: false, error: expect.stringContaining('rooms[0].link') })
    expect(parsePush(push({ rooms: [{ ...room, link: 'javascript:alert(1)' }] })).ok).toBe(false)
    expect(parsePush(push({ rooms: [{ ...room, kind: 'dm' }] }))).toEqual({ ok: false, error: expect.stringContaining('rooms[0].kind') })
    expect(parsePush(push({ messages: [msg({ author: { ...author, kind: 'robot' } })] }))).toEqual({ ok: false, error: expect.stringContaining('messages[0].author.kind') })
    expect(parsePush(push({ rooms: [{ ...room, private: 'yes' }] }))).toEqual({ ok: false, error: expect.stringContaining('rooms[0].private') })
  })

  test('threads, a reply shown in the room, edits and a file label come through', () => {
    const p = parsePush(push({ messages: [msg({ threadOf: 'm0', alsoInRoom: true, editedAt: '2026-01-05T18:00:00Z', file: { kind: 'photo', name: 'a.png', url: 'https://x' } })] }))
    expect(p.ok && p.value.messages[0]).toEqual(msg({ threadOf: 'm0', alsoInRoom: true, editedAt: '2026-01-05T18:00:00Z', file: { kind: 'photo', name: 'a.png' } }))
  })

  test('not an object, or not JSON-shaped, is refused whole', () => {
    for (const v of [null, 3, 'x', [], undefined]) expect(parsePush(v).ok).toBe(false)
  })
})

describe('events', () => {
  const ev = { account: { id: 'A1' }, edits: [{ roomId: 'C1', id: 'm1', text: 'fixed', at: '2026-01-05T17:05:00Z' }], deletions: [{ roomId: 'C1', ids: ['m2', 'm3'], at: '2026-01-05T17:06:00Z' }] }
  test('edits and deletions parse; a deletion names 1 to 100 ids', () => {
    expect(parseEvents(ev)).toEqual({ ok: true, value: ev })
    expect(parseEvents({ ...ev, deletions: [{ roomId: 'C1', ids: [], at: ev.deletions[0]?.at }] }).ok).toBe(false)
    expect(parseEvents({ ...ev, deletions: [{ roomId: 'C1', ids: Array.from({ length: 101 }, (_, i) => `m${i}`), at: ev.deletions[0]?.at }] }).ok).toBe(false)
  })
  test('rooms that changed may ride along', () => {
    expect(parseEvents({ ...ev, rooms: [room] })).toEqual({ ok: true, value: { ...ev, rooms: [room] } })
  })
  test('at most 500 of each', () => {
    const many = Array.from({ length: CHAT_LIMITS.eventsPerCall + 1 }, () => ev.edits[0])
    expect(parseEvents({ ...ev, edits: many })).toEqual({ ok: false, error: expect.stringContaining('edits: at most 500') })
  })
})

describe('work, outcomes and status', () => {
  test('a work request names the account and two optional flags', () => {
    expect(parseWorkRequest({ account: { id: 'A1' }, sends: true, newest: true, other: 1 })).toEqual({ ok: true, value: { account: { id: 'A1' }, sends: true, newest: true } })
    expect(parseWorkRequest({ account: { id: 'A1' }, sends: 'yes' })).toEqual({ ok: false, error: expect.stringContaining('sends') })
  })

  const key = '0b6f0a9e-7c4d-4a53-9a1e-3f6f1d3b9c11'
  test('an outcome of a send is a success with the service’s id and time, or a failure with a short code', () => {
    const ok = { kind: 'send', id: '12', key, ok: true, messageId: 'm9', at: '2026-01-05T17:03:09Z' }
    const no = { kind: 'send', id: '13', key, ok: false, reason: 'NOT_IN_ROOM' }
    const parsed = parseOutcomes({ account: { id: 'A1' }, outcomes: [ok, no] })
    expect(parsed.ok && JSON.parse(JSON.stringify(parsed.value))).toEqual({ account: { id: 'A1' }, outcomes: [ok, no] })
    expect(parseOutcomes({ account: { id: 'A1' }, outcomes: [{ ...no, reason: 'you said: <script>' }] }).ok).toBe(false)
    expect(parseOutcomes({ account: { id: 'A1' }, outcomes: [{ ...no, key: 'nope' }] }).ok).toBe(false)
    expect(parseOutcomes({ account: { id: 'A1' }, outcomes: Array.from({ length: 101 }, () => no) }).ok).toBe(false)
  })

  test('a status is one of four states; the service being unreachable names since', () => {
    expect(parseStatus({ account: { id: 'A1' }, state: 'live' })).toEqual({ ok: true, value: { account: { id: 'A1' }, state: 'live' } })
    expect(parseStatus({ account: { id: 'A1' }, state: 'service-unreachable' })).toEqual({ ok: false, error: expect.stringContaining('since') })
    expect(parseStatus({ account: { id: 'A1' }, state: 'service-unreachable', since: '2026-01-05T17:03:09Z', reason: 'TIMEOUT' }).ok).toBe(true)
    expect(parseStatus({ account: { id: 'A1' }, state: 'asleep' }).ok).toBe(false)
    expect(parseStatus({ account: { id: 'A1' }, state: 'signed-out', reason: 'x'.repeat(121) }).ok).toBe(false)
  })

  test('the largest send is 4,000 characters', () => {
    expect(CHAT_SEND_MAX).toBe(4000)
  })
})

describe('the byte cap is the bound', () => {
  test('the wire states the door’s own byte cap, and the counts of one call are only maxima under it', () => {
    expect(CHAT_LIMITS.body).toBe(CHAT_BODY_MAX)
    // 500 messages of 40,000 characters is the counts' own largest push, and it is far over the bytes: the cap is what a body must be under.
    expect(CHAT_LIMITS.messagesPerPush * CHAT_LIMITS.text).toBeGreaterThan(CHAT_LIMITS.body)
  })
})
