import { describe, expect, test } from 'bun:test'
import { sniffVoice } from '../src/telegram/media'
import { TEXTS_SMALL_FILE_MAX_BYTES, TEXTS_VIDEO_MAX_BYTES, type TextsFile } from '../src/texts/wire'
import { AGENT, asker, harness, OWNER, STRANGER, TEXTS_BRIDGE } from '../test-support/harness'
import { account, DANA, ELI, group, groupMessage, message, person, push, shortCode } from '../test-support/texts'

/**
 * PICTURES AND VOICE NOTES (decision 39). A text's file is kept as a Telegram file is: the message is stored first with its file named, the bridge is then asked for the bytes (an `owed` item of kind `media`), brings them on
 * the door's `media` call, and the inbox keeps them in the raw-mail bucket and shows them to the owner alone. A photo, a picture sent as a file and a voice note are copied within 10 MB, a video within 50 MB, business senders'
 * and groups' included; everything else is named with its size and left on the phone, and none of it ever touches the message.
 *
 * The seam is the same as the other texts suites': the bridge's door as a function over the real store on a real SQLite and a fake bucket, the space's part for what the owner sees. What this cannot show is the phone
 * (that a download returns the file's bytes, which types it declares) and R2: the hand test.
 */

type H = ReturnType<typeof harness>

const post = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H, over: Record<string, unknown> = { media: true }) => post(h, '/api/work', { account, ...over })
const outcomes = (h: H, list: unknown[]) => post(h, '/api/outcomes', { account, outcomes: list })
const events = (h: H, body: Record<string, unknown>) =>
  post(h, '/api/events', { account, edits: [], deletions: [], ...body })
const upload = (
  h: H,
  chatId: string,
  id: string,
  bytes: Uint8Array,
  query: Record<string, string> = {},
  who: Record<string, unknown> | null = TEXTS_BRIDGE,
) =>
  h.texts(who, `/api/media?${new URLSearchParams({ account: account.id, chat: chatId, id, ...query })}`, undefined, {
    bytes,
  })

// The first bytes of a PNG, a GIF, an Ogg file, an MP4 (audio or video: a box named `ftyp` at byte 4), a WAV and an MP3 with a tag: all the inbox looks at, and all a fake needs to be.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const GIF = new TextEncoder().encode('GIF89a\u0001\u0000\u0001\u0000')
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 9, 9])
const M4A = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0])
const MP4 = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0])
const GP3 = new Uint8Array([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34, 0, 0, 0, 0])
const WAV = new TextEncoder().encode('RIFF$\u0000\u0000\u0000WAVEfmt ')
const MP3 = new TextEncoder().encode('ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000')
const HEIC = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0])
const HTML = new TextEncoder().encode('<script>alert(1)</script>')

const CHAT = 'c-2001'
const withFile = (id: string, file: TextsFile, over: Record<string, unknown> = {}, label = '[Photo]') =>
  message({ id, text: label, file, ...over } as never)
const photo = (id: string, over: Record<string, unknown> = {}) =>
  withFile(id, { kind: 'photo', size: PNG.length, mime: 'image/png' }, over)
const voice = (id: string, over: Record<string, unknown> = {}) =>
  withFile(id, { kind: 'voice', size: OGG.length, mime: 'audio/ogg', seconds: 12 }, over, '[Voice note]')
const video = (id: string, over: Record<string, unknown> = {}) =>
  withFile(id, { kind: 'video', size: MP4.length, mime: 'video/mp4', seconds: 7 }, over, '[Video]')
const image = (id: string, mime: string, over: Record<string, unknown> = {}) =>
  withFile(id, { kind: 'image', size: HEIC.length, mime }, over, '[Photo]')

const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const messageId = (h: H, chatId: string, id: string): string =>
  (h.db.query(`SELECT id FROM message WHERE arrival_key = ?`).get(`${chatId}:${id}`) as { id: string }).id
const row = (h: H, chatId: string, id: string) =>
  h.db.query(`SELECT attachments, raw_key, body FROM message WHERE arrival_key = ?`).get(`${chatId}:${id}`) as {
    attachments: string
    raw_key: string | null
    body: string
  }
const files = (h: H, chatId: string, id: string) =>
  JSON.parse(row(h, chatId, id).attachments) as Array<{
    name: string
    size: number
    mimeType?: string
    tg: { copy: string; why?: string; kind: string; seconds?: number; from?: string }
  }>
const mediaOwed = (h: H) =>
  (h.db.query(`SELECT count(*) AS n FROM setting WHERE key LIKE 'texts-media-owed:%'`).get() as { n: number }).n
type Owed = { kind: string; chatId: string; id: string; mediaKind: string }
const owedMedia = async (h: H) => ((await work(h)).owed as Owed[]).filter((o) => o.kind === 'media')
/** The Durable Object's sweep of files to delete, which it runs after a call that may have left one. */
const sweep = (h: H) => (h.store as unknown as { call(method: string): Promise<number> }).call('sweepTelegramMedia')
const opened = async (h: H, mid: string, how: 'view' | 'download') =>
  h.space().attachment(await asker(OWNER), mid, 0, how)
/** The messages of the one-to-one chat with the number, as the owner's page lists them. */
const history = async (h: H, address = DANA) => {
  const contactId = (
    h.db.query(`SELECT contact_id FROM identity WHERE kind = 'sms' AND address = ?`).get(address) as {
      contact_id: string
    }
  ).contact_id
  const got = await h.space().messagesWith(await asker(OWNER), { contactId })
  if (!got.ok) throw new Error(JSON.stringify(got))
  return got.value.messages
}
const noteOf = async (h: H, id: string) =>
  (await history(h)).find((x) => x.id === messageId(h, CHAT, id))?.attachments?.[0]?.note

describe('the message first, the file after', () => {
  test('a photo is stored with its words and its file named, the bridge is asked for the bytes, and the bytes make a thumbnail the owner can open', async () => {
    const h = harness()
    const pushed = await feed(h, push([person()], [photo('p1', { text: 'look at this' })]))
    expect(pushed.stored).toBe(1)
    // Stored before any byte arrived: the words are there, the file is named as the texts bridge's, and it is owed.
    expect(row(h, CHAT, 'p1').body).toBe('look at this')
    expect(files(h, CHAT, 'p1')).toEqual([
      {
        name: 'Photo.png',
        size: PNG.length,
        mimeType: 'image/png',
        tg: { kind: 'photo', copy: 'owed', from: 'texts' },
      },
    ])
    expect(row(h, CHAT, 'p1').raw_key).toBeNull()
    expect(await owedMedia(h)).toEqual([{ kind: 'media', chatId: CHAT, id: 'p1', mediaKind: 'photo' }])
    expect(await noteOf(h, 'p1')).toBe('Copying from your phone.')
    expect(h.bucket.objects.size).toBe(0)

    const key = `tg/${messageId(h, CHAT, 'p1')}`
    const sent = await upload(h, CHAT, 'p1', PNG)
    expect([sent.status, sent.json]).toEqual([200, { kept: true, size: PNG.length }])
    expect([...h.bucket.objects.keys()]).toEqual([key])
    expect(row(h, CHAT, 'p1').raw_key).toBe(key)
    expect(files(h, CHAT, 'p1')[0]?.tg).toEqual({ kind: 'photo', copy: 'kept', from: 'texts' })
    expect(mediaOwed(h)).toBe(0)
    expect(await owedMedia(h)).toEqual([])

    const m = (await history(h)).find((x) => x.id === messageId(h, CHAT, 'p1'))
    expect(m?.attachments).toEqual([
      { name: 'Photo.png', size: PNG.length, type: 'image/png', picture: true, download: true },
    ])
    const view = await opened(h, messageId(h, CHAT, 'p1'), 'view')
    expect(view.ok && view.value.inline && view.value.type).toBe('image/png')
    expect(view.ok && Array.from(view.value.bytes)).toEqual(Array.from(PNG))
    const saved = await opened(h, messageId(h, CHAT, 'p1'), 'download')
    expect(saved.ok && saved.value).toMatchObject({ type: 'application/octet-stream', inline: false })
  })

  test('only a bridge that says it copies files is asked: one that does not is offered nothing, and the message is stored all the same', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1'), voice('v1')]))
    expect(((await work(h, {})).owed as Owed[]).filter((o) => o.kind === 'media')).toEqual([])
    expect(((await work(h, { sends: true })).owed as Owed[]).filter((o) => o.kind === 'media')).toEqual([])
    expect(await owedMedia(h)).toHaveLength(2)
  })

  test('a voice note is a player in whatever a browser plays: Ogg, an m4a, a wav, an mp3; a 3gp clip and what is not audio are saved and never played', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        ['a', 'b', 'c', 'd', 'e', 'f'].map((id) =>
          withFile(id, { kind: 'voice', size: 50, mime: 'audio/mp4', seconds: 3 }, {}, '[Voice note]'),
        ),
      ),
    )
    const sent: Record<string, Uint8Array> = { a: OGG, b: M4A, c: WAV, d: MP3, e: GP3, f: HTML }
    for (const [id, bytes] of Object.entries(sent)) await upload(h, CHAT, id, bytes)
    const played: Record<string, string | false> = {
      a: 'audio/ogg',
      b: 'audio/mp4',
      c: 'audio/wav',
      d: 'audio/mpeg',
      e: false,
      f: false,
    }
    for (const [id, type] of Object.entries(played)) {
      const view = await opened(h, messageId(h, CHAT, id), 'view')
      expect([id, view.ok && view.value.inline && view.value.type]).toEqual([id, type])
    }
    const listed = (await history(h)).find((x) => x.id === messageId(h, CHAT, 'b'))?.attachments
    expect(listed).toEqual([
      { name: 'Voice note.m4a', size: 16, type: 'audio/mp4', picture: false, download: true, play: true, seconds: 3 },
    ])
    // Whatever it was called, a download is a download.
    const saved = await opened(h, messageId(h, CHAT, 'f'), 'download')
    expect(saved.ok && saved.value).toMatchObject({ type: 'application/octet-stream', inline: false })
  })

  test('sniffVoice tells audio by its first bytes alone', () => {
    expect(sniffVoice(OGG)).toBe('audio/ogg')
    expect(sniffVoice(M4A)).toBe('audio/mp4')
    expect(sniffVoice(WAV)).toBe('audio/wav')
    expect(sniffVoice(MP3)).toBe('audio/mpeg')
    expect(sniffVoice(new Uint8Array([0xff, 0xf1, 0x50, 0x80]))).toBe('audio/aac')
    expect(sniffVoice(new Uint8Array([0xff, 0xfb, 0x90, 0x00]))).toBe('audio/mpeg')
    expect(sniffVoice(GP3)).toBeNull()
    expect(sniffVoice(new TextEncoder().encode('#!AMR\n'))).toBeNull()
    expect(sniffVoice(HTML)).toBeNull()
  })

  test('a gif photo is shown as the gif its bytes are, and a photo whose bytes are not a picture is refused for showing', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        [
          withFile('g1', { kind: 'photo', size: GIF.length, mime: 'image/gif' }),
          withFile('x1', { kind: 'photo', size: HTML.length, mime: 'image/jpeg' }),
        ],
      ),
    )
    expect(files(h, CHAT, 'g1')[0]?.name).toBe('Photo.gif')
    await upload(h, CHAT, 'g1', GIF)
    await upload(h, CHAT, 'x1', HTML)
    const gif = await opened(h, messageId(h, CHAT, 'g1'), 'view')
    expect(gif.ok && gif.value.type).toBe('image/gif')
    expect((await opened(h, messageId(h, CHAT, 'x1'), 'view')).ok).toBe(false)
  })

  test('a heic picture is copied and saved, but not offered as a picture to draw and refused for showing', async () => {
    const h = harness()
    await feed(h, push([person()], [image('h1', 'image/heic')]))
    expect(await owedMedia(h)).toEqual([{ kind: 'media', chatId: CHAT, id: 'h1', mediaKind: 'image' }])
    await upload(h, CHAT, 'h1', HEIC)
    const mid = messageId(h, CHAT, 'h1')
    expect((await history(h)).find((x) => x.id === mid)?.attachments).toEqual([
      { name: 'Image.heic', size: HEIC.length, type: 'image/heic', picture: false, download: true },
    ])
    expect((await opened(h, mid, 'view')).ok).toBe(false)
    const saved = await opened(h, mid, 'download')
    expect(saved.ok && saved.value).toMatchObject({
      type: 'application/octet-stream',
      inline: false,
      name: 'Image.heic',
    })
  })

  test('a video is copied: owed as a video, kept, listed as a player with its length, served as the video its bytes are, never as anything else', async () => {
    const h = harness()
    await feed(h, push([person()], [video('v1'), video('v2')]))
    expect(await owedMedia(h)).toHaveLength(2)
    await upload(h, CHAT, 'v1', MP4)
    await upload(h, CHAT, 'v2', HTML)
    expect((await history(h)).find((x) => x.id === messageId(h, CHAT, 'v1'))?.attachments).toEqual([
      {
        name: 'Video.mp4',
        size: MP4.length,
        type: 'video/mp4',
        picture: false,
        download: true,
        video: true,
        seconds: 7,
      },
    ])
    const ok = await opened(h, messageId(h, CHAT, 'v1'), 'view')
    expect(ok.ok && ok.value).toMatchObject({ type: 'video/mp4', inline: true })
    expect((await opened(h, messageId(h, CHAT, 'v2'), 'view')).ok).toBe(false)
  })

  test('a business sender’s picture is copied like anyone’s: nothing is kept out for its kind', async () => {
    const h = harness()
    await feed(h, push([shortCode()], [photo('b1', { chatId: 'c-5501' }), voice('b2', { chatId: 'c-5501' })]))
    expect(await owedMedia(h)).toHaveLength(2)
    expect((await upload(h, 'c-5501', 'b1', PNG)).status).toBe(200)
    expect(row(h, 'c-5501', 'b1').raw_key).toBe(`tg/${messageId(h, 'c-5501', 'b1')}`)
    const view = await opened(h, messageId(h, 'c-5501', 'b1'), 'view')
    expect(view.ok && view.value.type).toBe('image/png')
  })

  test('a photo in a group is copied too, and the file is the message’s, not the sender’s', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group()],
        [
          groupMessage({
            id: 'gp1',
            text: '[Photo]',
            sender: ELI,
            file: { kind: 'photo', mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(await owedMedia(h)).toEqual([{ kind: 'media', chatId: 'g-9001', id: 'gp1', mediaKind: 'photo' }])
    expect((await upload(h, 'g-9001', 'gp1', PNG)).status).toBe(200)
    expect(row(h, 'g-9001', 'gp1').raw_key).toBe(`tg/${messageId(h, 'g-9001', 'gp1')}`)
  })
})

describe('what stays on the phone, and the line that says so', () => {
  test('a document, a contact card and a map are named with their size and never asked for; the line says to open them on the phone', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        [
          withFile('f1', { kind: 'file', size: 4_000, mime: 'application/pdf' }, {}, '[File]'),
          withFile('f2', { kind: 'file', size: 90, mime: 'text/x-vcard' }, {}, '[Contact]'),
          message({ id: 'l1', text: '[Location]' }),
        ],
      ),
    )
    expect(await owedMedia(h)).toEqual([])
    expect(files(h, CHAT, 'f1')[0]).toEqual({
      name: 'File',
      size: 4_000,
      mimeType: 'application/pdf',
      tg: { kind: 'file', copy: 'left', why: 'kind', from: 'texts' },
    })
    expect(await noteOf(h, 'f1')).toBe('Not copied here. Open it on your phone.')
    expect(row(h, CHAT, 'l1').attachments).toBe('[]')
  })

  test('a photo declared over 10 MB and a video over 50 MB are named, say they are too large, and are not asked for; exactly the limits are copied', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        [
          photo('p1', { file: { kind: 'photo', size: TEXTS_SMALL_FILE_MAX_BYTES + 1, mime: 'image/jpeg' } }),
          photo('p2', { file: { kind: 'photo', size: TEXTS_SMALL_FILE_MAX_BYTES, mime: 'image/jpeg' } }),
          video('v1', { file: { kind: 'video', size: TEXTS_VIDEO_MAX_BYTES + 1, mime: 'video/mp4' } }),
          video('v2', { file: { kind: 'video', size: TEXTS_VIDEO_MAX_BYTES, mime: 'video/mp4' } }),
          video('v3', { file: { kind: 'video', size: 20_588_359, mime: 'video/quicktime' } }),
        ],
      ),
    )
    expect((await owedMedia(h)).map((o) => o.id).sort()).toEqual(['p2', 'v2', 'v3'])
    expect(files(h, CHAT, 'p1')[0]?.tg).toEqual({ kind: 'photo', copy: 'left', why: 'too-large', from: 'texts' })
    expect(await noteOf(h, 'p1')).toBe('Too large to copy. Open it on your phone.')
    expect(await noteOf(h, 'v1')).toBe('Too large to copy. Open it on your phone.')
  })

  test('a file the bridge cannot get is reported, the space stops asking, and the line under the message says why; the message is untouched', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1', { text: 'caption' }), voice('v1'), photo('p2')]))
    expect(await owedMedia(h)).toHaveLength(3)
    const settled = await outcomes(h, [
      { kind: 'media', chatId: CHAT, id: 'p1', ok: false, reason: 'gone' },
      { kind: 'media', chatId: CHAT, id: 'v1', ok: false, reason: 'failed' },
      { kind: 'media', chatId: CHAT, id: 'p2', ok: false, reason: 'too-large' },
      { kind: 'media', chatId: CHAT, id: 'nope', ok: false, reason: 'gone' },
    ])
    expect(settled).toEqual({ settled: 3, unknown: 1 })
    expect(await owedMedia(h)).toEqual([])
    expect(await noteOf(h, 'p1')).toBe('Your phone no longer has this file. Open the chat on your phone.')
    expect(await noteOf(h, 'v1')).toBe('Could not be copied. Open it on your phone.')
    expect(await noteOf(h, 'p2')).toBe('Too large to copy. Open it on your phone.')
    expect(row(h, CHAT, 'p1').body).toBe('caption')
    // A second report for the same file settles nothing.
    expect(await outcomes(h, [{ kind: 'media', chatId: CHAT, id: 'p1', ok: false, reason: 'gone' }])).toEqual({
      settled: 0,
      unknown: 1,
    })
  })

  test('a file still owed after a week is given up on, so a bridge that never comes back does not leave “Copying” for ever', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    expect(await noteOf(h, 'p1')).toBe('Copying from your phone.')
    h.tick(7 * 86_400_000 + 60_000)
    expect(await owedMedia(h)).toEqual([])
    expect(await noteOf(h, 'p1')).toBe('Could not be copied. Open it on your phone.')
  })
})

describe('the file never blocks the message, and the bridge can only bring what it was asked for', () => {
  test('a bucket that will not take the file leaves the message stored and the file still owed; the next upload works', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    h.bucket.failPut = true
    expect((await upload(h, CHAT, 'p1', PNG)).status).toBe(503)
    expect(row(h, CHAT, 'p1').body).toBe('[Photo]')
    expect(row(h, CHAT, 'p1').raw_key).toBeNull()
    expect(await owedMedia(h)).toHaveLength(1)
    h.bucket.failPut = false
    expect((await upload(h, CHAT, 'p1', PNG)).status).toBe(200)
  })

  test('a file nobody asked for is refused and kept nowhere: not a message that is not stored, not one already kept, not one the space left on the phone, not another phone’s account', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        [
          photo('p1'),
          withFile('f1', { kind: 'file', size: 5, mime: 'application/pdf' }, {}, '[File]'),
          message({ id: 'm1' }),
        ],
      ),
    )
    expect((await upload(h, CHAT, 'nope', PNG)).status).toBe(409)
    expect((await upload(h, CHAT, 'f1', PNG)).status).toBe(409)
    expect((await upload(h, CHAT, 'm1', PNG)).status).toBe(409)
    expect((await upload(h, CHAT, 'p1', PNG, { account: 'phone-2' })).status).toBe(409)
    expect(h.bucket.objects.size).toBe(0)
    expect((await upload(h, CHAT, 'p1', PNG)).status).toBe(200)
    // Already kept: a second upload changes nothing.
    expect((await upload(h, CHAT, 'p1', OGG)).status).toBe(409)
    expect(h.bucket.objects.size).toBe(1)
  })

  test('a body past the largest limit (50 MB) is refused at the door before a byte is read, and nothing is kept', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1', { file: { kind: 'photo' } })]))
    const res = await h.texts(
      TEXTS_BRIDGE,
      `/api/media?${new URLSearchParams({ account: account.id, chat: CHAT, id: 'p1' })}`,
      undefined,
      { bytes: new Uint8Array(0), headers: { 'content-length': String(TEXTS_VIDEO_MAX_BYTES + 1) } },
    )
    expect(res.status).toBe(413)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('the keeper holds a file to the limit of its own kind: a photo over 10 MB is refused and named too large, a video up to 50 MB is kept', async () => {
    const h = harness()
    await feed(
      h,
      push([person()], [photo('p1', { file: { kind: 'photo' } }), video('v1', { file: { kind: 'video' } })]),
    )
    const over = new Uint8Array(TEXTS_SMALL_FILE_MAX_BYTES + 1)
    over.set(PNG)
    expect((await upload(h, CHAT, 'p1', over)).status).toBe(413)
    expect(h.bucket.objects.size).toBe(0)
    expect(await noteOf(h, 'p1')).toBe('Too large to copy. Open it on your phone.')
    const big = new Uint8Array(TEXTS_SMALL_FILE_MAX_BYTES + 1)
    big.set(MP4)
    expect((await upload(h, CHAT, 'v1', big)).status).toBe(200)
    expect(h.bucket.objects.size).toBe(1)
  })

  test('an empty body, and a query that is not a chat and a message, are refused', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    expect((await upload(h, CHAT, 'p1', new Uint8Array(0))).status).toBe(422)
    expect((await upload(h, 'not a chat', 'p1', PNG)).status).toBe(422)
    expect((await upload(h, CHAT, 'a:b', PNG)).status).toBe(422)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('only the texts bridge’s token, by POST: Claude’s, the owner’s and a stranger’s are refused, and a GET is not found', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    for (const who of [AGENT, OWNER, STRANGER]) expect((await upload(h, CHAT, 'p1', PNG, {}, who)).status).toBe(403)
    expect((await upload(h, CHAT, 'p1', PNG, {}, null)).status).toBe(401)
    const get = await h.texts(TEXTS_BRIDGE, '/api/media', undefined, { method: 'GET' })
    expect(get.status).toBe(404)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('a body that is not the length it said is not kept: shorter or longer fails the write, the file stays owed, nothing is left in the bucket', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    const q = new URLSearchParams({ account: account.id, chat: CHAT, id: 'p1' })
    for (const claimed of [PNG.length + 5, PNG.length - 3]) {
      const res = await h.texts(TEXTS_BRIDGE, `/api/media?${q}`, undefined, {
        bytes: PNG,
        headers: { 'content-length': String(claimed) },
      })
      expect(res.status).toBeGreaterThanOrEqual(400)
    }
    expect(h.bucket.objects.size).toBe(0)
    expect(await owedMedia(h)).toHaveLength(1)
  })

  test('at most ten files are asked for at a time, newest first', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person()],
        Array.from({ length: 12 }, (_, i) =>
          photo(`p${i}`, { at: `2026-11-05T10:${String(i).padStart(2, '0')}:00.000Z` }),
        ),
      ),
    )
    const first = await owedMedia(h)
    expect(first).toHaveLength(10)
    for (const o of first) await upload(h, o.chatId, o.id, PNG)
    expect((await owedMedia(h)).length).toBe(2)
  })

  test('a push repeated after a timeout owes the file once', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    const again = await feed(h, push([person()], [photo('p1')]))
    expect(again).toMatchObject({ stored: 0, repeated: 1 })
    expect(mediaOwed(h)).toBe(1)
    expect(await owedMedia(h)).toHaveLength(1)
  })

  test('Claude is never handed a file, and a person of the install who is not the owner is refused too', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1')]))
    await upload(h, CHAT, 'p1', PNG)
    const mid = messageId(h, CHAT, 'p1')
    expect(await h.store.call('readAttachment', mid, 0, 'view', { agent: true })).toMatchObject({
      ok: false,
      status: 403,
    })
    expect((await h.space().attachment(await asker(STRANGER), mid, 0, 'view')).ok).toBe(false)
    expect((await h.space().attachment(await asker(OWNER), mid, 1, 'view')).ok).toBe(false)
  })
})

describe('the chats the bridge is asked to read again for their files (what decisions 36 to 38 stored has only a label)', () => {
  const marked = (h: H) =>
    (h.db.query(`SELECT key FROM setting WHERE key LIKE 'texts-media-read:%'`).all() as { key: string }[]).map((r) =>
      r.key.slice('texts-media-read:'.length),
    )
  const mediaRead = async (h: H) => ((await work(h)).mediaRead ?? []) as string[]

  test('every chat with a conversation is named, only to a bridge that takes files; the push that read it marks it, and it is not named again', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person(), person({ id: 'c-2002', name: 'Eli', address: '+15555550124' })],
        [message({ id: 'm1' }), message({ id: 'm2', chatId: 'c-2002' })],
      ),
    )
    expect(((await work(h, {})).mediaRead ?? []) as string[]).toEqual([])
    expect((await mediaRead(h)).sort()).toEqual(['c-2001', 'c-2002'])
    await feed(h, { ...push([person()], []), mediaRead: [CHAT] })
    expect(marked(h)).toEqual([CHAT])
    expect(await mediaRead(h)).toEqual(['c-2002'])
    await feed(h, {
      ...push([person({ id: 'c-2002', name: 'Eli', address: '+15555550124' })], []),
      mediaRead: ['c-2002'],
    })
    expect(await mediaRead(h)).toEqual([])
    expect((await work(h)).mediaRead).toBeUndefined()
  })

  test('at most five chats at a time, and a chat left out is never named', async () => {
    const h = harness()
    const ids = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7']
    await feed(
      h,
      push(
        ids.map((id, i) => person({ id, name: `P${i}`, address: `+155555501${String(10 + i)}` })),
        ids.map((id) => message({ id: 'm1', chatId: id })),
      ),
    )
    expect(await mediaRead(h)).toHaveLength(5)
    const conv = (h.db.query(`SELECT id FROM conversation WHERE text_chat_id = 'c-1'`).get() as { id: string }).id
    await h.store.call('leaveOutTextChat', conv, 'owner@northfield.example')
    expect(await mediaRead(h)).not.toContain('c-1')
  })

  test('a held message with no file that is pushed again with one is given it, owed, and nothing else of it changes; one that names a file already is left alone', async () => {
    const h = harness()
    await feed(h, push([person()], [message({ id: 'old', text: 'see this\n[Photo]', read: true }), photo('kept')]))
    await upload(h, CHAT, 'kept', PNG)
    expect(row(h, CHAT, 'old').attachments).toBe('[]')

    const again = await feed(h, {
      ...push(
        [person()],
        [
          message({ id: 'old', text: 'CHANGED', file: { kind: 'photo', size: 9, mime: 'image/jpeg' } } as never),
          photo('kept', { file: { kind: 'photo', size: 1, mime: 'image/gif' } }),
        ],
        { mirror: true },
      ),
      mediaRead: [CHAT],
    })
    expect(again).toMatchObject({ stored: 0, repeated: 2 })
    expect(row(h, CHAT, 'old').body).toBe('see this\n[Photo]')
    expect(files(h, CHAT, 'old')[0]).toMatchObject({
      name: 'Photo.jpg',
      tg: { kind: 'photo', copy: 'owed', from: 'texts' },
    })
    expect(await owedMedia(h)).toEqual([{ kind: 'media', chatId: CHAT, id: 'old', mediaKind: 'photo' }])
    // The file already kept is not replaced by what the second push says of it.
    expect(files(h, CHAT, 'kept')[0]).toMatchObject({ size: PNG.length, tg: { copy: 'kept' } })
    expect(await upload(h, CHAT, 'old', PNG).then((r) => r.status)).toBe(200)
  })

  test('a bad list of chats is refused whole', async () => {
    const h = harness()
    for (const bad of [['not a chat'], 'all', Array.from({ length: 201 }, (_, i) => `c-${i}`), [5]]) {
      const res = await h.texts(TEXTS_BRIDGE, '/api/push', { ...push([person()], []), mediaRead: bad })
      expect([JSON.stringify(bad).slice(0, 30), res.status]).toEqual([JSON.stringify(bad).slice(0, 30), 422])
    }
    expect(marked(h)).toEqual([])
  })
})

describe('leaving a chat out takes its files with it', () => {
  test('the objects the chat’s files were kept as are dropped and swept, and what was still owed is not asked for any more', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1'), photo('p2')]))
    await upload(h, CHAT, 'p1', PNG)
    expect(h.bucket.objects.size).toBe(1)
    expect(await owedMedia(h)).toHaveLength(1)
    const conv = (h.db.query(`SELECT id FROM conversation WHERE text_chat_id = ?`).get(CHAT) as { id: string }).id
    const mid = messageId(h, CHAT, 'p1')
    expect(await h.store.call('leaveOutTextChat', conv, 'owner@northfield.example')).toMatchObject({ ok: true })
    expect(mediaOwed(h)).toBe(0)
    expect(await owedMedia(h)).toEqual([])
    expect(h.inbox.telegramMediaToDrop()).toEqual([`tg/${mid}`])
    expect(await sweep(h)).toBe(1)
    expect(h.bucket.objects.size).toBe(0)
    // A file that lands after the chat was left out is not kept.
    expect((await upload(h, CHAT, 'p2', PNG)).status).toBe(409)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('an edit of a picture’s caption keeps the file, and a deletion heard on the phone changes nothing here', async () => {
    const h = harness()
    await feed(h, push([person()], [photo('p1', { text: 'old' })]))
    await upload(h, CHAT, 'p1', PNG)
    await events(h, {
      edits: [{ chatId: CHAT, id: 'p1', text: 'new', at: '2026-11-05T11:00:00Z' }],
      deletions: [{ chatId: CHAT, ids: ['p1'], at: '2026-11-05T11:01:00Z' }],
    })
    expect(row(h, CHAT, 'p1').body).toBe('new')
    expect(files(h, CHAT, 'p1')[0]?.tg.copy).toBe('kept')
    expect(h.bucket.objects.size).toBe(1)
  })
})

describe('the wire', () => {
  test('a push with a file the contract does not know is refused whole', async () => {
    const h = harness()
    for (const file of [
      { kind: 'sticker' },
      { kind: 'photo', size: -1 },
      { kind: 'photo', size: 1.5 },
      { kind: 'photo', mime: 'image' },
      { kind: 'voice', seconds: 'long' },
      'photo',
    ]) {
      const res = await h.texts(TEXTS_BRIDGE, '/api/push', push([person()], [message({ id: 'm1', file } as never)]))
      expect([JSON.stringify(file), res.status]).toEqual([JSON.stringify(file), 422])
    }
    expect(rows(h, `SELECT 1 FROM message`)).toEqual([])
  })

  test('a media outcome that claims success, or names no reason it knows, is refused', async () => {
    const h = harness()
    for (const o of [
      { kind: 'media', chatId: CHAT, id: 'p1', ok: true },
      { kind: 'media', chatId: CHAT, id: 'p1', ok: false, reason: 'because' },
      { kind: 'media', chatId: CHAT, id: 'p1', ok: false },
      { kind: 'media', chatId: 'bad chat', id: 'p1', ok: false, reason: 'gone' },
    ]) {
      const res = await h.texts(TEXTS_BRIDGE, '/api/outcomes', { account, outcomes: [o] })
      expect([JSON.stringify(o), res.status]).toEqual([JSON.stringify(o), 422])
    }
  })

  test('a work request that names a flag that is not true or false is refused', async () => {
    const h = harness()
    for (const flag of ['media', 'pictures']) {
      expect((await h.texts(TEXTS_BRIDGE, '/api/work', { account, [flag]: 'yes' })).status).toBe(422)
    }
  })
})
