import { describe, expect, test } from 'bun:test'
import type { TelegramOwed } from '../../inbox/src/telegram/wire'
import { SEND_FETCH_TIMEOUT_MS, SEND_TIMEOUT_MS, SEND_UPLOAD_TIMEOUT_MS, TELEGRAM_CAPTION_MAX, TELEGRAM_PICTURE_MAX_BYTES } from '../../inbox/src/telegram/wire'
import { Permanent, Retryable } from '../src/space'
import { SendUnanswered } from '../src/sync'
import { ACCOUNT, channel, chat, fakeClock, fakeSpace, fakeTelegram, group, POS, SERVICE, until } from './fakes'
import { start } from './run'

/**
 * At the bridge's two adapters: a send that carries a picture. The bridge fetches the picture on the door's seventh call, checks it by its own first bytes, uploads it to
 * Telegram and sends it as a photo, the words as its caption, under the random id the space stored. It never sends what the space did not offer, never to Telegram's service chat or the owner's Saved Messages, never into a
 * channel; a refused fetch sends nothing; an upload or a send that does not finish ends the process (nothing outward-facing has happened for an upload, and the space offers the send again under the same random id).
 * Nothing here talks to a real Telegram: what it does with a photo, a repeat under one key and a caption at the limit is the hand test (the probe's `send-picture`).
 */

const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
const code = (errorMessage: string) => Object.assign(new Error(`400: ${errorMessage}`), { errorMessage })
const RID = '4611686018427387000'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46])
type Send = Extract<TelegramOwed, { kind: 'send' }>
const picSend = (chatId: string, text = 'The red box.', over: Partial<Send> = {}, bytes: Uint8Array = PNG, type: 'image/png' | 'image/jpeg' = 'image/png'): Send => ({
  kind: 'send',
  messageId: `m-${chatId}`,
  chatId,
  text,
  randomId: RID,
  picture: { type, size: bytes.length },
  ...over,
})
/** The space holds the picture of a send, as the door's seventh call answers it for the offer it was given. */
const holds = (s: ReturnType<typeof fakeSpace>, send: Send, bytes: Uint8Array = PNG) => s.store.pictures.set(`${send.messageId}:${send.randomId}`, bytes)

describe('a send that carries a picture', () => {
  test('is fetched, uploaded and sent as a photo, in that order, to exactly the chat offered, the words as its caption, under the stored random id; the outcome is the message id Telegram gave', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001', 'The red box is the bug.')
    holds(s, send)
    s.store.owed = [send]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'the outcome')
    expect(s.pictureCalls).toEqual([{ messageId: 'm-2001', randomId: RID }])
    expect(t.asked.filter((a) => /uploadPicture|sendPhoto|sendMessage/.test(a))).toEqual(['uploadPicture', `sendPhoto 2001 randomId=${RID}`])
    expect(t.state.uploaded.map((u) => u.bytes)).toEqual([PNG])
    expect(t.state.sentPhotos).toEqual([{ chatId: '2001', caption: 'The red box is the bug.', randomId: RID, peer: 'user', bytes: PNG }])
    expect(t.state.sent).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }])
    // Settled, so not fetched or sent again.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.state.sentPhotos).toHaveLength(1)
    expect(s.pictureCalls).toHaveLength(1)
    await r.stop()
  })

  test('a JPEG goes the same way; a picture with no words goes with an empty caption; a group is sent to by the call its kind takes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana'), group('-4455', 'Family'), group('-1001234567', 'Founders', { pts: 5 })]
    const a = picSend('2001', '', {}, JPEG, 'image/jpeg')
    const b = picSend('-4455', 'for the family')
    const c = picSend('-1001234567', 'for the founders')
    for (const x of [a, b, c]) holds(s, x, x === a ? JPEG : PNG)
    s.store.owed = [a, b, c]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sentPhotos.map((x) => [x.chatId, x.peer, x.caption])).toEqual([
      ['2001', 'user', ''],
      ['-4455', 'chat', 'for the family'],
      ['-1001234567', 'channel', 'for the founders'],
    ])
    expect(t.state.sentPhotos[0]?.bytes).toEqual(JPEG)
    expect(s.outcomeCalls[0]?.every((o) => o.ok)).toBe(true)
    await r.stop()
  })

  test('a picture and the words pressed after it arrive in that order', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const first = picSend('2001', 'see the red box', { messageId: 'first' })
    const second: Send = { kind: 'send', messageId: 'second', chatId: '2001', text: 'did you see it?', randomId: '4611686018427387001' }
    holds(s, first)
    s.store.owed = [first, second]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.asked.filter((a) => /^(uploadPicture|sendPhoto|sendMessage)/.test(a)).map((a) => a.split(' ')[0])).toEqual(['uploadPicture', 'sendPhoto', 'sendMessage'])
    expect(s.outcomeCalls[0]?.map((o) => (o.kind === 'send' ? o.messageId : ''))).toEqual(['first', 'second'])
    await r.stop()
  })

  test('the log names no caption, no chat and no key', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001', 'a private caption')
    holds(s, send)
    s.store.owed = [send]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    const log = r.log.join('\n')
    for (const secret of ['a private caption', 'Dana', RID, 'PNG']) expect(log).not.toContain(secret)
    await r.stop()
  })

  test('a send queued behind a slow picture is not started once its own offer has run out: the space said how long it had left, counted from when the bridge asked', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana'), chat('2002', 'Eli'), chat('2003', 'Fay')]
    const slow = picSend('2001', 'the slow one', { leftMs: 300_000 })
    // Offered five minutes ago for the most part, so a few seconds left; and one with ten minutes' worth, as a send first offered in this very pass would not have, but a later change of the limit could.
    const late: Send = { kind: 'send', messageId: 'late', chatId: '2002', text: 'too late now', randomId: '4611686018427387001', leftMs: 300_000 }
    const roomy: Send = { kind: 'send', messageId: 'roomy', chatId: '2003', text: 'still in time', randomId: '4611686018427387002', leftMs: 600_000 }
    holds(s, slow)
    s.store.owed = [slow, late, roomy]
    // The space stops offering `late` once its time is up; the first pass is what is under test.
    const realWork = s.space.work
    s.space.work = async (...args) => {
      const work = await realWork(...args)
      if (t.state.sentPhotos.length > 0) work.owed = work.owed.filter((o) => !(o.kind === 'send' && o.messageId === 'late'))
      return work
    }
    // The picture takes six minutes to fetch (the fake clock moves while it does).
    const base = fakeClock()
    const clock = {
      ...base,
      timeout: async <T,>(work: Promise<T>, _ms: number, what: string): Promise<T> => {
        if (what === 'a picture fetch') base.t += 6 * 60_000
        return work
      },
    }
    const r = start(t, s, { clock })
    await live(r)
    await until(() => t.state.sent.length > 0 && t.state.sentPhotos.length > 0, 'the sends that were in time')
    expect(t.state.sent.map((x) => x.chatId)).toEqual(['2003'])
    expect(t.state.sentPhotos.map((x) => x.chatId)).toEqual(['2001'])
    expect(r.log.some((l) => l.includes('its offer ran out'))).toBe(true)
    await r.stop()
  })
})

describe('what the bridge will not send', () => {
  test('a channel, Telegram’s service chat and Saved Messages: failed or refused before anything is fetched, uploaded or sent', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat(SERVICE, 'Telegram'), chat(ACCOUNT, 'Me'), channel('-1009876543', 'Status', { pts: 5 })]
    const sends = [picSend(SERVICE), picSend(ACCOUNT), picSend('-1009876543')]
    for (const x of sends) holds(s, x)
    s.store.owed = sends
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.pictureCalls).toEqual([])
    expect(t.state.uploaded).toEqual([])
    expect(t.state.sentPhotos).toEqual([])
    expect(s.outcomeCalls[0]).toEqual([
      { kind: 'send', messageId: `m-${SERVICE}`, randomId: RID, ok: false, reason: 'NOT_CARRIED' },
      { kind: 'send', messageId: `m-${ACCOUNT}`, randomId: RID, ok: false, reason: 'NOT_CARRIED' },
      { kind: 'send', messageId: 'm--1009876543', randomId: RID, ok: false, reason: 'CHAT_WRITE_FORBIDDEN' },
    ])
    await r.stop()
  })

  test('a caption past 1,024 characters, a picture the offer describes as neither PNG nor JPEG, an empty one and one past ten megabytes are failed for good, before the fetch; a caption of exactly 1,024 goes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const long = picSend('2001', 'x'.repeat(TELEGRAM_CAPTION_MAX + 1), { messageId: 'long' })
    const gif = picSend('2001', '', { messageId: 'gif', picture: { type: 'image/gif' as never, size: 5 } })
    const empty = picSend('2001', '', { messageId: 'empty', picture: { type: 'image/png', size: 0 } })
    const big = picSend('2001', '', { messageId: 'big', picture: { type: 'image/png', size: TELEGRAM_PICTURE_MAX_BYTES + 1 } })
    const exact = picSend('2001', 'y'.repeat(TELEGRAM_CAPTION_MAX), { messageId: 'exact' })
    holds(s, exact)
    s.store.owed = [long, gif, empty, big, exact]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(s.outcomeCalls[0]).toEqual([
      { kind: 'send', messageId: 'long', randomId: RID, ok: false, reason: 'MEDIA_CAPTION_TOO_LONG' },
      { kind: 'send', messageId: 'gif', randomId: RID, ok: false, reason: 'BAD_PICTURE' },
      { kind: 'send', messageId: 'empty', randomId: RID, ok: false, reason: 'BAD_PICTURE' },
      { kind: 'send', messageId: 'big', randomId: RID, ok: false, reason: 'BAD_PICTURE' },
      { kind: 'send', messageId: 'exact', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) },
    ])
    expect(s.pictureCalls.map((c) => c.messageId)).toEqual(['exact'])
    await r.stop()
  })

  test('bytes the space gives that are not a PNG or a JPEG by their own first bytes, or not the length offered, are never uploaded: reported failed', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const html = new TextEncoder().encode('<script>alert(1)</script>')
    const wrongKind = picSend('2001', '', { messageId: 'html', picture: { type: 'image/png', size: html.length } })
    const wrongSize = picSend('2001', '', { messageId: 'short', picture: { type: 'image/png', size: PNG.length + 1 } })
    const asJpeg = picSend('2001', '', { messageId: 'swap', picture: { type: 'image/jpeg', size: PNG.length } })
    holds(s, wrongKind, html)
    holds(s, wrongSize, PNG)
    holds(s, asJpeg, PNG)
    s.store.owed = [wrongKind, wrongSize, asJpeg]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.uploaded).toEqual([])
    expect(s.outcomeCalls[0]?.map((o) => (o.kind === 'send' && !o.ok ? o.reason : 'ok'))).toEqual(['BAD_PICTURE', 'BAD_PICTURE', 'BAD_PICTURE'])
    await r.stop()
  })
})

describe('the fetch', () => {
  test('a send the space no longer offers (it refuses the picture) sends nothing and reports nothing', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    s.store.owed = [picSend('2001')] // the space holds no picture for it: its seventh call refuses
    const r = start(t, s)
    await live(r)
    await until(() => s.pictureCalls.length > 0, 'the fetch')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t.state.uploaded).toEqual([])
    expect(t.state.sentPhotos).toEqual([])
    expect(s.outcomeCalls).toEqual([])
    expect(r.log.join('\n')).toContain('no longer offering')
    await r.stop()
  })

  test('a space that does not answer is a passing trouble: nothing is sent or reported, the process stays up, and the next offer fetches again and sends', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    s.failures.push(new Retryable('picture', 'could not reach it'))
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0, 'the outcome after the retry')
    expect(s.calls.filter((c) => c.call === 'picture')).toHaveLength(2)
    expect(t.state.sentPhotos).toHaveLength(1)
    await r.stop()
  })

  test('a fetch the clock gave up on is the same passing trouble, not an exit', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    let timedOut = 0
    const clock = {
      ...fakeClock(),
      timeout: async <T,>(work: Promise<T>, ms: number, what: string): Promise<T> => {
        if (what === 'a picture fetch' && timedOut++ === 0) {
          expect(ms).toBe(SEND_FETCH_TIMEOUT_MS)
          return Promise.reject(new Error('a picture fetch got no answer'))
        }
        return work
      },
    }
    const r = start(t, s, { clock })
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sentPhotos).toHaveLength(1)
    await r.stop()
  })

  test('a refusal that is the bridge’s own bug (permanent) ends the process, as it does anywhere else', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    s.failures.push(new Permanent('picture', 422, 'bad query'))
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(Permanent)
    expect(t.state.uploaded).toEqual([])
  })
})

describe('an upload that does not finish ends the process', () => {
  test('nothing is sent or reported, and the restarted bridge is offered the same send under the same random id and sends it once', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    const clock = {
      ...fakeClock(),
      timeout: async <T,>(work: Promise<T>, ms: number, what: string): Promise<T> => {
        if (what === 'a picture upload') {
          expect(ms).toBe(SEND_UPLOAD_TIMEOUT_MS)
          return Promise.reject(new Error('a picture upload got no answer'))
        }
        return work
      },
    }
    const first = start(t, s, { clock })
    await expect(first.done).rejects.toBeInstanceOf(SendUnanswered)
    expect(first.log.join('\n')).toContain('upload did not finish')
    expect(s.outcomeCalls).toEqual([])
    expect(t.state.sentPhotos).toEqual([])

    const second = start(t, s)
    await live(second)
    await until(() => s.outcomeCalls.length > 0, 'the outcome after the restart')
    expect(t.state.sentPhotos.map((x) => x.randomId)).toEqual([RID])
    expect(s.outcomeCalls).toEqual([[{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }]])
    await second.stop()
  })

  test('so does an upload that fails with no code from Telegram (a dropped connection); one that carries a permanent code is reported failed with it; one that carries a code that is not final is left for the next offer', async () => {
    const dropped = fakeTelegram()
    const s1 = fakeSpace({ position: POS })
    dropped.state.chats = [chat('2001', 'Dana')]
    const a = picSend('2001')
    holds(s1, a)
    s1.store.owed = [a]
    dropped.state.uploadFailures = [new Error('connection dropped')]
    await expect(start(dropped, s1).done).rejects.toBeInstanceOf(SendUnanswered)
    expect(s1.outcomeCalls).toEqual([])

    const refused = fakeTelegram()
    const s2 = fakeSpace({ position: POS })
    refused.state.chats = [chat('2001', 'Dana')]
    holds(s2, a)
    s2.store.owed = [a]
    refused.state.uploadFailures = [code('PHOTO_EXT_INVALID')]
    const r2 = start(refused, s2)
    await live(r2)
    await until(() => s2.outcomeCalls.length > 0)
    expect(s2.outcomeCalls[0]).toEqual([{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: false, reason: 'PHOTO_EXT_INVALID' }])
    expect(refused.state.sentPhotos).toEqual([])
    await r2.stop()

    const flood = fakeTelegram()
    const s3 = fakeSpace({ position: POS })
    flood.state.chats = [chat('2001', 'Dana')]
    holds(s3, a)
    s3.store.owed = [a]
    flood.state.uploadFailures = [code('FLOOD_WAIT_30')]
    const r3 = start(flood, s3)
    await live(r3)
    await until(() => s3.outcomeCalls.length > 0, 'the send after the second offer')
    expect(s3.outcomeCalls[0]?.[0]).toMatchObject({ ok: true })
    await r3.stop()
  })
})

describe('the photo’s send', () => {
  test('Telegram’s answers that mean nothing went out are reported failed with their code: a group that forbids pictures, a picture too tall', async () => {
    for (const reason of ['CHAT_SEND_PHOTOS_FORBIDDEN', 'PHOTO_INVALID_DIMENSIONS', 'MEDIA_CAPTION_TOO_LONG', 'USER_IS_BLOCKED']) {
      const t = fakeTelegram()
      const s = fakeSpace({ position: POS })
      t.state.chats = [chat('2001', 'Dana')]
      const send = picSend('2001')
      holds(s, send)
      s.store.owed = [send]
      t.state.photoFailures = [code(reason)]
      const r = start(t, s)
      await live(r)
      await until(() => s.outcomeCalls.length > 0)
      expect(s.outcomeCalls[0], reason).toEqual([{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: false, reason }])
      await r.stop()
    }
  })

  test('a photo whose answer was lost ends the process, reports nothing, and is sent again under the same random id after the restart: Telegram holds one message', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    t.state.photoFailures = [Object.assign(new Error('timed out'), { lost: true })]
    const first = start(t, s)
    await expect(first.done).rejects.toBeInstanceOf(SendUnanswered)
    expect(s.outcomeCalls).toEqual([])
    expect(t.state.sentPhotos).toHaveLength(1)

    const second = start(t, s)
    await live(second)
    await until(() => s.outcomeCalls.length > 0)
    expect(t.state.sentPhotos.map((x) => x.randomId)).toEqual([RID, RID])
    expect(t.state.sentIds.size).toBe(1)
    expect(s.outcomeCalls).toEqual([[{ kind: 'send', messageId: 'm-2001', randomId: RID, ok: true, telegramId: 900, at: expect.any(String) }]])
    await second.stop()
  })

  test('a photo send the clock gave up on ends the process even though the request may still be pending in the library', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    const clock = {
      ...fakeClock(),
      timeout: async <T,>(work: Promise<T>, ms: number, what: string): Promise<T> => {
        if (what === 'a send') {
          expect(ms).toBe(SEND_TIMEOUT_MS)
          return Promise.reject(new Error('a send took too long'))
        }
        return work
      },
    }
    const r = start(t, s, { clock })
    await expect(r.done).rejects.toBeInstanceOf(SendUnanswered)
    expect(s.outcomeCalls).toEqual([])
  })

  test('an answer the bridge cannot read ends the process too', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    t.state.photoFailures = [new Error('Telegram answered a photo in a shape the bridge cannot read')]
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(SendUnanswered)
  })

  test('the position the photo took is put in the live line like a message’s: the stream’s copy of it does not look like a hole', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    t.state.sendPosition = { pts: POS.pts + 1, ptsCount: 1 }
    const send = picSend('2001')
    holds(s, send)
    s.store.owed = [send]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.length > 0)
    t.deliver({ type: 'pts', pts: POS.pts + 2, ptsCount: 1, date: 1_794_000_100 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(r.log.join('\n')).not.toContain('cannot be trusted')
    await r.stop()
  })
})
