import { describe, expect, test } from 'bun:test'
import { parsePush } from '../../inbox/src/telegram/wire'
import type { TelegramOwed } from '../../inbox/src/telegram/wire'
import { chat, fakeSpace, fakeTelegram, group, msg, person, POS, until } from './fakes'
import { start } from './run'

/**
 * A FIRST CHAT TO SOMEONE THE BRIDGE SAW BEFORE IT RESTARTED. The bridge keeps no state of its own and nothing of a person on disk, so a restart empties what it knows of the people it has seen. The space therefore keeps the
 * access hash of each person who writes in a group (the bridge pushes it with their messages) and offers it back with the first message to them. These tests run the loop the way it happens: one run pushes the hash, a
 * brand-new run (a fresh fake Telegram that has described nobody) is offered the send with it. The hashes below are made-up numbers; a real one is the owner's private and appears in no fixture and no log.
 */

const BASIC = '-9'
const ANA = person('3001', 'Ana Ruiz')
const HASH = '5540012345678'
const NEGATIVE = '-4390012345678'
const RID = '4611686018427387000'
type Send = Extract<TelegramOwed, { kind: 'send' }>
const send = (chatId: string, over: Partial<Send> = {}): Send => ({ kind: 'send', messageId: `m-${chatId}`, chatId, text: 'Hi Ana', randomId: RID, open: true, ...over })
const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
const code = (errorMessage: string) => Object.assign(new Error(`400: ${errorMessage}`), { errorMessage })

describe('the bridge hands the space each group sender’s access hash, so the space can keep it', () => {
  test('a message in a group carries its sender’s hash when this run has described them, and none when it has not or when the sender is a bot', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group(BASIC, 'Old friends')]
    t.state.knownUsers.set('3001', HASH)
    t.state.knownUsers.set('3002', NEGATIVE)
    t.state.knownUsers.set('3009', '9990012345678')
    const r = start(t, s)
    await live(r)
    const at = 1_794_000_100
    t.deliver({ type: 'message', message: msg(BASIC, 31, { kind: 'group', sender: ANA }), pts: 101, ptsCount: 1, date: at })
    // The update named this sender by id alone, and the run has described them: the name is filled from who was seen, the hash from what the library knows.
    t.deliver({ type: 'message', message: msg(BASIC, 32, { kind: 'group', sender: { id: '3002', name: '' } }), pts: 102, ptsCount: 1, date: at + 1 })
    t.deliver({ type: 'message', message: msg(BASIC, 33, { kind: 'group', sender: { id: '4004', name: 'Cy Park', bot: false } }), pts: 103, ptsCount: 1, date: at + 2 })
    t.deliver({ type: 'message', message: msg(BASIC, 34, { kind: 'group', sender: person('3009', 'Weather', { bot: true }) }), pts: 104, ptsCount: 1, date: at + 3 })
    await until(() => s.pushes.some((p) => p.messages.length === 4), 'the push')
    const sent = s.pushes.find((p) => p.messages.length === 4)?.messages.map((m) => m.sender)
    expect(sent?.[0]).toEqual({ ...ANA, accessHash: HASH })
    expect(sent?.[1]).toEqual({ id: '3002', name: '', accessHash: NEGATIVE })
    expect(sent?.[2]).toEqual({ id: '4004', name: 'Cy Park', bot: false })
    expect(sent?.[3]).not.toHaveProperty('accessHash')
    // And what it pushes is what the inbox's door accepts.
    const push = s.pushes.find((p) => p.messages.length === 4)
    expect(parsePush(JSON.parse(JSON.stringify(push))).ok).toBe(true)
    await r.stop()
  })

  test('a one-to-one chat’s person carries no hash: only a group’s sender is ever written to first', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 4 })]
    t.state.knownUsers.set('2001', HASH)
    const r = start(t, s)
    await live(r)
    t.deliver({ type: 'message', message: msg('2001', 5, { person: person('2001', 'Dana') }), pts: 101, ptsCount: 1, date: 1_794_000_100 })
    await until(() => s.pushes.some((p) => p.messages.length === 1), 'the push')
    expect(JSON.stringify(s.pushes)).not.toContain(HASH)
    await r.stop()
  })
})

describe('a first chat after the bridge restarted', () => {
  test('the person was seen in an earlier run: the hash that run pushed is what the next run is offered, and the send goes to that person without them writing again', async () => {
    // Run one: Ana writes in a group the owner is in, and the bridge pushes her with her hash.
    const first = fakeTelegram()
    const space1 = fakeSpace({ position: POS })
    first.state.chats = [group(BASIC, 'Old friends')]
    first.state.knownUsers.set('3001', HASH)
    const r1 = start(first, space1)
    await live(r1)
    first.deliver({ type: 'message', message: msg(BASIC, 31, { kind: 'group', sender: ANA }), pts: 101, ptsCount: 1, date: 1_794_000_100 })
    await until(() => space1.pushes.some((p) => p.messages.length === 1), 'the push')
    const kept = space1.pushes.find((p) => p.messages.length === 1)?.messages[0]?.sender?.accessHash
    expect(kept).toBe(HASH)
    await r1.stop()

    // Run two: a bridge that has just started. Nothing has been described to it, and Ana does not write again.
    const second = fakeTelegram()
    const space2 = fakeSpace({ position: POS })
    second.state.chats = [group(BASIC, 'Old friends')]
    space2.store.owed = [send('3001', { accessHash: kept as string })]
    const r2 = start(second, space2)
    await live(r2)
    await until(() => space2.outcomeCalls.length > 0, 'the outcome')
    expect(second.state.sent).toEqual([{ chatId: '3001', text: 'Hi Ana', randomId: RID, peer: 'user' }])
    expect(second.state.sentTo).toEqual([{ chatId: '3001', accessHash: HASH }])
    expect(space2.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }])
    // The hash is the owner's private: it is in no line of the log.
    expect(r2.log.join('\n')).not.toContain(HASH)
    await r2.stop()
  })

  test('a negative hash (Telegram’s are signed) is addressed as given', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    s.store.owed = [send('3001', { accessHash: NEGATIVE })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sentTo).toEqual([{ chatId: '3001', accessHash: NEGATIVE }])
    await r.stop()
  })

  test('a hash this run learned itself wins over the one offered: it is the newest Telegram gave', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.knownUsers.set('3001', '1230012345678')
    s.store.owed = [send('3001', { accessHash: HASH })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sentTo).toEqual([{ chatId: '3001', accessHash: '1230012345678' }])
    await r.stop()
  })

  test('a person nobody can find (this run has not seen them and the space has no hash) is reported USER_NOT_KNOWN and nothing is sent: the bridge looks no one up', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group(BASIC, 'Old friends')]
    s.store.owed = [send('3001')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3001', randomId: RID, ok: false, reason: 'USER_NOT_KNOWN' }])
    await r.stop()
  })

  test('an offered hash that is not a number is no hash at all: nothing is sent', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    s.store.owed = [
      send('3001', { messageId: 'm-zero', accessHash: '0' }),
      send('3002', { messageId: 'm-text', accessHash: 'abc' }),
      send('3003', { messageId: 'm-long', accessHash: '1'.repeat(25) }),
    ]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]?.map((o) => (o as { reason?: string }).reason)).toEqual(['USER_NOT_KNOWN', 'USER_NOT_KNOWN', 'USER_NOT_KNOWN'])
    await r.stop()
  })

  test('a hash Telegram no longer accepts is Telegram’s answer reported as it is (PEER_ID_INVALID), not retried and not looked up again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.sendFailures.push(code('PEER_ID_INVALID'))
    s.store.owed = [send('3001', { accessHash: HASH })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3001', randomId: RID, ok: false, reason: 'PEER_ID_INVALID' }])
    expect(t.state.sent).toEqual([])
    await r.stop()
  })

  test('a hash offered with a send that is not an `open` one is ignored: a chat the bridge cannot find is still an unknown chat', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const plain = send('3001', { accessHash: HASH })
    delete plain.open
    s.store.owed = [plain]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3001', randomId: RID, ok: false, reason: 'UNKNOWN_CHAT' }])
    await r.stop()
  })

  test('an offered hash never opens a group or a channel', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    s.store.owed = [send('-4455', { messageId: 'm-g', accessHash: HASH }), send('-1009876543', { messageId: 'm-c', accessHash: HASH })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]?.map((o) => (o as { reason?: string }).reason)).toEqual(['NOT_CARRIED', 'NOT_CARRIED'])
    await r.stop()
  })
})
