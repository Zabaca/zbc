import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TELEGRAM_VIDEO_MAX_BYTES } from '../src/telegram/wire'
import { AGENT, asker, BRIDGE, harness, OWNER, TEXTS_BRIDGE } from '../test-support/harness'
import * as tg from '../test-support/telegram'
import * as tx from '../test-support/texts'

/**
 * WHAT A BRIDGE IS TOLD, AND WHAT THE ASK LEAVES BEHIND, DOES NOT CHANGE WHEN THE ASK COSTS LESS. A scripted run of both bridges through their real doors: after every step each bridge asks for work as it does (the flags
 * the real bridges send), and the whole answer and every row of `setting`, every message's status and every audit line the ask left are written down. The file `fixtures/bridge-ask-golden.json` is that record as the code
 * gave it BEFORE the ask was made cheaper (`src/store/setting-probe.ts`); this holds the code since to it, byte for byte.
 *
 * The script is the work the bridges are owed in life: a send owed (offered, repeated inside its window, answered, never offered, expired), a read mark (offered, answered, dropped past its window, dropped for a chat left
 * out), a chat left out and brought back (a fill offered, refused, retried, settled), a file owed (offered, not offered to a bridge that does not take files, given up after a week), a chat made after the last
 * empty answer to "which chats are to be read again for their files", the video pass of a limit, and the OTHER bridge writing between every two asks.
 *
 * `UPDATE_GOLDEN=1 bun test test/bridge-ask-answers.test.ts` writes the record again; do that only on code whose answers are known to be right.
 */

const GOLDEN = join(import.meta.dir, 'fixtures', 'bridge-ask-golden.json')
const MIN = 60_000
const DAY = 24 * 60 * MIN

type H = ReturnType<typeof harness>
type Step = { step: string; telegram: unknown; texts: unknown; state: unknown }

const tgAsk = { account: tg.account, media: true, videoMax: TELEGRAM_VIDEO_MAX_BYTES, pictures: true }
const txAsk = { account: tx.account, sends: true, media: true, pictures: true, reads: true }
const tgWork = async (h: H, over: Record<string, unknown> = {}) =>
  (await h.bridge(BRIDGE, '/api/work', { ...tgAsk, ...over })).json
const txWork = async (h: H, over: Record<string, unknown> = {}) =>
  (await h.texts(TEXTS_BRIDGE, '/api/work', { ...txAsk, ...over })).json
const tgPost = async (h: H, path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
const txPost = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]

const tgConversation = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE telegram_chat_id = '${chatId}'`)[0] as { id: string }).id
const txConversation = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const shown = async (h: H, conversationId: string): Promise<number> =>
  ((await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json as { through?: number }).through ?? 0
const press = async (h: H, conversationId: string, key: string) =>
  h.space().send(await asker(OWNER), {
    key: key.padEnd(24, '0'),
    conversationId,
    through: await shown(h, conversationId),
    text: 'On my way.',
  })
const open = async (h: H, conversationId: string) =>
  h.space().markRead(await asker(OWNER), [{ conversationId, through: await shown(h, conversationId) }])

/** Everything an ask can leave behind: the settings, what became of each message, and the audit. */
function state(h: H): unknown {
  return {
    settings: rows(h, `SELECT key, value, updated_at, updated_by FROM setting ORDER BY key`),
    messages: rows(h, `SELECT id, status, instruction_text FROM message ORDER BY id`),
    checkedIn: rows(h, `SELECT kind, checked_in_at FROM mailbox WHERE kind IN ('telegram', 'texts') ORDER BY kind`),
    audit: rows(h, `SELECT at, actor, action, subject, after FROM audit ORDER BY id`),
  }
}

const AT = '2026-11-05T10:00:00.000Z'

async function script(): Promise<Step[]> {
  const h = harness()
  const log: Step[] = []
  /** Both bridges ask, Telegram first, as one minute's pair of asks does. */
  const asks = async (step: string, tgOver: Record<string, unknown> = {}, txOver: Record<string, unknown> = {}) => {
    log.push({ step, telegram: await tgWork(h, tgOver), texts: await txWork(h, txOver), state: state(h) })
  }
  const minute = (n = 1) => h.tick(n * MIN)

  // The first minute: a store as it is when the bridges have just been paired, chats held, files not yet read for.
  const channel = tg.channel({ id: '-1003000', title: 'Town notices' })
  expect(
    (
      await tgPost(
        h,
        '/api/push',
        tg.push(
          [tg.chat(), channel],
          [
            tg.message({ id: 1, text: 'Can we move it?' }),
            tg.message({ id: 2, text: 'Thanks', out: true }),
            tg.groupMessage({ id: 1, chatId: '-1003000' }),
          ],
          { chatPositions: { '-1003000': 5000 } },
        ),
      )
    ).stored,
  ).toBeGreaterThan(0)
  expect(
    (
      await txPost(
        h,
        '/api/push',
        tx.push(
          [tx.person(), tx.person({ id: 'c-2002', name: 'Eli Park', address: '+15555550124' }), tx.shortCode()],
          [
            tx.message({ id: 'm1', text: 'Can we move it?', at: AT }),
            tx.message({ id: 'm2', chatId: 'c-2002', text: 'See you', at: AT }),
            tx.message({ id: 'm3', chatId: 'c-5501', text: 'Your code is 1234', at: AT }),
          ],
        ),
      )
    ).stored,
  ).toBeGreaterThan(0)
  await asks('the first ask: every chat is to be read for its files')
  await tgPost(h, '/api/push', { ...tg.push([], []), mediaRead: ['2001', '-1003000'] })
  await txPost(h, '/api/push', { ...tx.push([], []), mediaRead: ['c-2001', 'c-2002', 'c-5501'] } as never)
  await asks('every chat has been read: nothing to ask')
  minute()
  await asks('a quiet minute later: the stamps are due again')
  await asks('and the same minute again: the stamps are not due')

  // A chat made after the last empty answer, by the other bridge between the asks.
  minute()
  await tgPost(h, '/api/push', tg.push([tg.chat({ id: '2002', name: 'Rae' })], [tg.message({ id: 1, chatId: '2002' })]))
  await asks('a Telegram chat is made: it is to be read for its files')
  await tgPost(h, '/api/push', { ...tg.push([], []), mediaRead: ['2002'] })
  await asks('and it has been read')
  minute()
  await txPost(
    h,
    '/api/push',
    tx.push(
      [tx.person({ id: 'c-2003', name: 'Mina', address: '+15555550125' })],
      [tx.message({ id: 'n1', chatId: 'c-2003', at: AT })],
    ),
  )
  await asks('a text chat is made: it is to be read for its files')
  await txPost(h, '/api/push', { ...tx.push([], []), mediaRead: ['c-2003'] } as never)
  await asks('and it has been read')

  // A Telegram send: offered, the other bridge writes, offered again inside its window, answered.
  minute()
  const sent = await press(h, tgConversation(h, '2001'), 'tg-send')
  expect(sent.ok).toBe(true)
  await asks('a Telegram send is pressed: it is offered, and only once stamped')
  expect(
    (await txPost(h, '/api/push', tx.push([tx.person()], [tx.message({ id: 'm4', text: 'Are you there?', at: AT })])))
      .stored,
  ).toBe(1)
  minute()
  await asks('the same send is offered again inside its window')
  const offered = ((await tgWork(h)).owed as { kind: string; messageId: string; randomId: string }[]).find(
    (o) => o.kind === 'send',
  )
  expect(offered).toBeDefined()
  await tgPost(h, '/api/outcomes', {
    account: tg.account,
    outcomes: [
      { kind: 'send', messageId: offered?.messageId, randomId: offered?.randomId, ok: true, telegramId: 9001, at: AT },
    ],
  })
  await asks('the bridge answers that the send went')

  // A Telegram read mark.
  minute()
  const tgOpen = await open(h, tgConversation(h, '2002'))
  expect(tgOpen.ok).toBe(true)
  await asks('a Telegram conversation is opened: a read mark is owed')
  await tgPost(h, '/api/outcomes', {
    account: tg.account,
    outcomes: [{ kind: 'read', chatId: '2002', upTo: 1, ok: true }],
  })
  await asks('and the bridge says it is marked')

  // A texts send and read mark.
  minute()
  expect((await press(h, txConversation(h, 'c-2001'), 'tx-send')).ok).toBe(true)
  await asks('a text is pressed: it is offered once')
  minute()
  await asks('and never again')
  const txOffered = ((await txWork(h)).owed as { kind: string; messageId: string; key: string }[]).find(
    (o) => o.kind === 'send',
  )
  expect(txOffered).toBeUndefined()
  expect((await open(h, txConversation(h, 'c-2002'))).ok).toBe(true)
  await asks('a text conversation is opened: a read mark is owed', {}, {})
  await asks('and a bridge that does not mark reads is not offered it', {}, { reads: undefined })
  minute(3)
  await asks('and past its window it is dropped')

  // A text chat left out and brought back, with a fill refused and tried again.
  minute()
  expect((await h.store.call('leaveOutTextChat', txConversation(h, 'c-2003'), OWNER.email)).ok).toBe(true)
  await asks('a text chat is left out: the list names it')
  expect((await h.store.call('leaveOutTextChat', txConversation(h, 'c-5501'), OWNER.email)).ok).toBe(true)
  await asks('and another')
  expect((await h.store.call('bringBackTextChat', 'c-2003', OWNER.email)).ok).toBe(true)
  await asks('one is brought back: a fill is owed')
  await txPost(h, '/api/outcomes', {
    account: tx.account,
    outcomes: [{ kind: 'fill', chatId: 'c-2003', ok: false, reason: 'CONVERSATION_NOT_FOUND' }],
  })
  await asks('the fill is refused: not offered for a pause')
  minute(10)
  await asks('and offered again after it')
  await txPost(h, '/api/outcomes', { account: tx.account, outcomes: [{ kind: 'fill', chatId: 'c-2003', ok: true }] })
  await asks('and settled')

  // Files owed: a photo on each bridge.
  minute()
  const photo = tg.message({ id: 7, text: '[Photo]', media: { kind: 'photo', size: 12, mime: 'image/jpeg' } } as never)
  expect((await tgPost(h, '/api/push', tg.push([tg.chat()], [photo]))).stored).toBe(1)
  const textPhoto = tx.message({
    id: 'p1',
    text: '[Photo]',
    at: AT,
    file: { kind: 'photo', size: 12, mime: 'image/png' },
  } as never)
  expect((await txPost(h, '/api/push', tx.push([tx.person()], [textPhoto]))).stored).toBe(1)
  await asks('a photo is owed on each bridge')
  await asks('and a bridge that does not take files is not offered them', { media: undefined }, { media: undefined })
  minute()
  await asks('and they are offered again')
  h.tick(8 * DAY)
  await asks('a week on, the files are given up')

  // Everything owed at once, to each bridge.
  minute()
  expect(
    (
      await tgPost(
        h,
        '/api/push',
        tg.push([tg.chat({ id: '2002', name: 'Rae' })], [tg.message({ id: 2, chatId: '2002' })]),
      )
    ).stored,
  ).toBe(1)
  expect((await press(h, tgConversation(h, '2001'), 'tg-both')).ok).toBe(true)
  expect((await open(h, tgConversation(h, '2002'))).ok).toBe(true)
  const laterPhoto = tg.message({
    id: 9,
    text: '[Photo]',
    media: { kind: 'photo', size: 12, mime: 'image/jpeg' },
  } as never)
  expect((await tgPost(h, '/api/push', tg.push([tg.chat()], [laterPhoto]))).stored).toBe(1)
  expect(
    (
      await txPost(
        h,
        '/api/push',
        tx.push(
          [tx.person({ id: 'c-2002', name: 'Eli Park', address: '+15555550124' })],
          [tx.message({ id: 'm9', chatId: 'c-2002', text: 'Later', at: '2026-11-05T11:00:00.000Z' })],
        ),
      )
    ).stored,
  ).toBe(1)
  expect((await press(h, txConversation(h, 'c-2001'), 'tx-both')).ok).toBe(true)
  expect((await open(h, txConversation(h, 'c-2002'))).ok).toBe(true)
  expect((await h.store.call('leaveOutTextChat', txConversation(h, 'c-2002'), OWNER.email)).ok).toBe(true)
  expect((await h.store.call('bringBackTextChat', 'c-2002', OWNER.email)).ok).toBe(true)
  await asks('a send, a read mark, a file and a fill are all owed at once')
  await asks('and offered together again')

  // Sends never offered go back to drafts, on either bridge.
  minute()
  expect((await press(h, tgConversation(h, '2001'), 'tg-old')).ok).toBe(true)
  expect((await press(h, txConversation(h, 'c-2001'), 'tx-old')).ok).toBe(true)
  minute(6)
  await asks('sends nobody asked for in five minutes go back to drafts', {}, { sends: undefined })

  // The video pass of a limit: a video held as too large that is now within it.
  minute()
  const video = tg.message({
    id: 8,
    text: '[Video]',
    media: { kind: 'video', size: 20_588_359, mime: 'video/mp4' },
  } as never)
  expect((await tgPost(h, '/api/push', tg.push([tg.chat()], [video]))).stored).toBe(1)
  const parsed = JSON.parse(
    (
      rows<{ attachments: string }>(h, `SELECT attachments FROM message WHERE arrival_key = '2001:8'`)[0] as {
        attachments: string
      }
    ).attachments,
  ) as { tg: Record<string, unknown> }[]
  ;(parsed[0] as { tg: Record<string, unknown> }).tg = { kind: 'video', copy: 'left', why: 'too-large' }
  h.db.run(`UPDATE message SET attachments = ? WHERE arrival_key = '2001:8'`, [JSON.stringify(parsed)])
  h.db.run(`DELETE FROM setting WHERE key LIKE 'telegram-media-owed:%'`)
  h.db.run(`DELETE FROM setting WHERE key LIKE 'telegram-video-cap:%'`)
  await asks('a bridge that cannot take big videos does not start the pass', { videoMax: 1 }, {})
  await asks('the one that can starts it: the video is owed')
  await asks('and the pass is not run again')
  return log
}

/** The repeat keys the store makes at random (Telegram's random id, a text's key), each named by the order it first appears in, so two runs of the script say the same thing. */
function steady(text: string): string {
  const seen = new Map<string, string>()
  return text.replace(/\b\d{17,20}\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (found) => {
    if (!seen.has(found)) seen.set(found, `<random ${seen.size + 1}>`)
    return seen.get(found) as string
  })
}

test('every answer a bridge is given, and every row its ask leaves, is what they were before the ask was made cheaper', async () => {
  const got = JSON.parse(steady(JSON.stringify(await script())))
  if (process.env.UPDATE_GOLDEN === '1') {
    writeFileSync(GOLDEN, `${JSON.stringify(got, null, 2)}\n`)
    return
  }
  const want = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Step[]
  expect(got.map((s: Step) => s.step)).toEqual(want.map((s) => s.step))
  for (let i = 0; i < want.length; i++) expect(got[i], (want[i] as Step).step).toEqual(want[i])
}, 120_000)
