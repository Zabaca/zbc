import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { ALLOWED_API_REQUESTS, ALLOWED_API_TYPES, ALLOWED_CLIENT_CALLS, loginEndedReason } from '../src/gramjs'

const SRC = new URL('../src/', import.meta.url)
const read = (name: string) => readFileSync(new URL(name, SRC), 'utf8')
const sources = () => readdirSync(SRC).filter((f) => f.endsWith('.ts'))

/** Every `new Api.<Name>(` and `new Api.<namespace>.<Name>(` in a file, spelled without the `Api.`. */
const constructed = (src: string) => new Set([...src.matchAll(/\bnew Api\.((?:[a-z]\w*\.)?[A-Z]\w*)\(/g)].map((m) => m[1]!))

describe('what the bridge may ask Telegram', () => {
  const gramjs = read('gramjs.ts')

  test('the client methods called are exactly the allow-list', () => {
    const used = new Set([...gramjs.matchAll(/\bclient\.(\w+)\(/g)].map((m) => m[1]!))
    expect([...used].filter((u) => !(ALLOWED_CLIENT_CALLS as readonly string[]).includes(u))).toEqual([])
    // and nothing on the list is dead weight
    expect((ALLOWED_CLIENT_CALLS as readonly string[]).filter((c) => !used.has(c))).toEqual([])
  })

  test('everything built from Api is on a list: any namespace, any top-level class, and nothing listed is unused', () => {
    const built = constructed(gramjs)
    const allowed = [...ALLOWED_API_REQUESTS, ...ALLOWED_API_TYPES] as readonly string[]
    expect([...built].filter((r) => !allowed.includes(r))).toEqual([])
    expect(allowed.filter((r) => !built.has(r))).toEqual([])
  })

  test('the regex really reads any namespace and any top-level class', () => {
    expect([...constructed('new Api.contacts.Delete(x) new Api.account.UpdateStatus() new Api.InputPeerSelf() new Api.auth.LogOut() new Api.Foo()')].sort()).toEqual(
      ['Foo', 'InputPeerSelf', 'account.UpdateStatus', 'auth.LogOut', 'contacts.Delete'].sort(),
    )
  })

  test('no other file builds a request: Api is used by gramjs.ts and the sign-in alone', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sign-in.ts'].includes(f))) expect(constructed(read(file))).toEqual(new Set())
  })

  test('nothing deletes, edits, forwards, joins, leaves or touches contacts, sessions or settings', () => {
    expect(gramjs).not.toMatch(/\b(markAsRead|editMessage|deleteMessages|forwardMessages|pinMessage|unpinMessage|logOut|signOut|sendFile|getDialogs)\b/)
    // The two read marks and the send are the only writes the bridge makes; `channels.ReadHistory` is the one request of the `channels` namespace, and the pattern still refuses the rest of it.
    for (const request of [...ALLOWED_API_REQUESTS].filter((r) => r !== 'channels.ReadHistory')) {
      expect(request).not.toMatch(/^(auth|contacts|channels|folders)\.|Delete|Edit|Forward|Join|Leave|Report|Block|Reset|Terminate|Update(?!Status$)/)
    }
    expect((ALLOWED_API_REQUESTS as readonly string[]).filter((r) => r.startsWith('channels.'))).toEqual(['channels.ReadHistory'])
  })

  test('the only writes the bridge makes to Telegram are the two read marks, the message send and the photo send: no other request marks, writes or changes anything', () => {
    const pattern = /^(updates\.Get|messages\.Get|account\.UpdateStatus$|messages\.ReadHistory$|channels\.ReadHistory$|messages\.SendMessage$|messages\.SendMedia$)/
    expect((ALLOWED_API_REQUESTS as readonly string[]).filter((r) => !pattern.test(r))).toEqual([])
    expect((ALLOWED_API_REQUESTS as readonly string[]).filter((r) => /ReadHistory$/.test(r)).sort()).toEqual(['channels.ReadHistory', 'messages.ReadHistory'])
    // The allow-list of REQUESTS grows by `messages.SendMessage` and `messages.SendMedia` and by nothing else: no forwarding, scheduling, editing, deleting, no album (`SendMultiMedia`). The file download
    // is a client method, `downloadMedia` (below), not a request; so is the picture upload, `uploadFile`.
    expect((ALLOWED_API_REQUESTS as readonly string[]).filter((r) => /Send|Forward|Schedule|Edit|Delete/.test(r)).sort()).toEqual(['messages.SendMedia', 'messages.SendMessage'])
    // A read mark is built in one place, with the message the space named, and nothing else in the bridge builds a request.
    expect(read('gramjs.ts').match(/new Api\.(?:messages|channels)\.ReadHistory\(/g)).toHaveLength(2)
  })

  test('a message is built in ONE place, plain text under the given random id, with no formatting, reply-to or schedule', () => {
    const gramjs = read('gramjs.ts')
    expect(gramjs.match(/new Api\.messages\.SendMessage\(/g)).toHaveLength(1)
    const built = gramjs.slice(gramjs.indexOf('new Api.messages.SendMessage('))
    const call = built.slice(0, built.indexOf('\n'))
    expect(call).toContain('message: text')
    expect(call).toContain('randomId: bigInt(randomId)')
    expect(call).not.toMatch(/entities|replyTo|scheduleDate|sendAs|media|silent|noforwards|clearDraft|replyMarkup/i)
  })

  test('the send is reached only through the sync port’s `sendMessage`, which the sync calls for what the space owes and nowhere else; the probe’s Saved Messages send is the probe’s alone', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sync-port.ts', 'sync.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/\.sendMessage\(|\bsendMessage\b/)
    }
    expect(read('sync.ts').match(/\.sendMessage\(/g)).toHaveLength(1)
    // The product's send goes to a chat the sync holds every lock for; it never builds InputPeerSelf (Saved Messages) itself.
    expect(read('sync.ts')).not.toMatch(/sendToSavedMessages|InputPeerSelf/)
    // The sync's send is behind the carried-chat lock, the length lock, the key lock and the channel lock, in that order.
    const sync = read('sync.ts')
    const doSend = sync.slice(sync.indexOf('async function doSend('))
    const order = ['!carried(item.chatId)', 'TELEGRAM_TEXT_MAX', 'test(item.randomId)', "chat.kind === 'channel'", 'tg.sendMessage('].map((needle) => doSend.indexOf(needle))
    expect(order.every((n) => n > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  test('a photo is built in ONE place, as an uploaded photo with the caption as plain words under the given random id, with no formatting, reply-to, schedule, self-destruct or spoiler', () => {
    expect(gramjs.match(/new Api\.messages\.SendMedia\(/g)).toHaveLength(1)
    expect(gramjs.match(/new Api\.InputMediaUploadedPhoto\(/g)).toHaveLength(1)
    const from = gramjs.indexOf('new Api.messages.SendMedia(')
    const built = gramjs.slice(from, gramjs.indexOf('\n    )', from))
    expect(built).toContain('media: new Api.InputMediaUploadedPhoto({ file })')
    expect(built).toContain('message: caption')
    expect(built).toContain('randomId: bigInt(randomId)')
    expect(built).not.toMatch(/entities|replyTo|scheduleDate|sendAs|silent|noforwards|clearDraft|replyMarkup|ttlSeconds|spoiler|invertMedia|forceFile|document/i)
    // The photo send is made in `sendPhotoRaw` and nowhere else, and only the sync port's `sendPhoto` (and the probe's Saved Messages picture) reach it.
    expect(gramjs.match(/\bsendPhotoRaw\(/g)).toHaveLength(2) // the port's sendPhoto and the probe's
    expect(gramjs).not.toMatch(/SendMultiMedia|InputMediaUploadedDocument|InputMediaPhotoExternal|InputMediaPhoto\b/)
  })

  test('a picture is sent only through the sync port’s `uploadPicture` and `sendPhoto`, which the sync calls for a send the space offered, in this order, behind the carried-chat, caption, key and channel locks', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sync-port.ts', 'sync.ts', 'probe.ts', 'port.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/\buploadPicture\b|\bsendPhoto\b|\buploadBytes\b/)
    }
    const sync = read('sync.ts')
    expect(sync.match(/\.uploadPicture\(/g)).toHaveLength(1)
    expect(sync.match(/\.sendPhoto\(/g)).toHaveLength(1)
    expect(sync).not.toMatch(/sendPictureToSavedMessages|InputPeerSelf/)
    // The locks of a send, picture included, in order.
    const doSend = sync.slice(sync.indexOf('async function doSend('))
    const locks = ['!carried(item.chatId)', 'TELEGRAM_TEXT_MAX', 'TELEGRAM_CAPTION_MAX', 'sendablePicture(picture)', 'test(item.randomId)', "chat.kind === 'channel'", 'sendPictureOf('].map((needle) => doSend.indexOf(needle))
    expect(locks.every((n) => n > -1)).toBe(true)
    expect(locks).toEqual([...locks].sort((a, b) => a - b))
    // The steps of a picture send, in order: fetch from the space, check the bytes by their own first bytes, upload, send.
    const picture = sync.slice(sync.indexOf('async function sendPictureOf('), sync.indexOf('async function doSend('))
    const steps = ['space.picture(', 'sniffPicture(got.bytes)', 'tg.uploadPicture(', 'tg.sendPhoto('].map((needle) => picture.indexOf(needle))
    expect(steps.every((n) => n > -1)).toBe(true)
    expect(steps).toEqual([...steps].sort((a, b) => a - b))
    // An upload that does not finish ends the process.
    expect(picture).toMatch(/SendUnanswered\('upload'\)/)
  })

  test('ONE call, `downloadMedia`, and it only reads: called once, for a photo, voice note, picture sent as a file or video the space asked for, within the size limit; and ONE that uploads, `uploadFile`, called once, only for the picture of a send', () => {
    expect((ALLOWED_CLIENT_CALLS as readonly string[]).filter((c) => /download|upload|sendFile|sendMedia/i.test(c)).sort()).toEqual(['downloadMedia', 'uploadFile'])
    expect(gramjs.match(/\bclient\.downloadMedia\(/g)).toHaveLength(1)
    // The upload is called in ONE place (`uploadBytes`), which only the picture send and the probe's Saved Messages picture reach.
    expect(gramjs.match(/\bclient\.uploadFile\(/g)).toHaveLength(1)
    // The upload's name carries the picture's extension: Telegram refuses a photo uploaded under a name with none (PHOTO_EXT_INVALID).
    expect(gramjs).toContain('new CustomFile(pictureFileName(bytes)')
    expect(gramjs.match(/\buploadBytes\(/g)).toHaveLength(2) // `uploadPicture` and the probe's picture
    // No request of the `upload` namespace is built here (the library speaks it inside `downloadMedia` and `uploadFile`), nothing sends an album or a file as a document, and the only request that names media is the photo send.
    expect((ALLOWED_API_REQUESTS as readonly string[]).filter((r) => /^upload\.|Media|File/.test(r))).toEqual(['messages.SendMedia'])
    expect(gramjs).not.toMatch(/\b(sendFile|SendMultiMedia|UploadMedia|saveFilePart|saveBigFilePart)\b/)
    // It is made in `fetchMedia`, after the kind check (only the copied kinds: photo, voice, image, video) and the size check, never before.
    const fetch = gramjs.slice(gramjs.indexOf('fetchMedia:'))
    const order = ['TELEGRAM_COPIED_KINDS as readonly string[]).includes(wanted.kind)', 'wanted.size > max', 'client.downloadMedia(', 'bytes.length > max'].map((needle) => fetch.indexOf(needle))
    expect(order.every((n) => n > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  test('a file is fetched only through the sync port’s `fetchMedia`, which the sync calls for what the space owes and nowhere else', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sync-port.ts', 'sync.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/\bfetchMedia\b|\bdownloadMedia\b/)
    }
    expect(read('sync.ts').match(/\.fetchMedia\(/g)).toHaveLength(1)
    // The fetch is behind the carried-chat lock (never Telegram's service chat or Saved Messages) and the channel lock, in that order.
    const sync = read('sync.ts')
    const doMedia = sync.slice(sync.indexOf('async function doMedia('))
    const order = ['!carried(item.chatId)', "chat.kind === 'channel'", 'tg.fetchMedia('].map((needle) => doMedia.indexOf(needle))
    expect(order.every((n) => n > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  test('the read marks are reached only through the sync port’s `markRead`, which the sync calls for what the space owes and nowhere else', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sync-port.ts', 'sync.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/\bmarkRead\b/)
    }
    expect(read('sync.ts').match(/\.markRead\(/g)).toHaveLength(1)
  })

  test('only the one-off probe sends to Saved Messages, and the probe’s own channel question is not a method the bridge reaches', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'probe.ts', 'port.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/sendToSavedMessages|channelDifference\b/)
    }
  })

  test('the bridge reads a supergroup or channel through its own method (`channelChanges`), a request on the allow-list, and nothing else asks one', () => {
    expect((ALLOWED_API_REQUESTS as readonly string[]).includes('updates.GetChannelDifference')).toBe(true)
    // The request is built in gramjs.ts only (the test above), by the probe's question and by the bridge's read; the bridge's read is a method of the sync port, called by the sync alone.
    expect(read('sync-port.ts')).toMatch(/channelChanges\(/)
    for (const file of sources().filter((f) => !['gramjs.ts', 'sync-port.ts', 'sync.ts', 'mapping.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/channelChanges\b/)
    }
  })

  test('only gramjs.ts and sign-in.ts import the Telegram library', () => {
    for (const file of sources().filter((f) => !['gramjs.ts', 'sign-in.ts'].includes(f))) {
      expect(read(file)).not.toMatch(/from 'telegram/)
    }
  })
})

describe('the sign-in', () => {
  const signIn = read('sign-in.ts')

  test('never prints the login it makes', () => {
    const printed = signIn.split('\n').filter((l) => /console\.\w+\(/.test(l))
    expect(printed.filter((l) => /\$\{session\}|\(session\)|, session\b/.test(l))).toEqual([])
  })

  test('logs out in exactly one place: to refuse a login for an account without two-step verification', () => {
    expect(signIn.match(/Api\.auth\.LogOut/g)).toHaveLength(1)
    expect(signIn).not.toMatch(/\.logOut\(/)
    const refusal = signIn.slice(signIn.indexOf('if (!passwordAsked)'))
    expect(refusal.indexOf('Api.auth.LogOut')).toBeGreaterThan(-1)
    expect(refusal.indexOf('Api.auth.LogOut')).toBeLessThan(refusal.indexOf('sops'))
  })

  test('saves nothing before it knows a password was asked for', () => {
    expect(signIn.indexOf('if (!passwordAsked)')).toBeGreaterThan(-1)
    expect(signIn.indexOf('if (!passwordAsked)')).toBeLessThan(signIn.indexOf("'sops', 'set'"))
  })

  test('keeps no readline interface open beside the hidden prompt', () => {
    expect(signIn).not.toContain('createInterface')
  })
})

describe('login ended', () => {
  test('recognises the answers Telegram gives for a login that no longer works', () => {
    for (const m of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'AUTH_KEY_DUPLICATED']) {
      expect(loginEndedReason({ errorMessage: m })).toBe(m)
    }
    expect(loginEndedReason({ errorMessage: 'FLOOD_WAIT_30' })).toBeUndefined()
    expect(loginEndedReason(new Error('timeout'))).toBeUndefined()
  })
})

describe('the held connection to the space carries no work', () => {
  // The file's code without its comments, which name what the code must not touch.
  const push = read('push.ts')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

  test('it imports nothing of Telegram, the sync or the space client: only the clock’s type', () => {
    expect([...push.matchAll(/^import .* from '(.*)'$/gm)].map((m) => m[1])).toEqual(['./bridge'])
    expect(push).not.toMatch(/\bApi\b|gramjs|telegram\/|sync-port|SpacePort/)
  })

  test('it is the only file that opens a WebSocket, and it opens one in one place, to the address it is given', () => {
    for (const file of sources().filter((f) => f !== 'push.ts')) expect(read(file)).not.toMatch(/\bWebSocket\b/)
    expect(push.match(/new WebSocket\(/g)).toHaveLength(1)
    expect(push).not.toMatch(/\bfetch\(/)
  })

  test('a frame can only make the bridge ask: the frame is read for one word and nothing else of it is kept, logged or acted on', () => {
    expect(push.match(/\.t === 'nudge'/g)).toHaveLength(1)
    // What the socket's text is never reaches a log line, and the token's headers are only handed to the socket.
    expect(push).not.toMatch(/log\([^)]*(event\.data|headers|secret)/)
    // The sync takes a reason from it and nothing else.
    expect(read('sync.ts')).not.toMatch(/JSON\.parse\([^)]*frame|onmessage/)
  })
})
