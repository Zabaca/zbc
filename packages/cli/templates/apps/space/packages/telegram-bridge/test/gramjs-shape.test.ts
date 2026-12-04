import { describe, expect, test } from 'bun:test'
import bigInt from 'big-integer'
import { Api } from 'telegram'
import { BinaryReader } from 'telegram/extensions'
import { mediaOf, messageOf, userHashesOf } from '../src/mapping'

/**
 * The mappers over objects THE LIBRARY ITSELF MAKES. The other tests use objects of GramJS's shape written by hand, and a hand-written object leaves an absent field out, which is `undefined`. GramJS never does:
 * its reader sets every optional field a message does not carry to `null`. A check of `media.ttlSeconds !== undefined` is true of `null`, so every photo, voice note and file would read as
 * self-destructing and none would ever be sent; this round trip is what catches it. Each message here is built, written to the bytes Telegram sends and read back by the library, as a live one is.
 */

const roundTrip = (m: Api.Message): any => new BinaryReader(Buffer.from(m.getBytes())).tgReadObject()

const photo = () =>
  new Api.Photo({ id: bigInt(1), accessHash: bigInt(2), fileReference: Buffer.from([1]), date: 1, sizes: [new Api.PhotoSize({ type: 'x', w: 10, h: 10, size: 1234 })], dcId: 2 })

const document = (mimeType: string, size: number, attributes: Api.TypeDocumentAttribute[]) =>
  new Api.Document({ id: bigInt(3), accessHash: bigInt(4), fileReference: Buffer.from([1]), date: 1, mimeType, size: bigInt(size), dcId: 2, attributes })

const message = (media: Api.TypeMessageMedia) =>
  roundTrip(new Api.Message({ id: 5, peerId: new Api.PeerChat({ chatId: bigInt(9) }), date: 1_794_000_000, message: '', media }))

describe('what the library really gives', () => {
  test('an optional field a message does not carry is null, not undefined', () => {
    const back = message(new Api.MessageMediaPhoto({ photo: photo() }))
    expect(back.media.ttlSeconds).toBeNull()
    expect(back.editDate).toBeNull()
    expect(back.replyTo).toBeNull()
  })

  test('a photo is a photo of the size its version states', () => {
    expect(mediaOf(message(new Api.MessageMediaPhoto({ photo: photo() })).media)).toEqual({ kind: 'photo', size: 1234, mime: 'image/jpeg' })
  })

  test('a self-destructing photo is still left out', () => {
    expect(mediaOf(message(new Api.MessageMediaPhoto({ photo: photo(), ttlSeconds: 10 })).media)).toBeNull()
  })

  test('a voice note, a video, a picture sent as a file and a plain file are told apart', () => {
    const voice = message(new Api.MessageMediaDocument({ document: document('audio/ogg', 5000, [new Api.DocumentAttributeAudio({ voice: true, duration: 12 })]) }))
    expect(mediaOf(voice.media)).toEqual({ kind: 'voice', size: 5000, mime: 'audio/ogg', seconds: 12 })
    const video = message(new Api.MessageMediaDocument({ document: document('video/mp4', 4_000_000, [new Api.DocumentAttributeVideo({ duration: 9, w: 640, h: 360 })]) }))
    expect(mediaOf(video.media)).toEqual({ kind: 'video', size: 4_000_000, mime: 'video/mp4', seconds: 9 })
    const image = message(new Api.MessageMediaDocument({ document: document('image/png', 800_000, [new Api.DocumentAttributeImageSize({ w: 1200, h: 800 }), new Api.DocumentAttributeFilename({ fileName: 'Screenshot.png' })]) }))
    expect(mediaOf(image.media)).toEqual({ kind: 'image', size: 800_000, mime: 'image/png' })
    // A screen recording sent as a file: a document of a video type with no video attribute.
    const recording = message(new Api.MessageMediaDocument({ document: document('video/quicktime', 3_000_000, [new Api.DocumentAttributeFilename({ fileName: 'Screen Recording.mov' })]) }))
    expect(mediaOf(recording.media)).toEqual({ kind: 'video', size: 3_000_000, mime: 'video/quicktime' })
    const file = message(new Api.MessageMediaDocument({ document: document('application/pdf', 100, [new Api.DocumentAttributeFilename({ fileName: 'a.pdf' })]) }))
    expect(mediaOf(file.media)).toEqual({ kind: 'file', size: 100, mime: 'application/pdf' })
  })

  test('a whole message from a group carries its photo and the words that stand in for it', () => {
    const back = message(new Api.MessageMediaPhoto({ photo: photo() }))
    const mapped = messageOf(back, new Map(), new Map())
    expect(mapped).toMatchObject({ chatId: '-9', kind: 'group', id: 5, text: '[Photo]', media: { kind: 'photo', size: 1234, mime: 'image/jpeg' } })
  })

  test('a user with no access hash (null) is not described as having one', () => {
    const user = roundTrip(new Api.Message({ id: 1, peerId: new Api.PeerUser({ userId: bigInt(7) }), date: 1, message: 'hi' }))
    expect(user.className).toBe('Message')
    // The one object of the library's own making that carries `accessHash` unset here is a User read without it; a min user has none.
    const minUser = new BinaryReader(Buffer.from(new Api.User({ id: bigInt(7), min: true }).getBytes())).tgReadObject()
    expect(minUser.accessHash).toBeNull()
  })

  test('the access hash of a person the library described is kept for a first message, and a user it left without one is not (an empty hash is none)', () => {
    const read = (u: Api.User) => new BinaryReader(Buffer.from(u.getBytes())).tgReadObject()
    const dana = read(new Api.User({ id: bigInt(2001), accessHash: bigInt('7777777777777777'), firstName: 'Dana' }))
    const minUser = read(new Api.User({ id: bigInt(7), min: true }))
    // A min user can carry a hash, and it cannot address the person: it is skipped, and so can never replace a good one.
    const minWithHash = read(new Api.User({ id: bigInt(2001), min: true, accessHash: bigInt('1') }))
    const gone = read(new Api.User({ id: bigInt(8), accessHash: bigInt(5), deleted: true }))
    const empty = read(new Api.UserEmpty({ id: bigInt(9) }) as never)
    expect([...userHashesOf([dana, minUser, minWithHash, gone, empty, undefined as never])]).toEqual([['2001', '7777777777777777']])
  })
})
