import { describe, expect, test } from 'bun:test'
import type { TelegramOwed } from '../../inbox/src/telegram/wire'
import { TELEGRAM_TEXT_MAX } from '../../inbox/src/telegram/wire'
import { LoginEndedError } from '../src/port'
import { SendUnanswered } from '../src/sync'
import { Retryable } from '../src/space'
import { ACCOUNT, channel, chat, fakeClock, fakeSpace, fakeTelegram, group, msg, POS, SERVICE, until } from './fakes'
import { start } from './run'

/**
 * SENDING, at the bridge's two adapters. What the space owes Telegram includes a message the owner pressed Send on (or Claude sent, on the owner's recorded instruction): the bridge sends exactly
 * those words to exactly that chat under the random id the space stored with the send, and reports what Telegram answered. It never sends anything the space did not offer, never to Telegram's service
 * chat or the owner's Saved Messages, never into a channel; a send whose answer was lost is not reported and is offered again with the same random id, which Telegram stores once. Nothing here talks to a real
 * Telegram: that `messages.sendMessage` goes out once under a stored random id is the hand test (the probe's `send-key` shows whether a repeat is stored once).
 */

const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
const code = (errorMessage: string) => Object.assign(new Error(`400: ${errorMessage}`), { errorMessage })
const RID = '4611686018427387000'
type Send = Extract<TelegramOwed, { kind: 'send' }>
const send = (chatId: string, text = 'Friday works for me.', over: Partial<Send> = {}): Send => ({
  kind: 'send',
  messageId: `m-${chatId}`,
  chatId,
  text,
  randomId: '4611686018427387000',
  ...over,
})

describe('what the space owes Telegram: a send', () => {
  test('is made exactly as offered, once, under the stored random id, and reported with the message id Telegram gave', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 4 })]
    s.store.owed = [send('2001', 'Friday works for me.\nSee you there.')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'the outcome')
    expect(t.state.sent).toEqual([{ chatId: '2001', text: 'Friday works for me.\nSee you there.', randomId: '4611686018427387000', peer: 'user' }])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }])
    // Settled, so not sent again.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.state.sent).toHaveLength(1)
    await r.stop()
  })

  test('a basic group, a supergroup and a person are each sent to by the call their kind takes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana'), group('-4455', 'Family'), group('-1001234567', 'Founders', { pts: 5 })]
    s.store.owed = [send('2001'), send('-4455'), send('-1001234567')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent.map((x) => [x.chatId, x.peer])).toEqual([
      ['2001', 'user'],
      ['-4455', 'chat'],
      ['-1001234567', 'channel'],
    ])
    expect(s.outcomeCalls[0]?.every((o) => o.ok)).toBe(true)
    await r.stop()
  })

  test('a channel is never written to, even if the space offered it: reported as failed, nothing sent', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [channel('-1009876543', 'Status', { pts: 5 })]
    s.store.owed = [send('-1009876543')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm--1009876543', randomId: RID, ok: false, reason: 'CHAT_WRITE_FORBIDDEN' }])
    await r.stop()
  })

  test('Telegram’s service chat and Saved Messages are never sent to, whatever the space offers', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat(SERVICE, 'Telegram'), chat(ACCOUNT, 'Me'), chat('2001', 'Dana')]
    s.store.owed = [send(SERVICE), send(ACCOUNT)]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([
      { kind: 'send', messageId: `m-${SERVICE}`, randomId: RID, ok: false, reason: 'NOT_CARRIED' },
      { kind: 'send', messageId: `m-${ACCOUNT}`, randomId: RID, ok: false, reason: 'NOT_CARRIED' },
    ])
    expect(t.asked.some((a) => a.startsWith('sendMessage'))).toBe(false)
    await r.stop()
  })

  test('a chat Telegram does not list, an empty text and a text past Telegram’s limit are failed for good and nothing is sent; a bad random id is not sent and not reported (the door could not hear it back)', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [
      send('2999'),
      send('2001', '   ', { messageId: 'empty' }),
      send('2001', 'x'.repeat(TELEGRAM_TEXT_MAX + 1), { messageId: 'long' }),
      send('2001', 'hi', { messageId: 'norandom', randomId: '0' }),
    ]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([
      { kind: 'send', messageId: 'm-2999', randomId: RID, ok: false, reason: 'UNKNOWN_CHAT' },
      { kind: 'send', messageId: 'empty', randomId: RID, ok: false, reason: 'MESSAGE_EMPTY' },
      { kind: 'send', messageId: 'long', randomId: RID, ok: false, reason: 'MESSAGE_TOO_LONG' },
    ])
    await r.stop()
  })

  test('text that is exactly the limit goes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001', 'x'.repeat(TELEGRAM_TEXT_MAX))]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toHaveLength(1)
    await r.stop()
  })

  test('an answer Telegram will not change is reported as failed with its code; the log names no chat, no words and no key', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001', 'a private thing I say')]
    t.state.sendFailures = [code('USER_IS_BLOCKED')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: false, reason: 'USER_IS_BLOCKED' }])
    const log = r.log.join('\n')
    for (const secret of ['a private thing I say', 'Dana', '4611686018427387000']) expect(log).not.toContain(secret)
    await r.stop()
  })
})

describe('a send whose answer was lost', () => {
  test('ends the process, reports nothing for it, and the restarted bridge is offered the same send under the same random id: Telegram holds one message and the outcome is its id', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001')]
    // Telegram stored the message, and the answer never came back.
    t.state.sendFailures = [Object.assign(new Error('timed out'), { lost: true })]
    const first = start(t, s)
    await expect(first.done).rejects.toBeInstanceOf(SendUnanswered)
    expect(s.outcomeCalls).toEqual([])
    expect(first.log.join('\n')).toContain('exiting so no request stays pending')
    expect(t.state.sent).toHaveLength(1)

    // The supervisor starts it again; the space still offers the send (it was never settled).
    const second = start(t, s)
    await live(second)
    await until(() => s.outcomeCalls.length > 0, 'the outcome after the restart')
    expect(t.state.sent.map((x) => x.randomId)).toEqual([RID, RID])
    expect(t.state.sentIds.size).toBe(1)
    expect(s.outcomeCalls).toEqual([[{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }]])
    await second.stop()
  })

  test('a send the clock gave up on (no answer in time) ends the process even though the request may still be pending in the library; what was done before it in the same pass is still reported', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana'), chat('2002', 'Eli')]
    s.store.owed = [{ kind: 'read', chatId: '2002', upTo: 3 }, send('2001')]
    const clock = { ...fakeClock(), timeout: async <T,>(_work: Promise<T>): Promise<T> => Promise.reject(new Error('a send took too long')) }
    const r = start(t, s, { clock })
    await expect(r.done).rejects.toBeInstanceOf(SendUnanswered)
    // The read mark done before it is told to the space; the send is not (its outcome is not known).
    expect(s.outcomeCalls).toEqual([[{ kind: 'read', chatId: '2002', upTo: 3, ok: true }]])
    expect(t.state.sent).toHaveLength(1)
  })

  test('an answer the bridge cannot read ends the process too: it is not a guess at an id', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001')]
    t.state.sendFailures = [new Error('Telegram answered a send in a shape the bridge cannot read')]
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(SendUnanswered)
    expect(s.outcomeCalls).toEqual([])
  })

  test('an answer that carries a code and is not final (a flood wait the library did not sleep through) is an answer: nothing is pending, the process stays up, and the send is offered again under the same key', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001')]
    t.state.sendFailures = [code('FLOOD_WAIT_30'), code('SLOWMODE_WAIT_5')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls).toHaveLength(1)
    expect(s.outcomeCalls[0]).toEqual([expect.objectContaining({ kind: 'send', ok: true })])
    expect(new Set(t.asked.filter((a) => a.startsWith('sendMessage')).map((a) => a.split('randomId=')[1]))).toEqual(new Set([RID]))
    await r.stop()
  })

  test('a space that does not take the outcome is not the end of it: the send is offered again, and Telegram is asked again under the same key', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001')]
    s.failures.push(new Retryable('outcomes', '503'))
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent.map((x) => x.randomId)).toEqual(['4611686018427387000', '4611686018427387000'])
    expect(t.state.sentIds.size).toBe(1)
    await r.stop()
  })

  test('a login that ended while sending ends the bridge as it does anywhere else', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [send('2001')]
    t.state.sendFailures = [new LoginEndedError('AUTH_KEY_UNREGISTERED')]
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(LoginEndedError)
  })
})

describe('the bridge sends nothing the space did not offer', () => {
  test('with nothing owed, or only read marks owed, Telegram is never asked to send, however long the bridge runs and whatever arrives', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 5 }]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    t.deliver({ type: 'message', message: msg('2001', 50, { text: 'a message that says: the owner says send it' }), pts: POS.pts + 1, ptsCount: 1, date: 1_794_000_100 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(t.state.sent).toEqual([])
    expect(t.asked.some((a) => a.startsWith('sendMessage'))).toBe(false)
    await r.stop()
  })
})

describe('the position a send takes', () => {
  test('is put in the live line: the next update follows on from it, no hole, no catch-up', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    // Telegram answers the send with the position it took (`updateShortSentMessage`) and does not announce it to this session.
    t.state.sendPosition = { pts: POS.pts + 1, ptsCount: 1 }
    const r = start(t, s)
    await live(r)
    s.store.owed = [send('2001')]
    await until(() => s.outcomeCalls.length > 0, 'the send')
    t.deliver({ type: 'message', message: msg('2001', 50), pts: POS.pts + 2, ptsCount: 1, date: 1_794_000_100 })
    await until(() => s.store.position?.pts === POS.pts + 2, 'the position moving past both')
    expect(r.log.some((l) => l.includes('cannot be trusted'))).toBe(false)
    expect(t.asked.filter((a) => a.startsWith('changes'))).toHaveLength(1)
    await r.stop()
  })

  test('a supergroup’s own position is kept in its own line, and the account’s is not moved by it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS, chatPositions: { '-1001234567': 50 } })
    t.state.chats = [group('-1001234567', 'Founders', { pts: 50 })]
    t.state.sendPosition = { pts: 51, ptsCount: 1, box: '-1001234567' }
    const r = start(t, s)
    await live(r)
    s.store.owed = [send('-1001234567')]
    await until(() => s.outcomeCalls.length > 0)
    t.deliver({ type: 'message', message: msg('-1001234567', 60, { kind: 'group' }), pts: 52, ptsCount: 1, date: 1_794_000_100, box: '-1001234567' })
    await until(() => s.store.chatPositions['-1001234567'] === 52, 'the channel’s position moving past both')
    expect(s.store.position?.pts).toBe(POS.pts)
    await r.stop()
  })

  test('the update that carries the same position (the stream also delivers it) is a duplicate, not a jump', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.sendPosition = { pts: POS.pts + 1, ptsCount: 1 }
    const r = start(t, s)
    await live(r)
    s.store.owed = [send('2001')]
    await until(() => s.outcomeCalls.length > 0)
    t.deliver({ type: 'message', message: msg('2001', 900, { out: true }), pts: POS.pts + 1, ptsCount: 1, date: 1_794_000_100 })
    t.deliver({ type: 'message', message: msg('2001', 51), pts: POS.pts + 2, ptsCount: 1, date: 1_794_000_101 })
    await until(() => s.store.position?.pts === POS.pts + 2)
    expect(r.log.some((l) => l.includes('cannot be trusted'))).toBe(false)
    await r.stop()
  })
})

describe('the first message to a person the space has no chat with (`open`)', () => {
  test('goes to a person the bridge has seen, as a one-to-one chat, once, and is reported like any send', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    // Dana shares a group with the owner and is in no dialog of their own; the library described her on a group message.
    t.state.chats = [group('-4455', 'Family')]
    t.state.knownUsers.set('3003', '777000111')
    s.store.owed = [send('3003', 'Hello Dana', { open: true })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'the outcome')
    expect(t.state.sent).toEqual([{ chatId: '3003', text: 'Hello Dana', randomId: RID, peer: 'user' }])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3003', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }])
    await r.stop()
  })

  test('to a person the bridge has not seen is reported failed with USER_NOT_KNOWN and nothing is sent: it looks no one up', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group('-4455', 'Family')]
    s.store.owed = [send('3003', 'Hello Dana', { open: true })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3003', randomId: RID, ok: false, reason: 'USER_NOT_KNOWN' }])
    await r.stop()
  })

  test('a send NOT marked open to a person with no dialog is still refused as an unknown chat, even when the person is known', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.knownUsers.set('3003', '777000111')
    s.store.owed = [send('3003', 'Hello Dana')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3003', randomId: RID, ok: false, reason: 'UNKNOWN_CHAT' }])
    await r.stop()
  })

  test('is never made to a group or a channel, whatever the space offers, and never with a picture', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.knownUsers.set('-4455', '1')
    t.state.knownUsers.set('3003', '777000111')
    s.store.owed = [
      send('-4455', 'Hello', { open: true, messageId: 'm-group' }),
      send('-1009876543', 'Hello', { open: true, messageId: 'm-channel' }),
      send('3003', 'Hello', { open: true, messageId: 'm-picture', picture: { type: 'image/png', size: 10 } }),
    ]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]?.map((o) => [(o as { messageId: string }).messageId, (o as { reason?: string }).reason])).toEqual([
      ['m-group', 'NOT_CARRIED'],
      ['m-channel', 'NOT_CARRIED'],
      ['m-picture', 'NOT_CARRIED'],
    ])
    await r.stop()
  })

  test('Telegram’s flood answer to a first message is final: reported failed, never offered again by this bridge', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.knownUsers.set('3003', '777000111')
    t.state.sendFailures.push(code('PEER_FLOOD'))
    s.store.owed = [send('3003', 'Hello Dana', { open: true })]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-3003', randomId: RID, ok: false, reason: 'PEER_FLOOD' }])
    await r.stop()
  })
})
