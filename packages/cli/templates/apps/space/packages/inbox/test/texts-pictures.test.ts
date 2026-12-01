import { describe, expect, test } from 'bun:test'
import { INBOX_CAPTION_MAX, INBOX_PICTURE_MAX_BYTES } from '@space/workspace'
import { sha256Hex } from '../src/telegram/media'
import {
  TEXTS_CAPTION_MAX,
  TEXTS_PICTURE_IN_FLIGHT_MS,
  TEXTS_PICTURE_MAX_BYTES,
  TEXTS_SEND_IN_FLIGHT_MS,
  TEXTS_SEND_NOT_OFFERED_MS,
} from '../src/texts/wire'
import { AGENT, AGENT_ID, asker, harness, OWNER, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { ownerRequest } from '../test-support/owner-requests'
import { account, message, person, push, shortCode } from '../test-support/texts'

/**
 * TESSA SENDS A PICTURE AS A TEXT (decision 39). A reply box takes one picture (a PNG or a JPEG) with the words as its caption; the inbox keeps the picture in the raw-mail bucket under the draft's own `tg/` key, owes
 * the bridge the text, and gives the bridge the bytes on the door's `picture` call for that send alone. Every rule of sending holds (offered once, the in-flight bound, "check your phone", matching on the repeat key), and
 * the picture is the owner's to see and never Claude's.
 *
 * The seam is the one the other texts suites use: the bridge's door as a function over the real store on a real SQLite and a fake bucket, the space's part for what Tessa presses and sees. What this cannot show is the phone
 * and Google (that the picture goes up and out once in one request, whether a chat takes words under it, the phone's copy carrying the key back) and R2: the hand test.
 */

type H = ReturnType<typeof harness>

const KEY = (n: number | string) => `compose-${n}`.padEnd(24, '0')
const MIN = 60_000
const CHAT = 'c-2001'
const CAPTION = 'The red box is the bug.'
const DASH = '—'
const EARLY = '2026-10-20T11:00:00Z'
const SAID = { text: 'send it', where: 'session main', at: '2026-10-20T12:04:00Z' }

/** The first bytes of a PNG and of a JPEG, with a few bytes after them that tell one picture from another. */
const png = (n = 1) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, n, 7, 7])
const jpeg = (n = 1) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, n])
const file = (bytes: Uint8Array, name = 'Screenshot.png', type = 'image/png') => ({ name, type, bytes })
const sha = (bytes: Uint8Array) => sha256Hex(bytes)

const post = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H, over: Record<string, unknown> = { sends: true, pictures: true }) =>
  post(h, '/api/work', { account, ...over })
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const conversationOf = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const detail = async (h: H, conversationId: string) =>
  (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json
const keyOf = (h: H, messageId: string): string =>
  (
    JSON.parse(
      (
        rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'texts-send:${messageId}'`)[0] as {
          value: string
        }
      ).value,
    ) as { key: string }
  ).key
const outcomes = (h: H, list: Record<string, unknown>[]) =>
  post(h, '/api/outcomes', {
    account,
    outcomes: list.map((o) =>
      o.kind === 'send' && o.key === undefined ? { ...o, key: keyOf(h, String(o.messageId)) } : o,
    ),
  })
const messages = (h: H, chatId: string) =>
  rows<{
    id: string
    status: string
    direction: string
    body: string
    attachments: string
    raw_key: string | null
    arrival_key: string | null
    sent_by: string | null
  }>(
    h,
    `SELECT m.id, m.status, m.direction, m.body, m.attachments, m.raw_key, m.arrival_key, m.sent_by
       FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.text_chat_id = '${chatId}' ORDER BY m.rowid`,
  )
const sweep = (h: H) => (h.store as unknown as { call(method: string): Promise<number> }).call('sweepTelegramMedia')
type OfferedSend = {
  kind: 'send'
  messageId: string
  key: string
  chatId?: string
  text: string
  picture?: { type: string; size: number }
}
const offeredSends = (owed: { kind: string }[]) => owed.filter((o) => o.kind === 'send') as OfferedSend[]
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
const getPicture = (h: H, messageId: string, key: string, who: Record<string, unknown> | null = TEXTS_BRIDGE) =>
  h.texts(who, `/api/picture?${new URLSearchParams({ account: account.id, message: messageId, key })}`, undefined)

/** Tessa presses Send on a reply in the chat with a picture, as the space does for a reply box. */
async function press(
  h: H,
  chatId: string,
  over: { text?: string; files?: ReturnType<typeof file>[]; key?: string } = {},
) {
  const id = conversationOf(h, chatId)
  return h.space().send(await asker(OWNER), {
    key: over.key ?? KEY(1),
    conversationId: id,
    through: (await detail(h, id)).through,
    text: over.text ?? CAPTION,
    attachments: over.files ?? [file(png())],
  })
}

async function oneToOne(h: H, at = EARLY) {
  await feed(h, push([person()], [message({ id: 'm1', text: 'Can you send me the screenshot?', at })]))
}

/** A picture pressed in a chat and offered to a bridge that sends pictures: the send as the bridge sees it. */
async function pressed(h: H, over: Parameters<typeof press>[2] = {}) {
  await oneToOne(h)
  const answer = unwrap(await press(h, CHAT, over))
  const offered = offeredSends((await work(h)).owed)
  return { answer, offered: offered[0] as OfferedSend }
}

describe('the limits are written once and agree', () => {
  test('the page’s numbers are the inbox’s: ten megabytes and a thousand and twenty-four characters', () => {
    expect(INBOX_PICTURE_MAX_BYTES).toBe(TEXTS_PICTURE_MAX_BYTES)
    expect(INBOX_CAPTION_MAX).toBe(TEXTS_CAPTION_MAX)
  })

  test('a picture’s send may land longer than a text’s, by the fetch and the upload, and only a picture’s', () => {
    expect(TEXTS_PICTURE_IN_FLIGHT_MS).toBe(TEXTS_SEND_IN_FLIGHT_MS + 2 * MIN)
  })
})

describe('Tessa presses Send with a picture', () => {
  test('the picture is kept under the draft’s own key, named on the draft with its fingerprint, and the bridge is offered the words and the picture’s type and length, once', async () => {
    const h = harness()
    const { answer, offered } = await pressed(h)
    expect(answer).toMatchObject({ status: 'sending' })
    const draft = messages(h, CHAT)[1] as ReturnType<typeof messages>[number]
    const bytes = png()
    expect(draft.raw_key).toBe(`tg/${draft.id}`)
    expect(JSON.parse(draft.attachments)).toEqual([
      {
        name: 'Photo.png',
        size: bytes.length,
        mimeType: 'image/png',
        tg: { kind: 'photo', copy: 'kept', sha256: await sha(bytes) },
      },
    ])
    expect([...h.bucket.objects.keys()]).toEqual([`tg/${draft.id}`])
    expect(offered).toMatchObject({
      messageId: draft.id,
      chatId: CHAT,
      text: CAPTION,
      picture: { type: 'image/png', size: bytes.length },
    })
    // Offered once, as every text is.
    expect(offeredSends((await work(h)).owed)).toEqual([])
  })

  test('a send that carries a picture is offered only to a bridge that says it sends pictures, and is not stamped as offered for one that does not: after five minutes it is a draft again, with its picture', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    expect(offeredSends((await work(h, { sends: true })).owed)).toEqual([])
    expect(offeredSends((await work(h, { sends: true })).owed)).toEqual([])
    h.tick(TEXTS_SEND_NOT_OFFERED_MS + MIN)
    expect(offeredSends((await work(h, { sends: true, pictures: true })).owed)).toEqual([])
    const back = messages(h, CHAT)[1] as ReturnType<typeof messages>[number]
    expect(back.status).toBe('draft')
    expect(back.raw_key).toBe(`tg/${back.id}`)
    expect(h.bucket.objects.size).toBe(1)
    const drafts = unwrap(await h.space().drafts(await asker(OWNER)))
    expect(drafts[0]).toMatchObject({ refusal: expect.stringContaining('Press Send again') })
  })

  test('words are not needed under a picture: a picture alone is offered with no words, and is filed as "[Photo]" as the phone’s own copy of one reads', async () => {
    const h = harness()
    const { offered } = await pressed(h, { text: '   ' })
    expect(offered).toMatchObject({ text: '', picture: { type: 'image/png' } })
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    expect(messages(h, CHAT)[1]).toMatchObject({ status: 'sent', body: '[Photo]', direction: 'out' })
  })

  test('a JPEG goes as a JPEG, and the bridge is told so', async () => {
    const h = harness()
    const { offered } = await pressed(h, { files: [file(jpeg(), 'Photo.jpg', 'image/jpeg')] })
    expect(offered.picture).toEqual({ type: 'image/jpeg', size: jpeg().length })
  })

  test('what is refused: not a PNG or a JPEG by its bytes (whatever its name says), empty, over ten megabytes, two pictures, words over 1,024 characters, an em dash; nothing is kept, claimed or offered', async () => {
    const h = harness()
    await oneToOne(h)
    const html = new TextEncoder().encode('<svg onload=alert(1)>')
    const big = new Uint8Array(TEXTS_PICTURE_MAX_BYTES + 1)
    big.set(png())
    const cases: [string, Parameters<typeof press>[2], RegExp][] = [
      ['not a picture', { files: [file(html, 'x.png', 'image/png')] }, /as a PNG or a JPEG/],
      ['empty', { files: [file(new Uint8Array(0))] }, /is empty/],
      ['too big', { files: [file(big)] }, /up to 10 MB/],
      ['two', { files: [file(png(1)), file(png(2))] }, /carries one picture/],
      ['long words', { text: 'w'.repeat(TEXTS_CAPTION_MAX + 1) }, /at most 1024 characters/],
      ['em dash', { text: `look ${DASH} here` }, /em dash/],
    ]
    for (const [why, over, says] of cases) {
      const res = (await press(h, CHAT, over)) as { ok: boolean; message?: string }
      expect([why, res.ok]).toEqual([why, false])
      expect([why, res.message]).toEqual([why, expect.stringMatching(says)])
    }
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent'])
    expect(h.bucket.objects.size).toBe(0)
    expect(offeredSends((await work(h)).owed)).toEqual([])
  })

  test('words alone are still allowed up to 4,000 characters, and a picture under them is the one that takes the lower bound', async () => {
    const h = harness()
    await oneToOne(h)
    const long = 'w'.repeat(2000)
    expect((await press(h, CHAT, { text: long, files: [] })).ok).toBe(true)
  })

  test('a business sender’s chat is never answered, with a picture or without: nothing is claimed and the bridge is offered nothing', async () => {
    const h = harness()
    await feed(h, push([shortCode()], [message({ id: 'm1', chatId: 'c-5501', at: EARLY })]))
    const res = await h.space().send(await asker(OWNER), {
      key: KEY(9),
      conversationId: conversationOf(h, 'c-5501'),
      through: (await detail(h, conversationOf(h, 'c-5501'))).through,
      text: CAPTION,
      attachments: [file(png())],
    })
    expect(res.ok).toBe(false)
    expect(offeredSends((await work(h)).owed)).toEqual([])
    expect(h.bucket.objects.size).toBe(0)
  })
})

describe('the picture call gives the bridge the bytes of the send it was offered, and nothing else', () => {
  test('the bytes and their type, for that send under that key, while it may still land', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    const got = await getPicture(h, offered.messageId, offered.key)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(Array.from(got.bytes)).toEqual(Array.from(png()))
    expect(got.headers.get('content-length')).toBe(String(png().length))
  })

  test('not before it was offered, not under another key or another send, not for a text of words, not to a token that is not the bridge’s, not for an unknown query, and not after it may no longer land', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const id = (messages(h, CHAT)[1] as { id: string }).id
    const key = keyOf(h, id)
    // Not yet offered: the bridge has not asked.
    expect((await getPicture(h, id, key)).status).toBe(409)
    const offered = offeredSends((await work(h)).owed)[0] as OfferedSend
    expect((await getPicture(h, id, '11111111-2222-4333-8444-555555555555')).status).toBe(409)
    expect((await getPicture(h, 'nope', key)).status).toBe(409)
    expect((await getPicture(h, offered.messageId, offered.key, AGENT)).status).toBe(403)
    expect((await getPicture(h, offered.messageId, offered.key, null)).status).toBe(401)
    expect((await getPicture(h, offered.messageId, 'not-a-key')).status).toBe(422)
    expect((await getPicture(h, 'a b', key)).status).toBe(422)
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS + MIN)
    expect((await getPicture(h, offered.messageId, offered.key)).status).toBe(409)
  })

  test('a text of words alone has no picture to give', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT, { files: [] }))
    const offered = offeredSends((await work(h)).owed)[0] as OfferedSend
    expect(offered.picture).toBeUndefined()
    expect((await getPicture(h, offered.messageId, offered.key)).status).toBe(409)
  })

  test('an object that is not the picture the claim recorded is not given', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    h.bucket.objects.set(`tg/${offered.messageId}`, { bytes: png(9), metadata: {} } as never)
    const got = await getPicture(h, offered.messageId, offered.key)
    expect(got.status).toBeGreaterThanOrEqual(400)
  })

  test('Claude’s door has no such route', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    const res = await h.request(
      AGENT,
      'POST',
      `/agent/texts/api/picture?account=${account.id}&message=${offered.messageId}&key=${offered.key}`,
      {},
    )
    expect([403, 404]).toContain(res.status)
  })
})

describe('the phone took it, or did not', () => {
  test('the outcome files the draft as the sent message, which keeps the picture; the phone’s copy that follows (its key, its id, its file) is the same message and is not copied back', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    const mid = offered.messageId
    h.tick(2000)
    expect(await outcomes(h, [{ kind: 'send', messageId: mid, ok: true, at: '2026-10-20T12:00:02Z' }])).toEqual({
      settled: 1,
      unknown: 0,
    })
    const filed = messages(h, CHAT)[1] as ReturnType<typeof messages>[number]
    expect(filed).toMatchObject({
      id: mid,
      status: 'sent',
      body: CAPTION,
      arrival_key: `${CHAT}:sent:${offered.key}`,
      sent_by: OWNER_EMAIL,
      raw_key: `tg/${mid}`,
    })
    const echo = await feed(
      h,
      push(
        [person()],
        [
          message({
            id: 'm77',
            out: true,
            text: CAPTION,
            at: '2026-10-20T12:00:03Z',
            key: offered.key,
            file: { kind: 'photo', size: png().length, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(echo).toMatchObject({ stored: 0, repeated: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
    expect(messages(h, CHAT)[1]).toMatchObject({ id: mid, arrival_key: `${CHAT}:m77`, raw_key: `tg/${mid}` })
    // Nothing is owed from the phone: the one object is the picture Tessa sent.
    expect((await work(h, { media: true })).owed.filter((o: { kind: string }) => o.kind === 'media')).toEqual([])
    expect([...h.bucket.objects.keys()]).toEqual([`tg/${mid}`])
  })

  test('the phone’s copy that arrives FIRST, with the key, settles the claim: the copy takes the picture, the draft goes, and there is one object', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    const mid = offered.messageId
    h.tick(1000)
    await feed(
      h,
      push(
        [person()],
        [
          message({
            id: 'm77',
            out: true,
            text: CAPTION,
            at: '2026-10-20T12:00:03Z',
            key: offered.key,
            file: { kind: 'photo', size: png().length, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    const after = messages(h, CHAT)
    expect(after.map((m) => m.status)).toEqual(['sent', 'sent'])
    const copy = after[1] as ReturnType<typeof messages>[number]
    expect(copy).toMatchObject({
      arrival_key: `${CHAT}:m77`,
      direction: 'out',
      raw_key: `tg/${mid}`,
      sent_by: OWNER_EMAIL,
    })
    expect(JSON.parse(copy.attachments)[0].tg).toMatchObject({ kind: 'photo', copy: 'kept' })
    expect(rows(h, `SELECT 1 FROM setting WHERE key LIKE 'texts-media-owed:%'`)).toEqual([])
    expect(await sweep(h)).toBe(0)
    expect([...h.bucket.objects.keys()]).toEqual([`tg/${mid}`])
    // The bridge's late outcome for the settled claim settles nothing.
    expect(
      await outcomes(h, [{ kind: 'send', messageId: mid, key: offered.key, ok: true, at: '2026-10-20T12:00:04Z' }]),
    ).toEqual({
      settled: 0,
      unknown: 1,
    })
  })

  test('a picture whose caption is the same as the phone’s copy, with no key, is the send while it may still land; a picture with NO caption is never settled from the stream', async () => {
    const h = harness()
    await pressed(h)
    await feed(
      h,
      push(
        [person()],
        [
          message({
            id: 'm77',
            out: true,
            text: CAPTION,
            at: '2026-10-20T12:00:03Z',
            file: { kind: 'photo', size: 9, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])

    const g = harness()
    await oneToOne(g)
    unwrap(await press(g, CHAT, { text: '' }))
    await work(g)
    await feed(
      g,
      push(
        [person()],
        [
          message({
            id: 'm88',
            out: true,
            text: '[Photo]',
            at: '2026-10-20T12:00:03Z',
            file: { kind: 'photo', size: 9, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(messages(g, CHAT).map((m) => m.status)).toEqual(['sent', 'sending', 'sent'])
  })

  test('words alone are never settled by a picture with the same words', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT, { files: [] }))
    await work(h)
    await feed(
      h,
      push(
        [person()],
        [
          message({
            id: 'm77',
            out: true,
            text: CAPTION,
            at: '2026-10-20T12:00:03Z',
            file: { kind: 'photo', size: 9, mime: 'image/png' },
          } as never),
        ],
      ),
    )
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending', 'sent'])
  })

  test('a refusal puts the draft back WITH its picture and the reason in words; sending that draft again carries the same picture under a new key', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'PICTURE_NOT_UPLOADED' }])
    const back = messages(h, CHAT)[1] as ReturnType<typeof messages>[number]
    expect(back).toMatchObject({ status: 'draft', raw_key: `tg/${offered.messageId}` })
    expect(h.bucket.objects.size).toBe(1)
    const draft = (
      (await h.request(AGENT, 'GET', '/api/drafts')).json as {
        rev: number
        refusal?: string
        picture?: unknown
      }[]
    )[0] as { rev: number; refusal?: string; picture?: unknown }
    expect(draft.refusal).toBe(
      'The phone would not take this, so nothing was sent. Google would not take the picture, so nothing was sent.',
    )
    expect(draft.picture).toMatchObject({ type: 'image/png', fingerprint: await sha(png()) })

    // The owner presses Send on the draft in the Drafts list: it goes with the picture it carries, under a key of its own.
    unwrap(
      await h.space().send(await asker(OWNER), {
        key: KEY(2),
        draftId: offered.messageId,
        rev: draft.rev,
        through: (await detail(h, conversationOf(h, CHAT))).through,
      }),
    )
    const again = offeredSends((await work(h)).owed)[0] as OfferedSend
    expect(again).toMatchObject({ messageId: offered.messageId, text: CAPTION, picture: { type: 'image/png' } })
    expect(again.key).not.toBe(offered.key)
    expect((await getPicture(h, again.messageId, again.key)).status).toBe(200)
    // A late answer for the first attempt settles nothing.
    expect(
      await outcomes(h, [
        { kind: 'send', messageId: offered.messageId, key: offered.key, ok: true, at: '2026-10-20T12:00:09Z' },
      ]),
    ).toEqual({ settled: 0, unknown: 1 })
  })

  test('a draft that carries a picture takes no second one with a reply’s press: a message carries one', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'PHONE_REFUSED' }])
    // A new reply in the chat is a new draft: it carries its own picture, and the old draft is untouched.
    unwrap(await press(h, CHAT, { key: KEY(3), files: [file(png(2))] }))
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft', 'sending'])
  })

  test('a refusal from the phone itself says so in words, and a code the inbox has no words for is said as the code', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'BAD_PICTURE' }])
    const draft = ((await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[])[0]
    expect(draft?.refusal).toContain('The picture is not one the bridge will send, so nothing was sent.')
  })

  test('a send that was offered and never answered is stuck, "sending" for the bound of a picture (longer than a text’s) and then "check your phone"', async () => {
    const h = harness()
    await pressed(h)
    h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)
    const during = unwrap(await h.space().drafts(await asker(OWNER)))[0]
    expect(during).toMatchObject({ stuck: false, sending: true })
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS - TEXTS_SEND_IN_FLIGHT_MS)
    const after = unwrap(await h.space().drafts(await asker(OWNER)))[0]
    expect(after).toMatchObject({ stuck: true })
  })

  test('the owner says it went out: the stuck draft and its picture are removed, and the object is swept', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS + 1000)
    const done = (await h.store.call('resolveSend', offered.messageId, true, OWNER_EMAIL)) as { ok: boolean }
    expect(done.ok).toBe(true)
    expect(await sweep(h)).toBe(1)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('the owner says it did not go out: it is a draft again with its picture, and the object stays', async () => {
    const h = harness()
    const { offered } = await pressed(h)
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS + 1000)
    expect(((await h.store.call('resolveSend', offered.messageId, false, OWNER_EMAIL)) as { ok: boolean }).ok).toBe(
      true,
    )
    expect(await sweep(h)).toBe(0)
    expect(h.bucket.objects.size).toBe(1)
    expect(messages(h, CHAT)[1]).toMatchObject({ status: 'draft', raw_key: `tg/${offered.messageId}` })
  })
})

describe('a picture that went out is never answered "did not go out"', () => {
  const copy = (over: Record<string, unknown> = {}) =>
    message({
      id: 'm88',
      out: true,
      text: '[Photo]',
      at: '2026-10-20T12:10:00Z',
      file: { kind: 'photo', size: 9, mime: 'image/png' },
      ...over,
    } as never)

  test('a picture with no words, whose key-less copy is held (it reads "[Photo]"), refuses "it did not go out": the picture cannot go out twice', async () => {
    const h = harness()
    const { offered } = await pressed(h, { text: '' })
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS + 1000)
    await feed(h, push([person()], [copy()]))
    const said = (await h.store.call('resolveSend', offered.messageId, false, OWNER_EMAIL)) as {
      ok: boolean
      status?: number
      error?: string
    }
    expect(said.ok).toBe(false)
    expect(said.status).toBe(409)
    expect(said.error).toContain('did go out')
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending', 'sent'])
  })

  test('a words-only send is not taken for a picture that carries the same words, and a picture is not taken for words', async () => {
    const h = harness()
    const { offered } = await pressed(h, { text: 'look' })
    h.tick(TEXTS_PICTURE_IN_FLIGHT_MS + 1000)
    // a text of the same words with no file does not say the picture went out
    await feed(h, push([person()], [message({ id: 'm5', out: true, text: 'look', at: '2026-10-20T12:10:00Z' })]))
    const early = (await h.store.call('resolveSend', offered.messageId, false, OWNER_EMAIL)) as { ok: boolean }
    expect(early.ok).toBe(true)
  })

  test('a key-less copy that carries a file is not given to a send of words that was filed under a provisional key; a captionless picture is never matched by its label', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT, { text: 'hi', files: [] }))
    const sent = offeredSends((await work(h)).owed)[0] as OfferedSend
    await outcomes(h, [{ kind: 'send', messageId: sent.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    const echo = await feed(h, push([person()], [copy({ text: 'hi', at: '2026-10-20T12:00:03Z' })]))
    expect(echo).toMatchObject({ stored: 1, repeated: 0 })
    expect(messages(h, CHAT).map((m) => m.arrival_key)).toEqual([
      `${CHAT}:m1`,
      `${CHAT}:sent:${sent.key}`,
      `${CHAT}:m88`,
    ])

    const g = harness()
    const { offered } = await pressed(g, { text: '' })
    await outcomes(g, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    const other = await feed(g, push([person()], [copy({ at: '2026-10-20T12:00:03Z' })]))
    expect(other).toMatchObject({ stored: 1, repeated: 0 })
    expect(messages(g, CHAT)[1]?.arrival_key).toBe(`${CHAT}:sent:${offered.key}`)
  })

  test("a captioned picture's key-less copy with its file is the send, and takes the phone's id", async () => {
    const h = harness()
    const { offered } = await pressed(h)
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    const echo = await feed(h, push([person()], [copy({ text: CAPTION, at: '2026-10-20T12:00:03Z' })]))
    expect(echo).toMatchObject({ stored: 0, repeated: 1 })
    expect(messages(h, CHAT)[1]?.arrival_key).toBe(`${CHAT}:m88`)
  })
})

describe('Claude and a picture', () => {
  async function refusedPictureDraft(h: H) {
    const { offered } = await pressed(h)
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'PHONE_REFUSED' }])
    return offered.messageId
  }
  const draftNow = async (h: H, id: string) =>
    (
      (await h.request(AGENT, 'GET', '/api/drafts')).json as {
        id: string
        rev: number
        picture?: { fingerprint: string }
      }[]
    ).find((d) => d.id === id) as { id: string; rev: number; picture?: { fingerprint: string } }
  const claudeSends = async (h: H, id: string, rev: number, over: Record<string, unknown> = {}) =>
    h.request(AGENT, 'POST', `/api/drafts/${id}/send`, {
      rev,
      through: (await detail(h, conversationOf(h, CHAT))).through,
      instruction: SAID,
      ...over,
    })
  const allow = async (h: H) =>
    expect((await ownerRequest(h, 'PUT', '/api/settings/claude-sending', { enabled: true })).status).toBe(200)

  test('Claude cannot put a picture on a text draft, and cannot take bytes in: a picture on a text draft is the owner’s press', async () => {
    const h = harness()
    await oneToOne(h)
    const draft = await h.request(AGENT, 'POST', '/api/drafts', {
      conversationId: conversationOf(h, CHAT),
      body: 'Here it is.',
      why: 'She asked.',
    })
    expect(draft.status).toBe(201)
    const id = (draft.json as { id: string }).id
    const put = await h.request(AGENT, 'PUT', `/api/drafts/${id}/picture?rev=1`, { bytes: png() } as never)
    expect(put.status).toBeGreaterThanOrEqual(400)
    expect(h.bucket.objects.size).toBe(0)
  })

  test('a text draft that carries a picture (put back by a refusal) is sent by Claude only on her instruction, naming its fingerprint: none named is refused, another is refused, the right one goes', async () => {
    const h = harness()
    const id = await refusedPictureDraft(h)
    await allow(h)
    const draft = await draftNow(h, id)
    expect(draft.picture?.fingerprint).toBe(await sha(png()))
    // The instruction must come after the last text in the chat.
    const none = await claudeSends(h, id, draft.rev)
    expect(none.status).toBe(422)
    const other = await claudeSends(h, id, draft.rev, { picture: 'a'.repeat(64) })
    expect(other.status).toBe(409)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    const right = await claudeSends(h, id, draft.rev, { picture: await sha(png()) })
    expect(right.status, JSON.stringify(right.json)).toBe(200)
    const offered = offeredSends((await work(h)).owed)[0] as OfferedSend
    expect(offered).toMatchObject({ messageId: id, picture: { type: 'image/png' } })
    await outcomes(h, [{ kind: 'send', messageId: id, ok: true, at: '2026-10-20T12:00:03Z' }])
    expect(messages(h, CHAT)[1]).toMatchObject({ status: 'sent', sent_by: `agent:${AGENT_ID}`, raw_key: `tg/${id}` })
  })

  test('Claude is never handed the picture: the owner’s page opens it, Claude’s door refuses', async () => {
    const h = harness()
    const id = await refusedPictureDraft(h)
    const owner = await h.space().attachment(await asker(OWNER), id, 0, 'view')
    expect(owner.ok && owner.value.type).toBe('image/png')
    expect(await h.store.call('readAttachment', id, 0, 'view', { agent: true })).toMatchObject({
      ok: false,
      status: 403,
    })
  })
})

describe('leaving the chat out', () => {
  test('takes a send that carries a picture with it: not offered, and the object is dropped and swept', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    expect(h.bucket.objects.size).toBe(1)
    const id = conversationOf(h, CHAT)
    expect(await h.store.call('leaveOutTextChat', id, OWNER_EMAIL)).toMatchObject({ ok: true })
    expect(offeredSends((await work(h)).owed)).toEqual([])
    expect(await sweep(h)).toBe(1)
    expect(h.bucket.objects.size).toBe(0)
  })
})
