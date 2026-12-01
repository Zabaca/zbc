import { describe, expect, test } from 'bun:test'
import { TELEGRAM_SMALL_FILE_MAX_BYTES, TELEGRAM_VIDEO_MAX_BYTES, type TelegramOwed } from '../../inbox/src/telegram/wire'
import { mediaOf, messageOf } from '../src/mapping'
import { LoginEndedError } from '../src/port'
import { Permanent } from '../src/space'
import { ACCOUNT, channel, chat, fakeClock, fakeSpace, fakeTelegram, group, msg, NOW, POS, SERVICE, until } from './fakes'
import { start } from './run'

/**
 * PHOTOS AND VOICE NOTES, at the bridge's two adapters. A message goes out as it always did, with its file named (kind, size, declared type, length) and no bytes. The space then owes the bridge the bytes
 * of the photos and voice notes it wants; the bridge reads the message again, downloads the file within the 10 MB limit and hands it over on the media call. A file it cannot get is reported so the space stops
 * asking; nothing here ever touches the message, never fetches from Telegram's service chat, Saved Messages or a channel, and never uploads anything TO Telegram. What this cannot show is Telegram: that
 * `downloadMedia` returns a photo's or a voice note's bytes is the hand test.
 */

const live = (r: ReturnType<typeof start>) => until(() => r.log.includes('live'), 'the bridge going live')
type Media = Extract<TelegramOwed, { kind: 'media' }>
const media = (chatId: string, id: number, mediaKind: Media['mediaKind'] = 'photo'): Media => ({ kind: 'media', chatId, id, mediaKind })
const BYTES = new Uint8Array([1, 2, 3, 4, 5])
const code = (errorMessage: string) => Object.assign(new Error(`400: ${errorMessage}`), { errorMessage })

describe('the message carries its file’s facts, never its bytes', () => {
  test('a pushed photo and voice note name their kind, size, type and length', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana')]
    const r = start(t, s)
    await live(r)
    t.deliver({
      type: 'message',
      message: msg('2001', 5, { text: '[Photo]', media: { kind: 'photo', size: 2048, mime: 'image/jpeg' } }),
      pts: POS.pts + 1,
      ptsCount: 1,
      date: POS.date + 1,
    })
    t.deliver({
      type: 'message',
      message: msg('2001', 6, { text: '[Voice note]', media: { kind: 'voice', size: 9000, mime: 'audio/ogg', seconds: 12 } }),
      pts: POS.pts + 2,
      ptsCount: 1,
      date: POS.date + 2,
    })
    await until(() => s.pushes.flatMap((p) => p.messages).length === 2, 'both messages')
    const sent = s.pushes.flatMap((p) => p.messages)
    expect(sent.map((m) => m.media)).toEqual([
      { kind: 'photo', size: 2048, mime: 'image/jpeg' },
      { kind: 'voice', size: 9000, mime: 'audio/ogg', seconds: 12 },
    ])
    expect(JSON.stringify(s.pushes)).not.toContain('"bytes"')
    expect(t.state.fetched).toEqual([])
    await r.stop()
  })

  test('mapping: a photo’s size is its largest version’s, a voice note is told from other audio, and media with no file or a self-destructing one carries none', () => {
    const photo = { className: 'MessageMediaPhoto', photo: { sizes: [{ className: 'PhotoStrippedSize' }, { className: 'PhotoSize', size: 800 }, { className: 'PhotoSizeProgressive', sizes: [500, 1200, 90_000] }] } }
    expect(mediaOf(photo)).toEqual({ kind: 'photo', size: 90_000, mime: 'image/jpeg' })
    expect(mediaOf({ className: 'MessageMediaPhoto', photo: { sizes: [{ className: 'PhotoStrippedSize' }] } })).toEqual({ kind: 'photo', mime: 'image/jpeg' })
    const doc = (attributes: unknown[], extra: object = {}) => ({ className: 'MessageMediaDocument', document: { size: 5000, mimeType: 'audio/ogg', attributes, ...extra } })
    expect(mediaOf(doc([{ className: 'DocumentAttributeAudio', voice: true, duration: 12.4 }]))).toEqual({ kind: 'voice', size: 5000, mime: 'audio/ogg', seconds: 12 })
    expect(mediaOf(doc([{ className: 'DocumentAttributeAudio', voice: false, duration: 200 }]))?.kind).toBe('audio')
    expect(mediaOf(doc([{ className: 'DocumentAttributeVideo', duration: 3 }]))?.kind).toBe('video')
    expect(mediaOf(doc([{ className: 'DocumentAttributeSticker' }]))?.kind).toBe('sticker')
    expect(mediaOf(doc([{ className: 'DocumentAttributeAnimated' }]))?.kind).toBe('gif')
    expect(mediaOf(doc([]))?.kind).toBe('file')
    // A bad declared type is dropped, not passed on; a size that is not a number is dropped.
    expect(mediaOf(doc([], { mimeType: 'x y' }))).toEqual({ kind: 'file', size: 5000 })
    expect(mediaOf({ className: 'MessageMediaGeo' })).toBeNull()
    expect(mediaOf({ className: 'MessageMediaWebPage' })).toBeNull()
    expect(mediaOf(undefined)).toBeNull()
    expect(mediaOf({ ...photo, ttlSeconds: 10 })).toBeNull()
  })

  test('mapping: a message maps its media, and a file’s name is never carried', () => {
    const m = messageOf(
      {
        className: 'Message',
        id: 7,
        peerId: { className: 'PeerUser', userId: 2001 },
        date: 1_794_000_000,
        message: '',
        media: { className: 'MessageMediaDocument', document: { size: 10, mimeType: 'application/pdf', attributes: [{ className: 'DocumentAttributeFilename', fileName: '../../etc/passwd' }] } },
      },
      new Map([['2001', { className: 'User', id: 2001, firstName: 'Dana' }]]),
      new Map(),
    )
    expect(m?.text).toBe('[File]')
    expect(m?.media).toEqual({ kind: 'file', size: 10, mime: 'application/pdf' })
    expect(JSON.stringify(m)).not.toContain('passwd')
  })
})

describe('pictures sent as files and videos', () => {
  test('mapping: a picture sent as a file is an image (png, jpeg, webp, heic); a gif sent as a file, a sticker and a pdf are not', () => {
    const doc = (mimeType: string, attributes: unknown[] = []) => ({ className: 'MessageMediaDocument', document: { size: 5000, mimeType, attributes } })
    for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'IMAGE/PNG']) expect(mediaOf(doc(type))?.kind).toBe('image')
    expect(mediaOf(doc('image/gif'))?.kind).toBe('file')
    // A video sent as a file has no video attribute, only its type: the three the space plays are videos; an avi is a file; a video attribute still wins.
    for (const type of ['video/mp4', 'video/quicktime', 'video/webm', 'VIDEO/MP4']) expect(mediaOf(doc(type))?.kind).toBe('video')
    expect(mediaOf(doc('video/x-msvideo'))?.kind).toBe('file')
    expect(mediaOf(doc('video/mp4', [{ className: 'DocumentAttributeVideo', duration: 3 }]))?.kind).toBe('video')
    expect(mediaOf(doc('video/mp4', [{ className: 'DocumentAttributeAnimated' }]))?.kind).toBe('gif')
    expect(mediaOf(doc('image/webp', [{ className: 'DocumentAttributeSticker' }]))?.kind).toBe('sticker')
    expect(mediaOf(doc('image/png', [{ className: 'DocumentAttributeAnimated' }]))?.kind).toBe('gif')
    expect(mediaOf(doc('application/pdf'))?.kind).toBe('file')
    expect(mediaOf(doc('image/svg+xml'))?.kind).toBe('file')
  })

  test('a video and an image the space owes are fetched and uploaded like a photo', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    t.state.media.set('2001:5', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4, 'video'), media('2001', 5, 'image')]
    const r = start(t, s)
    await live(r)
    await until(() => s.uploads.length === 2, 'both uploads')
    expect(s.uploads.map((u) => u.id).sort()).toEqual([4, 5])
    expect(r.log).toContain('media: a video of a user chat copied')
    await r.stop()
  })
})

describe('the files of messages the space stored before it knew they had any', () => {
  const photo = { kind: 'photo' as const, size: 2048, mime: 'image/jpeg' }

  test('a chat the space names is read for its files: only the messages that carry one are pushed, as a mirror, with the chat marked read; and it is not asked for again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 3 })]
    t.state.history.set('2001', [msg('2001', 1), msg('2001', 2, { text: '[Photo]', media: photo }), msg('2001', 3, { text: 'look at this', media: { kind: 'video', size: 500, mime: 'video/mp4', seconds: 4 } })])
    s.store.mediaRead = ['2001']
    const r = start(t, s)
    await live(r)
    await until(() => s.store.mediaRead.length === 0, 'the chat marked')
    const pushed = s.pushes.filter((p) => p.mediaRead !== undefined)
    expect(pushed).toHaveLength(1)
    expect(pushed[0]?.mirror).toBe(true)
    expect(pushed[0]?.live).toBeUndefined()
    expect(pushed[0]?.mediaRead).toEqual(['2001'])
    expect(pushed[0]?.messages.map((m) => [m.id, m.media?.kind])).toEqual([
      [2, 'photo'],
      [3, 'video'],
    ])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(t.asked.filter((a) => a.startsWith('history 2001'))).toHaveLength(1)
    await r.stop()
  })

  test('a chat with no file is still marked, with a push of no messages', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 1 })]
    t.state.history.set('2001', [msg('2001', 1)])
    s.store.mediaRead = ['2001']
    const r = start(t, s)
    await live(r)
    await until(() => s.store.mediaRead.length === 0, 'the chat marked')
    expect(s.pushes.filter((p) => p.mediaRead !== undefined).map((p) => [p.messages.length, p.mediaRead])).toEqual([[0, ['2001']]])
    await r.stop()
  })

  test('a bot’s chat, a channel, a chat Telegram no longer lists: marked, and never read; the service chat is never touched', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('3001', 'Weather', { bot: true }), channel('-1009876543', 'Status', { pts: 5 }), chat(SERVICE, 'Telegram')]
    t.state.history.set('3001', [msg('3001', 1, { media: photo })])
    s.store.mediaRead = ['3001', '-1009876543', '4444', SERVICE]
    const r = start(t, s)
    await live(r)
    await until(() => s.store.mediaRead.length === 1, 'the three marked')
    expect(s.store.mediaRead).toEqual([SERVICE])
    expect(t.asked.some((a) => a.startsWith('history 3001') || a.startsWith('history -1009876543'))).toBe(false)
    expect(s.pushes.flatMap((p) => p.messages)).toEqual([])
    await r.stop()
  })

  test('a chat that cannot be read is tried again a few times and then marked as done, so it gives its slot up and is not asked for in a loop', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 3 })]
    let reads = 0
    t.tg.history = async () => {
      reads += 1
      throw new Error('connection dropped')
    }
    s.store.mediaRead = ['2001']
    const r = start(t, s)
    await live(r)
    await until(() => r.log.some((l) => l.includes('marked as done')), 'given up')
    await until(() => s.store.mediaRead.length === 0, 'the chat marked')
    const at = reads
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(reads).toBe(at)
    expect(at).toBe(5)
    expect(s.pushes.filter((p) => p.mediaRead !== undefined).map((p) => [p.messages.length, p.mediaRead])).toEqual([[0, ['2001']]])
    await r.stop()
  })

  test('a stale work answer that still names a chat the bridge has read does not queue it for a second read', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 3 })]
    t.state.history.set('2001', [msg('2001', 2, { media: photo })])
    s.store.mediaRead = ['2001']
    // The space keeps naming the chat after the marker was pushed (an answer that crossed the push).
    const work = s.space.work
    s.space.work = async (...a) => {
      const answer = await work(...a)
      return { ...answer, mediaRead: ['2001'] }
    }
    const r = start(t, s)
    await live(r)
    await until(() => s.pushes.some((p) => p.mediaRead !== undefined), 'the chat read')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(t.asked.filter((a) => a.startsWith('history 2001'))).toHaveLength(1)
    await r.stop()
  })

  test('a work request that does not offer a chat for its files makes the bridge read nothing', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 3 })]
    t.state.history.set('2001', [msg('2001', 2, { media: photo })])
    const r = start(t, s)
    await live(r)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(t.asked.some((a) => a.startsWith('history 2001'))).toBe(false)
    await r.stop()
  })
})

describe('what the space owes: a file', () => {
  test('is fetched once for the message the space named, within the limit, and uploaded as the bytes; the work request then stops listing it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 4 })]
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4)]
    const r = start(t, s)
    await live(r)
    await until(() => s.uploads.length > 0, 'the upload')
    expect(t.state.fetched).toEqual([{ chatId: '2001', id: 4, max: TELEGRAM_SMALL_FILE_MAX_BYTES }])
    expect(s.uploads).toEqual([{ chatId: '2001', id: 4, bytes: BYTES }])
    // Settled by the upload: not fetched again by the work requests that follow.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(t.state.fetched).toHaveLength(1)
    expect(s.outcomeCalls).toEqual([])
    await r.stop()
  })

  test('a video is fetched with the video limit (50 MB), and a voice note or a picture with the small one (10 MB)', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    for (const id of [4, 5, 6]) t.state.media.set(`2001:${id}`, [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4, 'video'), media('2001', 5, 'voice'), media('2001', 6, 'image')]
    const r = start(t, s)
    await live(r)
    await until(() => s.uploads.length === 3, 'the three uploads')
    expect(t.state.fetched).toEqual([
      { chatId: '2001', id: 4, max: TELEGRAM_VIDEO_MAX_BYTES },
      { chatId: '2001', id: 5, max: TELEGRAM_SMALL_FILE_MAX_BYTES },
      { chatId: '2001', id: 6, max: TELEGRAM_SMALL_FILE_MAX_BYTES },
    ])
    expect(TELEGRAM_VIDEO_MAX_BYTES).toBe(50 * 1024 * 1024)
    await r.stop()
  })

  test('a file offered again while it is being fetched, or just after it was copied, is not fetched twice', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 4 })]
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4)]
    // The space keeps listing it (a work answer that crossed the upload).
    const media_ = s.space.media
    let relisted = false
    s.space.media = async (...a) => {
      const result = await media_(...a)
      if (!relisted) s.store.owed = [media('2001', 4)]
      relisted = true
      return result
    }
    // A clock that stands still, so the minute a copied file is remembered for does not pass in the many idle sleeps a fake clock makes in a few milliseconds.
    const r = start(t, s, { clock: { ...fakeClock(), now: () => NOW } })
    await live(r)
    await until(() => s.uploads.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(t.state.fetched).toHaveLength(1)
    await r.stop()
  })

  test('a photo and a voice note in a group are fetched by the call their chat takes', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [group('-1001234567', 'Founders', { pts: 5 }), group('-4455', 'Family')]
    t.state.media.set('-1001234567:9', [{ ok: true, bytes: BYTES }])
    t.state.media.set('-4455:3', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('-1001234567', 9, 'voice'), media('-4455', 3)]
    const r = start(t, s)
    await live(r)
    await until(() => s.uploads.length === 2, 'both uploads')
    expect(t.asked.filter((a) => a.startsWith('fetchMedia'))).toEqual(['fetchMedia -1001234567 9', 'fetchMedia -4455 3'])
    await r.stop()
  })

  test('a file Telegram no longer has, and one larger than the limit, are reported so the space stops asking; nothing is uploaded', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [{ ok: false, reason: 'gone' }])
    t.state.media.set('2001:5', [{ ok: false, reason: 'too-large' }])
    s.store.owed = [media('2001', 4), media('2001', 5, 'voice')]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.flat().length === 2, 'both outcomes')
    expect(s.outcomeCalls.flat()).toEqual([
      { kind: 'media', chatId: '2001', id: 4, ok: false, reason: 'gone' },
      { kind: 'media', chatId: '2001', id: 5, ok: false, reason: 'too-large' },
    ])
    expect(s.uploads).toEqual([])
    expect(s.store.owed).toEqual([])
    await r.stop()
  })

  test('a download that fails for a reason that may pass is tried on the next offer, and given up on after five tries; an answer Telegram will not change is given up on at once', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [new Error('connection dropped')])
    t.state.media.set('2001:5', [code('MSG_ID_INVALID')])
    s.store.owed = [media('2001', 4), media('2001', 5)]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.flat().length === 2, 'both given up')
    const outcomes = s.outcomeCalls.flat()
    expect(outcomes).toContainEqual({ kind: 'media', chatId: '2001', id: 5, ok: false, reason: 'gone' })
    expect(outcomes).toContainEqual({ kind: 'media', chatId: '2001', id: 4, ok: false, reason: 'failed' })
    expect(t.state.fetched.filter((f) => f.id === 4)).toHaveLength(5)
    expect(t.state.fetched.filter((f) => f.id === 5)).toHaveLength(1)
    await r.stop()
  })

  test('a space that refuses the upload as no longer wanted (409) is not an error: the bridge goes on; one that says too large (413) is reported', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    t.state.media.set('2001:5', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4), media('2001', 5)]
    s.failures.push(new Permanent('media', 409, 'The space is not waiting for that file.'), new Permanent('media', 413, 'The file is larger than the inbox copies.'))
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.flat().length === 1, 'the 413 reported')
    expect(s.outcomeCalls.flat()).toEqual([{ kind: 'media', chatId: '2001', id: 5, ok: false, reason: 'too-large' }])
    expect(r.log).not.toContain('exit')
    await r.stop()
  })

  test('the space down for an upload is a passing trouble: the file is offered again and fetched again', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4)]
    const { Retryable } = await import('../src/space')
    s.failures.push(new Retryable('media', '503 down'))
    const r = start(t, s)
    await live(r)
    await until(() => s.uploads.length === 1, 'the upload on the second try')
    expect(t.state.fetched.length).toBeGreaterThanOrEqual(2)
    await r.stop()
  })

  test('Telegram’s service chat and Saved Messages are never fetched from, whatever the space offers: reported as gone, nothing asked of Telegram', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat(SERVICE, 'Telegram'), chat(ACCOUNT, 'Me')]
    s.store.owed = [media(SERVICE, 1), media(ACCOUNT, 2)]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.flat().length === 2)
    expect(t.state.fetched).toEqual([])
    expect(t.asked.some((a) => a.startsWith('fetchMedia'))).toBe(false)
    expect(s.outcomeCalls.flat().every((o) => o.kind === 'media' && !o.ok)).toBe(true)
    await r.stop()
  })

  test('a channel’s media is never fetched, even if the space offered it', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [channel('-1009876543', 'Status', { pts: 5 })]
    s.store.owed = [media('-1009876543', 3)]
    const r = start(t, s)
    await live(r)
    await until(() => s.outcomeCalls.flat().length === 1)
    expect(t.state.fetched).toEqual([])
    expect(s.outcomeCalls.flat()).toEqual([{ kind: 'media', chatId: '-1009876543', id: 3, ok: false, reason: 'failed' }])
    await r.stop()
  })

  test('a login that ended while fetching ends the bridge, as everywhere', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    t.state.media.set('2001:4', [new LoginEndedError('AUTH_KEY_UNREGISTERED')])
    s.store.owed = [media('2001', 4)]
    const r = start(t, s)
    await expect(r.done).rejects.toBeInstanceOf(LoginEndedError)
  })

  test('a slow download does not stop the heartbeat: the space is still asked for work while a file is being fetched', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 9 })]
    let release: () => void = () => {}
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    const real = t.tg.fetchMedia
    let started = false
    t.tg.fetchMedia = async (...a) => {
      started = true
      await slow
      return real(...a)
    }
    t.state.media.set('2001:4', [{ ok: true, bytes: BYTES }])
    s.store.owed = [media('2001', 4)]
    const r = start(t, s)
    await live(r)
    await until(() => started, 'the fetch started')
    const before = s.calls.filter((c) => c.call === 'work').length
    await until(() => s.calls.filter((c) => c.call === 'work').length >= before + 2, 'two more work requests during the download')
    release()
    await until(() => s.uploads.length === 1)
    await r.stop()
  })
})
