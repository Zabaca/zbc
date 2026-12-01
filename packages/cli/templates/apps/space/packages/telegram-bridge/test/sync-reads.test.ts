import { describe, expect, test } from 'bun:test'
import { LoginEndedError } from '../src/port'
import { Retryable } from '../src/space'
import type { Change } from '../src/sync-port'
import { ACCOUNT, channel, chat, fakeSpace, fakeTelegram, group, msg, POS, SERVICE, until } from './fakes'
import { start } from './run'

/**
 * Read marks both ways, at the bridge's two adapters. Inbound, the owner reading a chat on another device is carried to the space as a read mark with the position after it. Outbound, what the
 * space owes Telegram (the owner opened the chat in the space and saw up to message N) is done exactly as owed: the chat is marked read up to N and not one message further, by the call that kind of
 * chat takes, and the outcome is reported. Nothing here talks to a real Telegram: `ReadHistory` itself is the hand test.
 */

const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
const read = (chatId: string, upTo: number, pts: number | null = 101, ptsCount: number | null = 1, box?: string): Change => ({
  type: 'read',
  read: { chatId, upTo, at: new Date(1_794_000_100 * 1000).toISOString() },
  pts,
  ptsCount,
  date: 1_794_000_100,
  ...(box && { box }),
})
const code = (errorMessage: string) => Object.assign(new Error(`400: ${errorMessage}`), { errorMessage })

describe('the owner reads a chat on another device', () => {
  test('a live read mark goes to the space as a read mark, and the position follows it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(read('2001', 41, POS.pts + 1))
    await until(() => s.eventCalls.length === 1, 'the read mark')
    expect(s.eventCalls[0]).toMatchObject({
      reads: [{ chatId: '2001', upTo: 41 }],
      edits: [],
      deletions: [],
      position: { pts: POS.pts + 1 },
    })
    expect(s.store.position?.pts).toBe(POS.pts + 1)
    await r.stop()
  })

  test('it is never sent back: a read mark from Telegram makes no read mark to Telegram', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver(read('2001', 41, POS.pts + 1))
    await until(() => s.eventCalls.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.state.marked).toEqual([])
    await r.stop()
  })

  test('a channel’s read mark carries its box and moves the account’s position nowhere', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { '-1009000': 50 } })
    t.state.chats = [channel('-1009000', 'Status', { pts: 50 })]
    const r = start(t, s)
    await live(r)
    t.deliver(read('-1009000', 8, 51, null, '-1009000'))
    await until(() => s.eventCalls.length === 1)
    expect(s.eventCalls[0]?.reads).toEqual([{ chatId: '-1009000', upTo: 8, at: expect.any(String) }])
    expect(s.eventCalls[0]?.position).toBeUndefined()
    await r.stop()
  })

  test('the catch-up carries the read marks the difference holds, and the service chat and Saved Messages are dropped from them', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    t.state.differences = [
      {
        kind: 'changes',
        messages: [],
        edits: [],
        deletions: [],
        reads: [
          { chatId: '2001', upTo: 9, at: '2026-11-05T11:00:00.000Z' },
          { chatId: SERVICE, upTo: 4, at: '2026-11-05T11:00:00.000Z' },
          { chatId: ACCOUNT, upTo: 4, at: '2026-11-05T11:00:00.000Z' },
        ],
        next: { ...POS, pts: 120 },
      },
    ]
    const r = start(t, s)
    await live(r)
    expect(s.eventCalls).toHaveLength(1)
    expect(s.eventCalls[0]?.reads).toEqual([{ chatId: '2001', upTo: 9, at: '2026-11-05T11:00:00.000Z' }])
    expect(JSON.stringify(s.calls)).not.toContain(`"chatId":"${SERVICE}"`)
    await r.stop()
  })
})

describe('what the space owes Telegram', () => {
  test('a read mark is done exactly up to the message the space named, by the call that kind of chat takes, and the outcome is reported', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [
      chat('2001', 'Dana', { top: 9 }),
      group('-4455', 'Family', { top: 9 }),
      group('-1001234567', 'Founders', { pts: 5, top: 9 }),
      channel('-1009876543', 'Status', { pts: 5, top: 9 }),
    ]
    s.store.owed = [
      { kind: 'read', chatId: '2001', upTo: 5 },
      { kind: 'read', chatId: '-4455', upTo: 6 },
      { kind: 'read', chatId: '-1001234567', upTo: 7 },
      { kind: 'read', chatId: '-1009876543', upTo: 8 },
    ]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'the outcomes')
    // Exactly the number named: a chat whose newest message is 9 is marked up to 5, not 9.
    expect(t.state.marked).toEqual([
      { chatId: '2001', upTo: 5, peer: 'user' },
      { chatId: '-4455', upTo: 6, peer: 'chat' },
      { chatId: '-1001234567', upTo: 7, peer: 'channel' },
      { chatId: '-1009876543', upTo: 8, peer: 'channel' },
    ])
    expect(s.outcomeCalls[0]).toEqual([
      { kind: 'read', chatId: '2001', upTo: 5, ok: true },
      { kind: 'read', chatId: '-4455', upTo: 6, ok: true },
      { kind: 'read', chatId: '-1001234567', upTo: 7, ok: true },
      { kind: 'read', chatId: '-1009876543', upTo: 8, ok: true },
    ])
    // Settled, so not marked again.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.state.marked).toHaveLength(4)
    await r.stop()
  })

  test('a chat the bridge has not listed yet is read from the dialog list again, then marked', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    t.state.chats = [chat('2002', 'Eli', { top: 3 })]
    s.store.owed = [{ kind: 'read', chatId: '2002', upTo: 3 }]
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.marked).toEqual([{ chatId: '2002', upTo: 3, peer: 'user' }])
    await r.stop()
  })

  test('Telegram’s service chat and Saved Messages are never marked, whatever the space owes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [
      { kind: 'read', chatId: SERVICE, upTo: 3 },
      { kind: 'read', chatId: ACCOUNT, upTo: 3 },
    ]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.marked).toEqual([])
    expect(s.outcomeCalls[0]?.every((o) => !o.ok && o.reason === 'NOT_CARRIED')).toBe(true)
    await r.stop()
  })

  test('a chat Telegram does not list is reported as failed for good, and nothing is marked', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [{ kind: 'read', chatId: '2999', upTo: 3 }]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'read', chatId: '2999', upTo: 3, ok: false, reason: 'UNKNOWN_CHAT' }])
    expect(t.state.marked).toEqual([])
    await r.stop()
  })

  test('an answer Telegram will not change is reported as failed with its code; the log names no chat or text', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group('-1001234567', 'Founders', { pts: 5 })]
    s.store.owed = [{ kind: 'read', chatId: '-1001234567', upTo: 7 }]
    t.state.markFailures = [code('CHANNEL_PRIVATE')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'read', chatId: '-1001234567', upTo: 7, ok: false, reason: 'CHANNEL_PRIVATE' }])
    expect(r.log.join('\n')).not.toContain('Founders')
    await r.stop()
  })

  test('a passing trouble is not reported: the mark is tried again on the next request, and done', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    t.state.markFailures = [code('FLOOD_WAIT_30'), new Error('connection dropped')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls).toEqual([[{ kind: 'read', chatId: '2001', upTo: 3, ok: true }]])
    expect(t.state.marked).toEqual([{ chatId: '2001', upTo: 3, peer: 'user' }])
    await r.stop()
  })

  test('it gives up after five passing failures and says so, rather than asking Telegram every few seconds for ever', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    t.state.markFailures = Array.from({ length: 5 }, () => code('FLOOD_WAIT_30'))
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'read', chatId: '2001', upTo: 3, ok: false, reason: 'FLOOD_WAIT_30' }])
    expect(t.state.marked).toEqual([])
    await r.stop()
  })

  test('a space that does not take the outcome is not the end of the work: the mark is offered again and done again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    s.failures.push(new Retryable('outcomes', '503'))
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.marked).toEqual([
      { chatId: '2001', upTo: 3, peer: 'user' },
      { chatId: '2001', upTo: 3, peer: 'user' },
    ])
    await r.stop()
  })

  test('a login that ended while marking ends the bridge as it does anywhere else', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    t.state.markFailures = [new LoginEndedError('AUTH_KEY_UNREGISTERED')]
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(LoginEndedError)
  })

  test('the position a read mark takes is put in the live line: the next update follows on from it, no hole, no catch-up', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    // Telegram answers the mark with the position it took (`messages.AffectedMessages`) and does not announce it to this session.
    t.state.affected = { pts: POS.pts + 1, ptsCount: 1 }
    const r = start(t, s)
    await live(r)
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    await until(() => s.outcomeCalls.length > 0, 'the mark')
    t.deliver({ type: 'message', message: msg('2001', 50), pts: POS.pts + 2, ptsCount: 1, date: 1_794_000_100 })
    await until(() => s.store.position?.pts === POS.pts + 2, 'the position moving past both')
    expect(r.log.some((l) => l.includes('cannot be trusted'))).toBe(false)
    expect(t.asked.filter((a) => a.startsWith('changes'))).toHaveLength(1)
    await r.stop()
  })

  test('without it the same update would look like a jump past a hole: that is what the line is for', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    const r = start(t, s)
    await live(r)
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    await until(() => s.outcomeCalls.length > 0)
    t.deliver({ type: 'message', message: msg('2001', 50), pts: POS.pts + 2, ptsCount: 1, date: 1_794_000_100 })
    await until(() => r.log.some((l) => l.includes('cannot be trusted')), 'the jump')
    await r.stop()
  })

  test('a channel’s mark takes no position of the account’s, so nothing is put in the line for it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [channel('-1009876543', 'Status', { pts: 5, top: 9 })]
    t.state.affected = { pts: POS.pts + 1, ptsCount: 1 }
    s.store.owed = [{ kind: 'read', chatId: '-1009876543', upTo: 8 }]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(s.pushes.every((p) => p.position === undefined)).toBe(true)
    expect(s.store.position).toEqual(POS)
    await r.stop()
  })

  test('the dialog list not answering is a passing trouble, not the end of the bridge: the mark is tried again and done', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    t.state.chats = [chat('2002', 'Eli', { top: 3 })]
    t.state.chatsFailures = [new Error('the connection dropped')]
    s.store.owed = [{ kind: 'read', chatId: '2002', upTo: 3 }]
    await until(() => s.outcomeCalls.length > 0, 'the mark after the list came back')
    expect(s.outcomeCalls).toEqual([[{ kind: 'read', chatId: '2002', upTo: 3, ok: true }]])
    expect(r.log.some((l) => l.includes('try 1 of 5'))).toBe(true)
    let ended = false
    r.done.then(() => { ended = true }, () => { ended = true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(ended).toBe(false)
    await r.stop()
  })

  test('the dialog list is read once per request, however many marks name a chat it does not hold', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    const r = start(t, s)
    await live(r)
    const before = t.asked.filter((a) => a === 'chats').length
    s.store.owed = [
      { kind: 'read', chatId: '2901', upTo: 3 },
      { kind: 'read', chatId: '2902', upTo: 4 },
      { kind: 'read', chatId: '2903', upTo: 5 },
    ]
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]?.map((o) => (o.ok ? 'ok' : o.reason))).toEqual(['UNKNOWN_CHAT', 'UNKNOWN_CHAT', 'UNKNOWN_CHAT'])
    expect(t.asked.filter((a) => a === 'chats').length - before).toBe(1)
    await r.stop()
  })

  test('tries are counted for the mark the space still owes: a mark it replaced with a newer one is forgotten, not carried over', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    // The first failure happens while mark 3 is owed; as it is read, the space has already replaced it with mark 4.
    const first = new Error('flood')
    Object.defineProperty(first, 'errorMessage', {
      get() {
        s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 4 }]
        return 'FLOOD_WAIT_30'
      },
    })
    t.state.markFailures = [first]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'mark 4')
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'read', chatId: '2001', upTo: 4, ok: true }])
    // Mark 3 is owed again and fails four times: with its old try forgotten the fifth attempt succeeds; with it kept, it would have given up on the fourth.
    t.state.markFailures = Array.from({ length: 4 }, () => code('FLOOD_WAIT_30'))
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 3 }]
    await until(() => s.outcomeCalls.length > 1, 'mark 3')
    expect(s.outcomeCalls[1]).toEqual([{ kind: 'read', chatId: '2001', upTo: 3, ok: true }])
    await r.stop()
  })

  test('nothing owed, nothing marked: the heartbeat alone never marks anything', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    const r = start(t, s)
    await live(r)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(t.state.marked).toEqual([])
    expect(s.outcomeCalls).toEqual([])
    await r.stop()
  })
})
