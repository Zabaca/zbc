import { describe, expect, test } from 'bun:test'
import { parseEvents, parsePush } from '../../inbox/src/telegram/wire'
import { LoginEndedError } from '../src/port'
import { Permanent, Retryable } from '../src/space'
import type { Change, Changes } from '../src/sync-port'
import { ACCOUNT, chat, everythingSeen, fakeSpace, fakeTelegram, msg, NOW, POS, SERVICE, until } from './fakes'
import { type Run, start } from './run'

/**
 * The bridge's work (src/sync.ts) at its two adapters: a fake Telegram (dialogs, histories, the account's difference, live updates, a gap too long, an ended login) and a fake space
 * (storing, refusing, timing out). The service-chat tests feed Telegram's own service chat through every path and assert the space never sees a byte of it.
 */

const LOGIN_CODE = 'Login code: 48213. Do not give this code to anyone, even if they say they are from Telegram!'

const live = (r: Run) => until(() => r.log.includes('live'), 'the bridge going live')
const message = (id: number, chatId = '2001', over: Partial<Parameters<typeof msg>[2]> = {}) => msg(chatId, id, over)
/** A live update that follows on from the one before it: one position taken. */
const change = (m: ReturnType<typeof msg>, pts: number | null, date = 1_794_000_100): Change => ({ type: 'message', message: m, pts, ptsCount: 1, date })
const editChange = (edit: { chatId: string; id: number; text: string; at: string }, pts: number, date = 1_794_000_101): Change => ({ type: 'edit', edit, pts, ptsCount: 1, date })
const deleteChange = (deletion: { chatId?: string; ids: number[]; at: string }, pts: number, date = 1_794_000_102): Change => ({ type: 'delete', deletion, pts, ptsCount: 1, date })
const ptsChange = (pts: number, date = 1_794_000_101): Change => ({ type: 'pts', pts, ptsCount: 1, date })

describe('the first fill', () => {
  test('reads the last 30 days of every one-to-one chat, files them as a mirror, and stores the position taken before the reading', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat('2001', 'Dana', { top: 3, read: 2 }), chat('2002', 'Eli', { top: 9, archived: true, read: 9 })]
    t.state.history.set('2001', [message(1), message(2), message(3)])
    t.state.history.set('2002', [message(9, '2002')])
    const r = start(t, s)
    await live(r)
    expect(s.pushes).toHaveLength(1)
    const [push] = s.pushes
    expect(push?.mirror).toBe(true)
    expect(push?.account).toEqual({ id: ACCOUNT })
    expect(push?.messages.map((m) => `${m.chatId}:${m.id}`)).toEqual(['2001:1', '2001:2', '2001:3', '2002:9'])
    expect(push?.chats.map((c) => [c.id, c.kind, c.archived, c.readInboxMaxId])).toEqual([
      ['2001', 'user', false, 2],
      ['2002', 'user', true, 9],
    ])
    // The position is the one taken before the chats were read, and it rode in the last call.
    expect(push?.position).toEqual(POS)
    expect(s.store.position).toEqual(POS)
    expect(t.asked.indexOf('state')).toBeLessThan(t.asked.findIndex((a) => a.startsWith('history')))
    expect(s.statuses.map((x) => x.state)).toEqual(['catching-up', 'live'])
    expect(r.log.some((l) => l.includes('first fill: 2 chat(s), 4 message(s) read, 4 stored'))).toBe(true)
    await r.stop()
  })

  test('a chat whose newest message is older than 30 days is not read, and a message older than that is not pushed', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    const old = new Date(NOW - 40 * 86_400_000).toISOString()
    t.state.chats = [chat('2001', 'Dana', { top: 3, topAt: new Date(NOW - 86_400_000).toISOString() }), chat('2003', 'Old friend', { top: 5, topAt: old })]
    t.state.history.set('2001', [message(1, '2001', { at: old }), message(3)])
    t.state.history.set('2003', [message(5, '2003', { at: old })])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history')).map((a) => a.split(' ')[1])).toEqual(['2001'])
    expect(s.pushes[0]?.messages.map((m) => m.id)).toEqual([3])
    await r.stop()
  })

  test('a fill is pushed in pages under the space’s bound, and the position rides in the last page alone', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat('2001', 'Dana', { top: 450 })]
    t.state.history.set('2001', Array.from({ length: 450 }, (_, i) => message(i + 1)))
    const r = start(t, s, { batchMessages: 200 })
    await live(r)
    expect(s.pushes.map((p) => p.messages.length)).toEqual([200, 200, 50])
    expect(s.pushes.map((p) => p.position !== undefined)).toEqual([false, false, true])
    expect(s.pushes.every((p) => p.chats.length === 1)).toBe(true)
    await r.stop()
  })

  test('with nothing to read the position is still stored, so the next start catches up and does not fill again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    const r = start(t, s)
    await live(r)
    expect(s.pushes).toHaveLength(1)
    expect(s.pushes[0]).toMatchObject({ messages: [], chats: [], position: POS })
    await r.stop()
  })

  test('a bot is carried as a bot, and a chat the dialog list cannot describe is left out', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat('5001', 'Weather Bot', { top: 1, bot: true }), chat('-100', 'The group', { top: 1, kind: 'other' })]
    t.state.history.set('5001', [message(1, '5001')])
    t.state.history.set('-100', [message(1, '-100', { kind: 'other' })])
    const r = start(t, s)
    await live(r)
    expect(s.pushes[0]?.chats.map((c) => [c.id, c.kind])).toEqual([['5001', 'bot']])
    expect(s.pushes[0]?.messages.map((m) => m.chatId)).toEqual(['5001'])
    await r.stop()
  })
})

describe('Telegram’s service chat never leaves the bridge (the login-code exclusion)', () => {
  const service = (id: number, over: Partial<ReturnType<typeof msg>> = {}) => msg(SERVICE, id, { text: LOGIN_CODE, ...over })

  test('in the first fill, even when the dialog list and the history both hand it over', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat(SERVICE, 'Telegram', { top: 1 }), chat('2001', 'Dana', { top: 1 })]
    t.state.history.set(SERVICE, [service(1)])
    t.state.history.set('2001', [message(1)])
    const r = start(t, s)
    await live(r)
    expect(everythingSeen(s)).not.toContain('48213')
    expect(everythingSeen(s)).not.toContain('Login code')
    expect(everythingSeen(s)).not.toContain(`"${SERVICE}"`)
    expect(s.pushes[0]?.messages.map((m) => m.chatId)).toEqual(['2001'])
    await r.stop()
  })

  test('in a catch-up (new messages, edits and deletions in the difference)', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat(SERVICE, 'Telegram'), chat('2001', 'Dana')]
    t.state.differences = [
      {
        kind: 'changes',
        messages: [service(7), message(8)],
        edits: [{ chatId: SERVICE, id: 7, text: LOGIN_CODE, at: new Date(NOW).toISOString() }, { chatId: '2001', id: 8, text: 'edited', at: new Date(NOW).toISOString() }],
        deletions: [{ chatId: SERVICE, ids: [6], at: new Date(NOW).toISOString() }],
        next: { ...POS, pts: 110 },
      },
    ]
    const r = start(t, s)
    await live(r)
    expect(everythingSeen(s)).not.toContain('48213')
    expect(everythingSeen(s)).not.toContain(`"${SERVICE}"`)
    expect(s.pushes[0]?.messages.map((m) => `${m.chatId}:${m.id}`)).toEqual(['2001:8'])
    expect(s.eventCalls[0]?.edits.map((e) => e.chatId)).toEqual(['2001'])
    expect(s.eventCalls[0]?.deletions).toEqual([])
    await r.stop()
  })

  test('in a read-through after a gap that was too long', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, newest: { '2001': 1 } })
    t.state.chats = [chat(SERVICE, 'Telegram', { top: 5 }), chat('2001', 'Dana', { top: 4 })]
    t.state.history.set(SERVICE, [service(5)])
    t.state.history.set('2001', [message(2), message(4)])
    t.state.differences = [{ kind: 'too-long', messages: [], edits: [], deletions: [] }]
    const r = start(t, s)
    await live(r)
    expect(everythingSeen(s)).not.toContain('48213')
    expect(everythingSeen(s)).not.toContain(`"${SERVICE}"`)
    expect(t.asked.some((a) => a.startsWith(`history ${SERVICE}`))).toBe(false)
    await r.stop()
  })

  test('as a live update, whether a message, an edit or a deletion', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(change(service(20), 101))
    t.deliver(editChange({ chatId: SERVICE, id: 20, text: LOGIN_CODE, at: new Date(NOW).toISOString() }, 102))
    t.deliver(deleteChange({ chatId: SERVICE, ids: [20], at: new Date(NOW).toISOString() }, 103))
    t.deliver(change(message(21), 104))
    await until(() => s.pushes.some((p) => p.messages.some((m) => m.id === 21)), 'the real message')
    expect(everythingSeen(s)).not.toContain('48213')
    expect(everythingSeen(s)).not.toContain(`"${SERVICE}"`)
    await r.stop()
  })

  test('Saved Messages, the chat the owner has with themselves, is held to the same rule', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat(ACCOUNT, 'the owner', { top: 1 }), chat('2001', 'Dana', { top: 1 })]
    t.state.history.set(ACCOUNT, [msg(ACCOUNT, 1, { text: 'a note to myself, with a password in it', out: true })])
    t.state.history.set('2001', [message(1)])
    const r = start(t, s)
    await live(r)
    expect(everythingSeen(s)).not.toContain('a note to myself')
    await r.stop()
  })

  test('the filter is above the space port: it holds for every path with a fake that only records, not by luck of what Telegram returned', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    // Telegram hands over ONLY the service chat, on every path.
    t.state.chats = [chat(SERVICE, 'Telegram', { top: 1 })]
    t.state.history.set(SERVICE, [service(1)])
    const r = start(t, s)
    await live(r)
    t.deliver(change(service(2), 101))
    await until(() => t.asked.length > 0)
    await new Promise((res) => setTimeout(res, 20))
    expect(s.pushes.flatMap((p) => p.messages)).toEqual([])
    expect(everythingSeen(s)).not.toContain('Login code')
    await r.stop()
  })
})

describe('catching up after a gap', () => {
  test('asks Telegram for the difference since the stored position, pushes it, and moves the position with the batch', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { muted: true })]
    t.state.differences = [
      {
        kind: 'changes',
        messages: [message(8), message(9, '2001', { out: true })],
        edits: [{ chatId: '2001', id: 4, text: 'fixed', at: new Date(NOW).toISOString() }],
        deletions: [{ ids: [3], at: new Date(NOW).toISOString() }],
        next: { ...POS, pts: 120 },
      },
    ]
    const r = start(t, s)
    await live(r)
    expect(t.asked).toContain('changes pts=100')
    // Live messages, not a mirror: they arrive unread. Edits and deletions in a call of their own, which carries the position because it is last.
    expect(s.pushes[0]).toMatchObject({ messages: [{ id: 8 }, { id: 9, out: true }] })
    expect(s.pushes[0]?.mirror).toBeUndefined()
    // A catch-up is not live: what it brings never rings, whatever its age.
    expect(s.pushes[0]?.live).toBeUndefined()
    expect(s.pushes[0]?.position).toBeUndefined()
    expect(s.pushes[0]?.chats[0]?.muted).toBe(true)
    expect(s.eventCalls[0]).toMatchObject({ edits: [{ id: 4, text: 'fixed' }], deletions: [{ ids: [3] }], position: { pts: 120 } })
    expect(s.store.position?.pts).toBe(120)
    // No fill happened.
    expect(s.pushes.every((p) => p.mirror !== true)).toBe(true)
    await r.stop()
  })

  test('a long gap comes in slices, each stored before the next is asked for', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    t.state.differences = [
      { kind: 'slice', messages: [message(8)], edits: [], deletions: [], next: { ...POS, pts: 110 } },
      { kind: 'changes', messages: [message(9)], edits: [], deletions: [], next: { ...POS, pts: 120 } },
    ]
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('changes'))).toEqual(['changes pts=100', 'changes pts=110'])
    expect(s.pushes.map((p) => p.position?.pts)).toEqual([110, 120])
    await r.stop()
  })

  test('nothing since the position is nothing pushed, and the bridge is live', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    expect(s.pushes).toEqual([])
    expect(s.statuses.map((x) => x.state)).toEqual(['catching-up', 'live'])
    await r.stop()
  })

  test('a gap too long to ask for is a read-through: only the chats with something newer than the space holds, from that message on, as a mirror, with the position taken first', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, newest: { '2001': 3, '2002': 7 } })
    t.state.position = { ...POS, pts: 500 }
    t.state.chats = [chat('2001', 'Dana', { top: 5, read: 4 }), chat('2002', 'Eli', { top: 7 }), chat('2004', 'New person', { top: 2 })]
    t.state.history.set('2001', [message(3), message(4), message(5)])
    t.state.history.set('2004', [message(1, '2004'), message(2, '2004')])
    t.state.differences = [{ kind: 'too-long', messages: [], edits: [], deletions: [] }]
    const r = start(t, s)
    await live(r)
    const asked = t.asked.filter((a) => a.startsWith('history'))
    expect(asked).toEqual(['history 2001 min=3', 'history 2004 min=0'])
    expect(s.pushes[0]?.mirror).toBe(true)
    expect(s.pushes[0]?.messages.map((m) => `${m.chatId}:${m.id}`)).toEqual(['2001:4', '2001:5', '2004:1', '2004:2'])
    expect(s.pushes[0]?.chats.find((c) => c.id === '2001')?.readInboxMaxId).toBe(4)
    expect(s.store.position?.pts).toBe(500)
    expect(s.calls.find((c) => c.call === 'work' && (c.body as { newest?: boolean }).newest)).toBeDefined()
    await r.stop()
  })

  test('Telegram refusing the stored position is a read-through too, and any other failure ends the run', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, newest: { '2001': 1 } })
    t.state.chats = [chat('2001', 'Dana', { top: 2 })]
    t.state.history.set('2001', [message(2)])
    t.state.differences = [new Error('PERSISTENT_TIMESTAMP_INVALID')]
    const r = start(t, s)
    await live(r)
    expect(s.pushes[0]?.mirror).toBe(true)
    await r.stop()

    const t2 = fakeTelegram()
    t2.state.differences = [new Error('FLOOD_WAIT_30')]
    const r2 = start(t2, fakeSpace({ position: POS }))
    await expect(r2.done).rejects.toThrow('FLOOD_WAIT_30')
  })

  test('an ended login while catching up ends the run as an ended login', async () => {
    const t = fakeTelegram()
    t.state.differences = [new LoginEndedError('AUTH_KEY_UNREGISTERED') as never]
    const r = start(t, fakeSpace({ position: POS }))
    await expect(r.done).rejects.toBeInstanceOf(LoginEndedError)
  })
})

describe('live', () => {
  test('a message is pushed within one drain, unread, with the position after it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(change(message(30), 101))
    await until(() => s.pushes.length === 1, 'the push')
    expect(s.pushes[0]).toMatchObject({ messages: [{ chatId: '2001', id: 30, out: false }], position: { pts: 101, qts: POS.qts, seq: POS.seq } })
    expect(s.pushes[0]?.mirror).toBeUndefined()
    // Marked live: the only kind of push that can ring (a fill, a read-through and a catch-up are not).
    expect(s.pushes[0]?.live).toBe(true)
    await r.stop()
  })

  test('a chat muted in Telegram after the bridge listed its chats is pushed as muted: the dialog list is read again once it is a minute old', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s, { chatCacheMaxMs: 1 })
    await live(r)
    t.state.chats = [chat('2001', 'Dana', { muted: true })]
    t.deliver(change(message(30), 101))
    await until(() => s.pushes.length === 1, 'the push')
    expect(s.pushes[0]?.chats[0]?.muted).toBe(true)
    await r.stop()
  })

  test('a message of the owner’s own never needs a mute, so it does not read the dialog list', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s, { chatCacheMaxMs: 1 })
    await live(r)
    const before = t.asked.filter((a) => a === 'chats').length
    t.deliver(change(message(31, '2001', { out: true }), 101))
    await until(() => s.pushes.length === 1, 'the push')
    // The chat is not in the list held, so the push reads it once to name the chat; the mute check itself added nothing for a message of the owner's own.
    expect(t.asked.filter((a) => a === 'chats').length - before).toBeLessThanOrEqual(1)
    await r.stop()
  })

  test('updates that come together go in one batch, in order, and an edit and a deletion go in the call of their own', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(change(message(31), 101))
    t.deliver(change(message(32, '2001', { out: true }), 102))
    t.deliver(editChange({ chatId: '2001', id: 31, text: 'fixed', at: new Date(NOW).toISOString() }, 103, 1_794_000_110))
    t.deliver(deleteChange({ ids: [31], at: new Date(NOW).toISOString() }, 104, 1_794_000_111))
    await until(() => s.eventCalls.length === 1, 'the events')
    expect(s.pushes).toHaveLength(1)
    expect(s.pushes[0]?.messages.map((m) => m.id)).toEqual([31, 32])
    expect(s.eventCalls[0]).toMatchObject({ edits: [{ id: 31 }], deletions: [{ ids: [31] }], position: { pts: 104 } })
    expect(s.store.position?.pts).toBe(104)
    await r.stop()
  })

  test('an update of the account that holds no message the bridge carries (a group message, a read mark) only moves the position, behind the messages before it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(ptsChange(101))
    await until(() => s.pushes.length === 1, 'the position-only push')
    expect(s.pushes[0]).toMatchObject({ messages: [], chats: [], position: { pts: 101 } })
    await r.stop()
  })

  test('the position never moves back: an update with an older pts than the stored one moves nothing', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(change(message(40), 90))
    await until(() => s.pushes.length === 1)
    expect(s.pushes[0]?.position).toBeUndefined()
    expect(s.store.position).toEqual(POS)
    await r.stop()
  })

  test('a message of a chat the dialog list has not got is filed from the person the update carried', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    const stranger = { ...message(50, '3001'), person: { id: '3001', name: 'Stranger', bot: false } }
    t.deliver(change(stranger, 101))
    await until(() => s.pushes.length === 1)
    expect(s.pushes[0]?.chats).toEqual([{ id: '3001', kind: 'user', person: { id: '3001', name: 'Stranger', bot: false }, muted: false }])
    expect(s.pushes[0]?.position?.pts).toBe(101)
    await r.stop()
  })

  test('a short message from a chat the bridge has not listed, with no person, is found by reading the dialog list again at once, and then filed with its position', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    // A new person writes for the first time: the list read at startup does not have them, the list now does, and the update (a short message) names nobody.
    t.state.chats = [chat('3001', 'New person')]
    t.deliver(change(message(50, '3001'), 101))
    await until(() => s.pushes.length === 1)
    expect(s.pushes[0]).toMatchObject({ chats: [{ id: '3001', person: { name: 'New person' } }], messages: [{ id: 50 }], position: { pts: 101 } })
    // And a second new person a moment later is found the same way: no 30 second wait.
    t.state.chats = [chat('3001', 'New person'), chat('3002', 'Another')]
    t.deliver(change(message(51, '3002'), 102))
    await until(() => s.pushes.length === 2)
    expect(s.pushes[1]).toMatchObject({ messages: [{ chatId: '3002', id: 51 }], position: { pts: 102 } })
    await r.stop()
  })

  test('a one-to-one message nobody can name is NEVER passed by the stored position: it is held back, and a catch-up from the stored position fetches it with the person', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    // Not in the list, no person on the update.
    const person = { id: '3002', name: 'Not in the list yet', bot: false }
    t.state.differences = [{ kind: 'changes', messages: [message(51, '3002', { person }), message(52)], edits: [], deletions: [], next: { ...POS, pts: 102 } }]
    t.deliver(change(message(51, '3002'), 101))
    t.deliver(change(message(52), 102))
    await until(() => s.pushes.some((p) => p.messages.some((m) => m.chatId === '3002')), 'the message, with the person, from the difference')
    // The first push (the live batch) carried no position at all; the position was stored only by the catch-up's batch, which has the message.
    expect(t.asked).toContain('changes pts=100')
    const withPosition = s.pushes.filter((p) => p.position)
    expect(withPosition).toHaveLength(1)
    expect(withPosition[0]?.messages.map((m) => m.chatId)).toEqual(['3002', '2001'])
    expect(withPosition[0]?.position?.pts).toBe(102)
    await r.stop()
  })

  test('and when even the difference cannot name the chat the run ends instead of storing a position past the message', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    t.state.differences = [{ kind: 'changes', messages: [message(51, '3002')], edits: [], deletions: [], next: { ...POS, pts: 101 } }]
    t.deliver(change(message(51, '3002'), 101))
    await expect(r.done).rejects.toThrow('could not be filed')
    expect(s.store.position).toEqual(POS)
  })

  test('a message from a group or channel the dialog list does not describe (one the owner left) is left out, and neither stops the one beside it nor holds the position back', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(change(msg('-100', 1, { kind: 'other' }), 101))
    t.deliver(change(message(60), 102))
    await until(() => s.pushes.some((p) => p.messages.length > 0))
    expect(s.pushes.flatMap((p) => p.messages.map((m) => m.chatId))).toEqual(['2001'])
    expect(s.store.position?.pts).toBe(102)
    await r.stop()
  })

  test('the space is asked for work every few seconds: the heartbeat', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s, { workEveryMs: 3000 })
    await live(r)
    await until(() => s.calls.filter((c) => c.call === 'work').length >= 4, 'four work requests')
    await r.stop()
  })
})

describe('when the space does not answer', () => {
  test('the batch is kept and tried again with a backoff, and the position does not move until the space has stored it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s, { retryMinMs: 1000, retryMaxMs: 4000 })
    await live(r)
    s.failures.push(new Retryable('push', 'could not reach it'), new Retryable('push', '503'), new Retryable('push', '503'))
    t.deliver(change(message(70), 101))
    await until(() => s.calls.filter((c) => c.call === 'push').length === 4, 'three failures and a success')
    expect(s.pushes).toHaveLength(1)
    expect(s.pushes[0]?.messages.map((m) => m.id)).toEqual([70])
    expect(s.store.position?.pts).toBe(101)
    expect(r.log.filter((l) => l.includes('trying again in')).map((l) => l.match(/in (\d+)s/)?.[1])).toEqual(['1', '2', '4'])
    await r.stop()
  })

  test('updates that arrive meanwhile wait behind it, in order, and none is lost', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    s.failures.push(new Retryable('push', '503'))
    t.deliver(change(message(80), 101))
    t.deliver(change(message(81), 102))
    await until(() => s.pushes.length === 1)
    t.deliver(change(message(82), 103))
    await until(() => s.pushes.length === 2)
    expect(s.pushes.flatMap((p) => p.messages.map((m) => m.id))).toEqual([80, 81, 82])
    await r.stop()
  })

  test('a fill that cannot be stored yet waits, and stores the position only when the last page is taken', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    s.failures.push(new Retryable('work', '503'), new Retryable('push', '503'))
    t.state.chats = [chat('2001', 'Dana', { top: 1 })]
    t.state.history.set('2001', [message(1)])
    const r = start(t, s)
    await live(r)
    expect(s.store.position).toEqual(POS)
    expect(s.pushes).toHaveLength(1)
    await r.stop()
  })

  test('a refusal that retrying cannot mend ends the run, with the call and the status and no body', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    s.failures.push(new Permanent('push', 422, 'chats[0].kind'))
    t.deliver(change(message(90), 101))
    await expect(r.done).rejects.toThrow('the space refused push (422)')
  })

  test('more updates waiting than the bound ends the run: a restart reads them again from the stored position', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s, { maxQueued: 3 })
    await live(r)
    s.failures.push(new Retryable('push', '503'))
    for (let i = 0; i < 6; i++) t.deliver(change(message(100 + i), 101 + i))
    await expect(r.done).rejects.toThrow('updates are waiting for the space')
  })

  test('the work request failing for want of an answer is told and waited out; the run goes on', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    s.failures.push(new Retryable('work', '503'))
    await until(() => r.log.some((l) => l.includes('the space did not take work')))
    await until(() => s.calls.filter((c) => c.call === 'work').length >= 4)
    await r.stop()
  })
})

describe('a hole in the live updates (GramJS does not fill one: its catchUp is a TODO)', () => {
  /** A running bridge, live, over a Telegram that will give `differences` when asked. */
  async function liveWith(differences: Changes[] = []) {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    // After startup (whose own catch-up found nothing), so these are for the holes.
    t.state.differences = differences
    return { t, s, r }
  }
  const positions = (s: ReturnType<typeof fakeSpace>) => [...s.pushes.map((p) => p.position?.pts), ...s.eventCalls.map((e) => e.position?.pts)].filter((n) => n !== undefined)

  test('updatesTooLong: what came before is stored with its position, the rest is read from the stored position by a catch-up, and nothing after the hole moves the position', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [message(31), message(32)], edits: [], deletions: [], next: { ...POS, pts: 106 } }])
    t.deliver(change(message(30), 101))
    t.deliver({ type: 'gap', reason: 'updates too long' })
    // This one came after the hole and its pts is far ahead: if it moved the position, 102 to 105 would be lost for good.
    t.deliver(change(message(35), 106))
    await until(() => s.store.position?.pts === 106, 'the catch-up')
    expect(t.asked).toContain('changes pts=101')
    expect(positions(s)).toEqual([101, 106])
    // Every message of the hole is stored, from the difference.
    expect(s.pushes.flatMap((p) => p.messages.map((m) => m.id)).sort()).toEqual([30, 31, 32])
    expect(r.log.some((l) => l.includes('updates too long'))).toBe(true)
    await r.stop()
  })

  test('a pts that does not follow on from the last (a missed update) ends the line: the earlier updates are stored, the position stops there, and a catch-up asks from it', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [message(32)], edits: [], deletions: [], next: { ...POS, pts: 104 } }])
    t.deliver(change(message(30), 101))
    // 102 and 103 never arrived.
    t.deliver(change(message(33), 104))
    await until(() => s.store.position?.pts === 104, 'the catch-up')
    expect(positions(s)).toEqual([101, 104])
    expect(t.asked).toContain('changes pts=101')
    // The update that jumped is not stored from the live line; the difference is the one that has it (here it is not in the difference, and so it is not stored: Telegram's word wins).
    expect(s.pushes.flatMap((p) => p.messages.map((m) => m.id))).not.toContain(33)
    expect(r.log.some((l) => l.includes('jumped from 101 to 104'))).toBe(true)
    await r.stop()
  })

  test('a gap at the very start of a batch moves nothing and catches up from the position that is stored', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [message(40)], edits: [], deletions: [], next: { ...POS, pts: 103 } }])
    t.deliver(change(message(41), 102 + 5))
    await until(() => s.store.position?.pts === 103)
    expect(t.asked).toContain('changes pts=100')
    expect(positions(s)).toEqual([103])
    await r.stop()
  })

  test('a connection that dropped and came back is a gap too', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [message(50)], edits: [], deletions: [], next: { ...POS, pts: 103 } }])
    t.deliver(change(message(49), 101))
    t.deliver({ type: 'gap', reason: 'reconnect' })
    await until(() => s.store.position?.pts === 103)
    expect(t.asked).toContain('changes pts=101')
    expect(r.log.some((l) => l.includes('reconnect'))).toBe(true)
    await r.stop()
  })

  test('what a mid-session catch-up brings is live (it may ring, as the live update it stands for would have), while the catch-up at start-up stays silent', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    // Down for a while: the start-up catch-up finds a message, which is not news.
    t.state.differences = [{ kind: 'changes', messages: [message(48)], edits: [], deletions: [], next: { ...POS, pts: 101 } }]
    const r = start(t, s)
    await live(r)
    expect(s.pushes.map((p) => [p.messages.map((m) => m.id), p.live])).toEqual([[[48], undefined]])
    // A reconnect mid-session: the catch-up it starts brings a message from seconds ago, and rings.
    t.state.differences = [{ kind: 'changes', messages: [message(50)], edits: [], deletions: [], next: { ...POS, pts: 103 } }]
    t.deliver({ type: 'gap', reason: 'reconnect' })
    await until(() => s.pushes.some((p) => p.messages.some((m) => m.id === 50)))
    expect(s.pushes.find((p) => p.messages.some((m) => m.id === 50))?.live).toBe(true)
    // A read-through (the gap was too long) is a mirror and never rings.
    t.state.differences = [{ kind: 'too-long', messages: [], edits: [], deletions: [] }]
    t.state.chats = [chat('2001', 'Dana', { top: 60 })]
    t.state.history.set('2001', [message(60, '2001', { at: new Date(NOW - 1000).toISOString() })])
    t.deliver({ type: 'gap', reason: 'updates too long' })
    await until(() => s.pushes.some((p) => p.messages.some((m) => m.id === 60)))
    const through = s.pushes.find((p) => p.messages.some((m) => m.id === 60))
    expect(through?.mirror).toBe(true)
    expect(through?.live).toBeUndefined()
    await r.stop()
  })

  test('an update that could not be read is a gap, so its position is not passed', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [message(60)], edits: [], deletions: [], next: { ...POS, pts: 102 } }])
    t.deliver({ type: 'gap', reason: 'unreadable update' })
    await until(() => s.store.position?.pts === 102)
    expect(t.asked).toContain('changes pts=100')
    await r.stop()
  })

  test('updates that repeat what the position already covers are pushed again (stored once) and move nothing; ones that follow on go on moving it', async () => {
    const { t, s, r } = await liveWith()
    t.deliver(change(message(70), 101))
    await until(() => s.store.position?.pts === 101)
    t.deliver(change(message(70), 101))
    t.deliver(change(message(71), 102))
    await until(() => s.store.position?.pts === 102)
    // The only difference asked for is the startup one: nothing here was a hole.
    expect(t.asked.filter((a) => a.startsWith('changes'))).toEqual(['changes pts=100'])
    await r.stop()
  })

  test('the gap that comes while a catch-up is already needed does not loop: after it the line starts again from the new position', async () => {
    const { t, s, r } = await liveWith([{ kind: 'changes', messages: [], edits: [], deletions: [], next: { ...POS, pts: 110 } }])
    t.deliver({ type: 'gap', reason: 'updates too long' })
    await until(() => s.store.position?.pts === 110)
    t.deliver(change(message(80), 111))
    await until(() => s.store.position?.pts === 111, 'the next update following on from the catch-up')
    // The startup catch-up, and the one the hole needed from the stored position; none after the line started again.
    expect(t.asked.filter((a) => a.startsWith('changes'))).toEqual(['changes pts=100', 'changes pts=100'])
    await r.stop()
  })
})

describe('what the door accepts (its bounds, as its own parser reads them)', () => {
  test('a long list of edits and deletions goes in calls under 500 edits, 500 deletions and 100 ids a deletion, the position in the last call only, and each call passes the door’s parser', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const at = new Date(NOW).toISOString()
    t.state.differences = [
      {
        kind: 'changes',
        messages: [],
        edits: Array.from({ length: 1200 }, (_, i) => ({ chatId: '2001', id: i + 1, text: 'fixed', at })),
        deletions: [{ ids: Array.from({ length: 250 }, (_, i) => i + 1), at }],
        next: { ...POS, pts: 200 },
      },
    ]
    const r = start(t, s)
    await live(r)
    expect(s.eventCalls.map((e) => [e.edits.length, e.deletions.length])).toEqual([[500, 3], [500, 0], [200, 0]])
    expect(s.eventCalls.map((e) => e.position !== undefined)).toEqual([false, false, true])
    expect(s.eventCalls.flatMap((e) => e.deletions).map((d) => d.ids.length)).toEqual([100, 100, 50])
    for (const call of s.eventCalls) expect(parseEvents(call).ok).toBe(true)
    expect(s.store.position?.pts).toBe(200)
    await r.stop()
  })

  test('a push never names more chats than the door allows, even when the page size is asked to be the most it takes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const people = Array.from({ length: 450 }, (_, i) => String(4000 + i))
    t.state.differences = [
      {
        kind: 'changes',
        messages: people.map((id, i) => message(i + 1, id, { person: { id, name: `Person ${i}`, bot: false } })),
        edits: [],
        deletions: [],
        next: { ...POS, pts: 600 },
      },
    ]
    const r = start(t, s, { batchMessages: 500 })
    await live(r)
    expect(s.pushes.map((p) => p.chats.length)).toEqual([200, 200, 50])
    for (const p of s.pushes) expect(parsePush(p).ok).toBe(true)
    expect(s.pushes.map((p) => p.position !== undefined)).toEqual([false, false, true])
    await r.stop()
  })
})
