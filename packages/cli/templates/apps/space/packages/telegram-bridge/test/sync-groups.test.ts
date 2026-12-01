import { describe, expect, test } from 'bun:test'
import { parseEvents, parsePush } from '../../inbox/src/telegram/wire'
import { LoginEndedError } from '../src/port'
import type { Change, ChannelChanges } from '../src/sync-port'
import { channel, chat, fakeSpace, fakeTelegram, group, msg, NOW, person, POS, until } from './fakes'
import { start } from './run'

/**
 * At the bridge's two adapters: groups and channels. A basic group is covered by the account's position, a supergroup and a channel each
 * have a position of their own, and a group message names who wrote it and whether it is to the owner. The login-code exclusion is sync.test.ts's.
 */

const BASIC = '-9'
const SUPER = '-1009000'
const CAST = '-1009001'
const ANA = person('3001', 'Ana Ruiz')

const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
const inGroup = (chatId: string, id: number, over: Partial<Parameters<typeof msg>[2]> = {}) => msg(chatId, id, { kind: 'group', sender: ANA, ...over })
const post = (id: number, over: Partial<Parameters<typeof msg>[2]> = {}) => msg(CAST, id, { kind: 'channel', ...over })
const channelChange = (box: string, m: ReturnType<typeof msg>, pts: number | null, ptsCount: number | null = 1): Change => ({ type: 'message', message: m, pts, ptsCount, date: 1_794_000_100, box })
const done = (changes: Partial<ChannelChanges>): ChannelChanges => ({ kind: 'changes', messages: [], edits: [], deletions: [], ...changes })

describe('the first fill reads groups and channels too', () => {
  test('each chat is filed with its kind and title, a group message names its sender and whether it is to the owner, a channel’s post names nobody, and a supergroup’s or channel’s own position rides with its messages', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [
      chat('2001', 'Dana', { top: 1 }),
      group(BASIC, 'Old friends', { top: 2, read: 1 }),
      group(SUPER, 'Neighbours', { top: 3, pts: 4410, archived: true, read: 3 }),
      channel(CAST, 'Status', { top: 4, pts: 77 }),
    ]
    t.state.history.set('2001', [msg('2001', 1)])
    t.state.history.set(BASIC, [inGroup(BASIC, 2, { mentionsMe: true, replyTo: 1 })])
    t.state.history.set(SUPER, [inGroup(SUPER, 3), inGroup(SUPER, 4, { out: true, sender: undefined })])
    t.state.history.set(CAST, [post(4, { sender: ANA })])
    const r = start(t, s)
    await live(r)
    const [push] = s.pushes
    expect(push?.mirror).toBe(true)
    expect(push?.chats.map((c) => [c.id, c.kind, c.title, c.archived, c.readInboxMaxId])).toEqual([
      ['2001', 'user', undefined, false, 0],
      [BASIC, 'group', 'Old friends', false, 1],
      [SUPER, 'group', 'Neighbours', true, 3],
      [CAST, 'channel', 'Status', false, 0],
    ])
    const by = (id: string, n: number) => push?.messages.find((m) => m.chatId === id && m.id === n)
    expect(by(BASIC, 2)).toMatchObject({ sender: { id: '3001', name: 'Ana Ruiz' }, mentionsMe: true, replyTo: 1 })
    expect(by(SUPER, 3)).toMatchObject({ sender: { id: '3001' } })
    expect(by(SUPER, 3)).not.toHaveProperty('mentionsMe')
    // The owner's own message names no sender; a channel's post names nobody even when the library handed one.
    expect(by(SUPER, 4)).toMatchObject({ out: true })
    expect(by(SUPER, 4)).not.toHaveProperty('sender')
    expect(by(CAST, 4)).not.toHaveProperty('sender')
    // The account's position, and the own position of each supergroup and channel as the dialog list gave it before the reading.
    expect(push?.position).toEqual(POS)
    expect(push?.chatPositions).toEqual({ [SUPER]: 4410, [CAST]: 77 })
    expect(s.store.chatPositions).toEqual({ [SUPER]: 4410, [CAST]: 77 })
    // Everything this bridge says passes the door's own parser.
    expect(parsePush(JSON.parse(JSON.stringify(push))).ok).toBe(true)
    await r.stop()
  })

  test('a group with nothing in the last 30 days is not read, and neither is a channel', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    const old = new Date(NOW - 40 * 86_400_000).toISOString()
    t.state.chats = [group(SUPER, 'Neighbours', { top: 3, topAt: old, pts: 9 }), channel(CAST, 'Status', { top: 4, topAt: old, pts: 7 })]
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history'))).toEqual([])
    await r.stop()
  })

  test('a group the dialog list describes only as other is left out of the fill without a word and does not hold the position back', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [chat('-100777', 'x', { kind: 'other', top: 1 })]
    const r = start(t, s)
    await live(r)
    expect(s.pushes[0]).toMatchObject({ chats: [], messages: [], position: POS })
    await r.stop()
  })
})

describe('catching up supergroups and channels from their own positions', () => {
  test('after the account’s difference (a basic group’s message rides in it), each supergroup and channel is asked from its own stored position, and the positions move with what they bring', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 100, [CAST]: 50 } })
    t.state.chats = [group(BASIC, 'Old friends'), group(SUPER, 'Neighbours', { pts: 110 }), channel(CAST, 'Status', { pts: 55 })]
    t.state.differences = [{ kind: 'changes', messages: [inGroup(BASIC, 8)], edits: [], deletions: [], next: { ...POS, pts: 120 } }]
    t.state.channelDifferences.set(SUPER, [done({ messages: [inGroup(SUPER, 12, { mentionsMe: true })], edits: [{ chatId: SUPER, id: 5, text: 'fixed', at: new Date(NOW).toISOString() }], next: 110 })])
    t.state.channelDifferences.set(CAST, [done({ messages: [post(9)], deletions: [{ chatId: CAST, ids: [3], at: new Date(NOW).toISOString() }], next: 55 })])
    const r = start(t, s)
    await live(r)
    expect(t.asked).toContain('changes pts=100')
    expect(t.asked).toContain(`channel ${SUPER} pts=100`)
    expect(t.asked).toContain(`channel ${CAST} pts=50`)
    expect(t.asked.indexOf('changes pts=100')).toBeLessThan(t.asked.indexOf(`channel ${SUPER} pts=100`))
    // The basic group's message is in the account's push, and a catch-up is not live and not a mirror.
    expect(s.pushes[0]).toMatchObject({ chats: [{ id: BASIC, kind: 'group', title: 'Old friends' }], messages: [{ chatId: BASIC, id: 8 }] })
    expect(s.pushes[0]?.live).toBeUndefined()
    expect(s.pushes[0]?.mirror).toBeUndefined()
    // The supergroup's message with its own position in the call that is last; its edit is an events call carrying it.
    expect(s.eventCalls.find((e) => e.chatPositions?.[SUPER])).toMatchObject({ edits: [{ chatId: SUPER, id: 5 }], chatPositions: { [SUPER]: 110 } })
    expect(s.eventCalls.find((e) => e.chatPositions?.[CAST])).toMatchObject({ deletions: [{ chatId: CAST, ids: [3] }], chatPositions: { [CAST]: 55 } })
    expect(s.store.position?.pts).toBe(120)
    expect(s.store.chatPositions).toEqual({ [SUPER]: 110, [CAST]: 55 })
    for (const e of s.eventCalls) expect(parseEvents(JSON.parse(JSON.stringify(e))).ok).toBe(true)
    await r.stop()
  })

  test('a channel whose own position the dialog list says is no newer is not asked at all', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 100 } })
    t.state.chats = [group(SUPER, 'Neighbours', { pts: 100 })]
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('channel'))).toEqual([])
    await r.stop()
  })

  test('a long channel gap comes in slices, each stored before the next is asked for', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [CAST]: 10 } })
    t.state.chats = [channel(CAST, 'Status', { pts: 40 })]
    t.state.channelDifferences.set(CAST, [done({ kind: 'slice', messages: [post(1)], next: 20 }), done({ messages: [post(2)], next: 40 })])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('channel'))).toEqual([`channel ${CAST} pts=10`, `channel ${CAST} pts=20`])
    expect(s.pushes.map((p) => p.chatPositions?.[CAST])).toEqual([20, 40])
    await r.stop()
  })

  test('a channel gap too long to ask for is a read of that channel alone, from the newest message the space holds, with the position the dialog list gave', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 10 }, newest: { [SUPER]: 3 } })
    t.state.chats = [group(SUPER, 'Neighbours', { top: 6, pts: 90 }), chat('2001', 'Dana', { top: 9 })]
    t.state.channelDifferences.set(SUPER, [done({ kind: 'too-long' })])
    t.state.history.set(SUPER, [inGroup(SUPER, 3), inGroup(SUPER, 4), inGroup(SUPER, 6, { at: new Date(NOW - 3_600_000).toISOString() })])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history'))).toEqual([`history ${SUPER} min=3`])
    const push = s.pushes.find((p) => p.mirror)
    expect(push?.messages.map((m) => m.id)).toEqual([4, 6])
    expect(push?.chatPositions).toEqual({ [SUPER]: 90 })
    await r.stop()
  })

  test('Telegram refusing a channel’s position is a read of it too; a channel the owner can no longer read is left alone and the run goes on', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 10, [CAST]: 10 } })
    t.state.chats = [group(SUPER, 'Neighbours', { top: 2, pts: 90 }), channel(CAST, 'Status', { top: 2, pts: 90 })]
    t.state.channelDifferences.set(SUPER, [new Error('PERSISTENT_TIMESTAMP_OUTDATED')])
    t.state.channelDifferences.set(CAST, [new Error('CHANNEL_PRIVATE')])
    t.state.history.set(SUPER, [inGroup(SUPER, 1), inGroup(SUPER, 2)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history')).map((a) => a.split(' ')[1])).toEqual([SUPER])
    expect(r.log.some((l) => l.includes('cannot be read any more'))).toBe(true)
    // Neither the title nor a name is in the journal.
    expect(r.log.join('\n')).not.toMatch(/Neighbours|Status/)
    await r.stop()
  })

  test('any other failure of a channel’s difference ends the run; an ended login ends it as an ended login', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 10 } })
    t.state.chats = [group(SUPER, 'Neighbours', { pts: 90 })]
    t.state.channelDifferences.set(SUPER, [new Error('boom')])
    const r = start(t, s)
    await expect(r.done).rejects.toThrow('boom')

    const t2 = fakeTelegram()
    const s2 = fakeSpace({ position: POS, chatPositions: { [SUPER]: 10 } })
    t2.state.chats = [group(SUPER, 'Neighbours', { pts: 90 })]
    t2.state.channelDifferences.set(SUPER, [new LoginEndedError('AUTH_KEY_UNREGISTERED')])
    const r2 = start(t2, s2)
    await expect(r2.done).rejects.toBeInstanceOf(LoginEndedError)
  })

  test('a supergroup with no stored position is read when it has something newer than the space holds, and left alone when it has nothing in 30 days', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const old = new Date(NOW - 40 * 86_400_000).toISOString()
    t.state.chats = [group(SUPER, 'Neighbours', { top: 2, pts: 90 }), channel(CAST, 'Status', { top: 2, topAt: old, pts: 7 })]
    t.state.history.set(SUPER, [inGroup(SUPER, 1), inGroup(SUPER, 2)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history')).map((a) => a.split(' ')[1])).toEqual([SUPER])
    expect(s.store.chatPositions).toEqual({ [SUPER]: 90 })
    await r.stop()
  })

  test('when the account’s gap is too long the chats are read instead, the supergroups and channels with them, and each stores the position the dialog list gave', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 10 }, newest: { [SUPER]: 1 } })
    t.state.differences = [{ kind: 'too-long', messages: [], edits: [], deletions: [] }]
    t.state.chats = [group(SUPER, 'Neighbours', { top: 2, pts: 90 })]
    t.state.history.set(SUPER, [inGroup(SUPER, 1), inGroup(SUPER, 2)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('channel'))).toEqual([])
    expect(s.store.chatPositions[SUPER]).toBe(90)
    await r.stop()
  })
})

describe('live groups and channels', () => {
  /** A bridge that is live over a space that holds the account's position and these channels' own. */
  async function liveWith(positions: Record<string, number> = { [SUPER]: 100, [CAST]: 50 }) {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: positions })
    t.state.chats = [chat('2001', 'Dana'), group(BASIC, 'Old friends'), group(SUPER, 'Neighbours', { pts: positions[SUPER] }), channel(CAST, 'Status', { pts: positions[CAST] })]
    const r = start(t, s)
    await live(r)
    return { t, s, r }
  }

  test('a supergroup’s message is pushed live with its own position, and a basic group’s moves the account’s', async () => {
    const { t, s, r } = await liveWith()
    t.deliver(channelChange(SUPER, inGroup(SUPER, 30, { mentionsMe: true }), 101))
    t.deliver({ type: 'message', message: inGroup(BASIC, 31), pts: 101, ptsCount: 1, date: 1_794_000_101 })
    await until(() => s.pushes.some((p) => p.messages.length === 2), 'the push')
    const push = s.pushes.find((p) => p.messages.length === 2)
    expect(push?.live).toBe(true)
    expect(push?.messages.map((m) => [m.chatId, m.id, m.mentionsMe])).toEqual([[SUPER, 30, true], [BASIC, 31, undefined]])
    expect(push?.position?.pts).toBe(101)
    expect(push?.chatPositions).toEqual({ [SUPER]: 101 })
    expect(s.store.chatPositions[SUPER]).toBe(101)
    await r.stop()
  })

  test('the channels’ lines and the account’s are separate: an account update and a channel update each follow on from their own', async () => {
    const { t, s, r } = await liveWith()
    t.deliver(channelChange(CAST, post(5), 51))
    t.deliver(channelChange(SUPER, inGroup(SUPER, 30), 101))
    t.deliver(channelChange(CAST, post(6), 52))
    t.deliver({ type: 'message', message: msg('2001', 40), pts: 101, ptsCount: 1, date: 1_794_000_101 })
    await until(() => s.pushes.some((p) => p.messages.length === 4), 'the push')
    const push = s.pushes.find((p) => p.messages.length === 4)
    expect(push?.position?.pts).toBe(101)
    expect(push?.chatPositions).toEqual({ [CAST]: 52, [SUPER]: 101 })
    await r.stop()
  })

  test('a channel update that jumps ahead ends that channel’s line alone: what is in hand is pushed without the jump’s position, and the channel is asked from its stored position', async () => {
    const { t, s, r } = await liveWith()
    t.state.channelDifferences.set(SUPER, [done({ messages: [inGroup(SUPER, 31), inGroup(SUPER, 32), inGroup(SUPER, 33)], next: 104 })])
    t.deliver(channelChange(SUPER, inGroup(SUPER, 33), 104))
    t.deliver(channelChange(CAST, post(5), 51))
    await until(() => t.asked.includes(`channel ${SUPER} pts=100`), 'the channel catch-up')
    await until(() => s.store.chatPositions[SUPER] === 104, 'the position')
    // The other channel and the account were not stopped by it.
    expect(s.store.chatPositions[CAST]).toBe(51)
    expect(t.asked.filter((a) => a.startsWith('changes'))).toEqual(['changes pts=100'])
    // The jump's own position was never stored before the catch-up had the messages it skipped.
    const pushes = s.pushes.filter((p) => p.chatPositions?.[SUPER] !== undefined)
    expect(pushes.map((p) => p.chatPositions?.[SUPER])).toEqual([104])
    expect(pushes[0]?.messages.map((m) => m.id)).toEqual([31, 32, 33])
    await r.stop()
  })

  test('an update of a channel whose position the bridge does not hold is read, not trusted, and its position is stored from the dialog list', async () => {
    const { t, s, r } = await liveWith({ [SUPER]: 100 })
    t.state.chats = [...t.state.chats, channel('-1009002', 'New channel', { pts: 12, top: 2 })]
    t.state.history.set('-1009002', [msg('-1009002', 1, { kind: 'channel' }), msg('-1009002', 2, { kind: 'channel' })])
    t.deliver(channelChange('-1009002', msg('-1009002', 2, { kind: 'channel' }), 12))
    await until(() => s.store.chatPositions['-1009002'] === 12, 'the new channel read')
    expect(t.asked.some((a) => a.startsWith('history -1009002'))).toBe(true)
    // Its live message was pushed once and the read stored the rest (the space stores a repeat once).
    expect(s.pushes.some((p) => p.messages.some((m) => m.chatId === '-1009002' && m.id === 2))).toBe(true)
    await r.stop()
  })

  test('a channel gap, an unreadable channel message, ends only that channel’s line', async () => {
    const { t, s, r } = await liveWith()
    t.state.channelDifferences.set(CAST, [done({ messages: [post(5)], next: 51 })])
    t.deliver({ type: 'gap', reason: 'unreadable update', box: CAST })
    t.deliver(channelChange(SUPER, inGroup(SUPER, 30), 101))
    await until(() => s.store.chatPositions[CAST] === 51 && s.store.chatPositions[SUPER] === 101, 'both positions')
    expect(t.asked.filter((a) => a.startsWith('changes'))).toEqual(['changes pts=100'])
    await r.stop()
  })

  test('an edit and a deletion in a channel go in the call of their own and carry its position', async () => {
    const { t, s, r } = await liveWith()
    const at = new Date(NOW).toISOString()
    t.deliver({ type: 'edit', edit: { chatId: CAST, id: 5, text: 'fixed', at }, pts: 51, ptsCount: 1, date: 1_794_000_100, box: CAST })
    t.deliver({ type: 'delete', deletion: { chatId: CAST, ids: [4], at }, pts: 52, ptsCount: 1, date: 1_794_000_101, box: CAST })
    await until(() => s.eventCalls.length === 1, 'the events')
    expect(s.eventCalls[0]).toMatchObject({ edits: [{ chatId: CAST, id: 5 }], deletions: [{ chatId: CAST, ids: [4] }], chatPositions: { [CAST]: 52 } })
    await r.stop()
  })

  test('a group the dialog list did not have is found by reading it again, and filed with its title', async () => {
    const { t, s, r } = await liveWith()
    t.state.chats = [...t.state.chats, group('-1009100', 'Just joined', { pts: 3 })]
    t.deliver(channelChange('-1009100', inGroup('-1009100', 1), 4))
    await until(() => s.pushes.some((p) => p.chats.some((c) => c.id === '-1009100')), 'the push')
    expect(s.pushes.find((p) => p.chats.some((c) => c.id === '-1009100'))?.chats[0]).toMatchObject({ kind: 'group', title: 'Just joined' })
    await r.stop()
  })

  test('a muted group is pushed as muted: its flag is read from the dialog list, as a person’s is', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { [SUPER]: 100 } })
    t.state.chats = [group(SUPER, 'Neighbours', { pts: 100 })]
    const r = start(t, s, { chatCacheMaxMs: 0 })
    await live(r)
    t.state.chats = [group(SUPER, 'Neighbours', { pts: 100, muted: true })]
    t.deliver(channelChange(SUPER, inGroup(SUPER, 30), 101))
    await until(() => s.pushes.some((p) => p.messages.length > 0), 'the push')
    expect(s.pushes.find((p) => p.messages.length > 0)?.chats[0]?.muted).toBe(true)
    await r.stop()
  })

  test('nothing of the service chat or Saved Messages reaches the space through a group’s door either', async () => {
    const { t, s, r } = await liveWith()
    t.deliver({ type: 'message', message: msg('777000', 1, { text: 'Login code: 48213' }), pts: 101, ptsCount: 1, date: 1_794_000_101 })
    t.deliver(channelChange(SUPER, inGroup(SUPER, 30), 101))
    await until(() => s.pushes.some((p) => p.messages.length > 0), 'the push')
    expect(JSON.stringify(s.calls)).not.toContain('48213')
    expect(JSON.stringify(s.calls)).not.toContain('777000')
    await r.stop()
  })
})

describe('review round: a basic group on a store that already holds the account’s position', () => {
  test('a basic group the space holds nothing of is read back 30 days, as a mirror, with no position of its own; the account’s position is not touched', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group(BASIC, 'Old friends', { top: 3, read: 1 })]
    t.state.history.set(BASIC, [inGroup(BASIC, 1), inGroup(BASIC, 2, { mentionsMe: true }), inGroup(BASIC, 3)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history'))).toEqual([`history ${BASIC} min=0`])
    const push = s.pushes.find((p) => p.mirror)
    expect(push?.messages.map((m) => m.id)).toEqual([1, 2, 3])
    expect(push?.chats[0]).toMatchObject({ id: BASIC, kind: 'group', title: 'Old friends', readInboxMaxId: 1 })
    expect(push?.chatPositions).toBeUndefined()
    expect(push?.position).toBeUndefined()
    expect(push?.live).toBeUndefined()
    expect(s.store.position).toEqual(POS)
    expect(parsePush(JSON.parse(JSON.stringify(push))).ok).toBe(true)
    await r.stop()
  })

  test('one the space holds a message of is read back too unless it is marked as read back (a message that came through the start-up difference is not a back-read); one with nothing in 30 days is left alone', async () => {
    const t = fakeTelegram()
    const old = new Date(NOW - 40 * 86_400_000).toISOString()
    const s = fakeSpace({ position: POS, newest: { [BASIC]: 7, '-13': 4 }, backRead: ['-13'] })
    t.state.chats = [group(BASIC, 'Old friends', { top: 9 }), group('-13', 'Done already', { top: 4 }), group('-12', 'Quiet', { top: 2, topAt: old })]
    t.state.history.set(BASIC, [inGroup(BASIC, 6), inGroup(BASIC, 7), inGroup(BASIC, 9)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history'))).toEqual([`history ${BASIC} min=0`])
    expect(s.store.backRead.has(BASIC)).toBe(true)
    await r.stop()
  })

  test('the marker rides with the last page of the read, never before the messages it stands for, and a restart does not read the group again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group(BASIC, 'Old friends', { top: 450 })]
    t.state.history.set(BASIC, Array.from({ length: 450 }, (_, i) => inGroup(BASIC, i + 1)))
    const r = start(t, s, { batchMessages: 200 })
    await live(r)
    const pages = s.pushes.filter((p) => p.mirror)
    expect(pages.map((p) => p.backRead)).toEqual([undefined, undefined, [BASIC]])
    await r.stop()
    // The next run asks the space, which now says it is marked: nothing is read.
    const again = fakeTelegram()
    again.state.chats = t.state.chats
    const r2 = start(again, s)
    await live(r2)
    expect(again.asked.filter((a) => a.startsWith('history'))).toEqual([])
    await r2.stop()
  })

  test('the first fill marks the basic groups it reads', async () => {
    const t = fakeTelegram()
    const s = fakeSpace()
    t.state.chats = [group(BASIC, 'Old friends', { top: 1 }), group(SUPER, 'Neighbours', { top: 1, pts: 5 })]
    t.state.history.set(BASIC, [inGroup(BASIC, 1)])
    t.state.history.set(SUPER, [inGroup(SUPER, 1)])
    const r = start(t, s)
    await live(r)
    expect(s.pushes[0]?.backRead).toEqual([BASIC])
    await r.stop()
  })

  test('the first start after the deploy: a stored position, a basic group, a supergroup and a person: the person’s chat is not read again, the group is', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, newest: { '2001': 5 } })
    t.state.chats = [chat('2001', 'Dana', { top: 5 }), group(BASIC, 'Old friends', { top: 2 }), group(SUPER, 'Neighbours', { top: 2, pts: 40 })]
    t.state.history.set(BASIC, [inGroup(BASIC, 1), inGroup(BASIC, 2)])
    t.state.history.set(SUPER, [inGroup(SUPER, 1), inGroup(SUPER, 2)])
    const r = start(t, s)
    await live(r)
    expect(t.asked.filter((a) => a.startsWith('history')).sort()).toEqual([`history ${BASIC} min=0`, `history ${SUPER} min=0`].sort())
    expect(s.store.chatPositions).toEqual({ [SUPER]: 40 })
    await r.stop()
  })
})

describe('review round 2: a short-form sender is named from who has been seen', () => {
  test('a sender the update named by id alone takes the name and flag of a person seen earlier in the run; one never seen goes by id, with no bot flag', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('3001', 'Ana Ruiz', { top: 1 }), group(BASIC, 'Old friends')]
    const r = start(t, s)
    await live(r)
    t.deliver({ type: 'message', message: msg(BASIC, 31, { kind: 'group', sender: { id: '3001', name: '' } }), pts: 101, ptsCount: 1, date: 1_794_000_101 })
    t.deliver({ type: 'message', message: msg(BASIC, 32, { kind: 'group', sender: { id: '4004', name: '' } }), pts: 102, ptsCount: 1, date: 1_794_000_102 })
    await until(() => s.pushes.some((p) => p.messages.length === 2), 'the push')
    const push = s.pushes.find((p) => p.messages.length === 2)
    expect(push?.messages[0]?.sender).toMatchObject({ id: '3001', name: 'Ana Ruiz', bot: false })
    expect(push?.messages[1]?.sender).toEqual({ id: '4004', name: '' })
    await r.stop()
  })

  test('a person described by an earlier message of the same batch names a later one', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group(BASIC, 'Old friends')]
    const r = start(t, s)
    await live(r)
    t.deliver({ type: 'message', message: msg(BASIC, 31, { kind: 'group', sender: ANA }), pts: 101, ptsCount: 1, date: 1_794_000_101 })
    t.deliver({ type: 'message', message: msg(BASIC, 32, { kind: 'group', sender: { id: '3001', name: '' } }), pts: 102, ptsCount: 1, date: 1_794_000_102 })
    await until(() => s.pushes.some((p) => p.messages.length === 2), 'the push')
    expect(s.pushes.find((p) => p.messages.length === 2)?.messages.map((m) => m.sender?.name)).toEqual(['Ana Ruiz', 'Ana Ruiz'])
    await r.stop()
  })
})
