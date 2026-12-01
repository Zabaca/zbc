import { describe, expect, test } from 'bun:test'
import {
  TEXTS_SEND_BEGIN_WITHIN_MS,
  TEXTS_SEND_IN_FLIGHT_MS,
  TEXTS_SEND_NOT_OFFERED_MS,
  TEXTS_SEND_TIMEOUT_MS,
} from '../src/texts/wire'
import { AGENT, AGENT_ID, asker, harness, OWNER, ownerDraft, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { ownerRequest } from '../test-support/owner-requests'
import { account, business, DANA, message, person, push, shortCode } from '../test-support/texts'

/**
 * SENDING TEXTS. Tessa pressing Send in the space sends a text from her number through her phone, into a one-to-one chat or to a number the phone has not texted; Claude's send goes through the one
 * existing path (a stored draft, Tessa's recorded instruction, her switch) and nothing else can make the bridge send. A send is OFFERED ONCE: whether Google stores a repeat once is not proven.
 *
 * The seam is the same as the other texts suites': the bridge's door as a function over the real store on a real SQLite (`h.texts`), the space's own send for what Tessa presses, and Claude's real router for what
 * it can and cannot do. What this cannot show is the phone: that the library's send with the key as its temporary id goes out once, that the phone's copy carries the key back, that the phone opens a conversation to a
 * number it has not texted. Those are the hand test (docs/runbooks/inbox-texts-bridge.md).
 *
 * The em dash is written as an escape because this repo has none.
 */

type H = ReturnType<typeof harness>

const DASH = '\u2014'
const KEY = (n: number | string) => `compose-${n}`.padEnd(24, '0')
const WORDS = 'Friday works for me.'
/** Tessa's words as Claude records them; four minutes after the harness clock starts, before the clock's skew allowance. */
const SAID = { text: 'send it', where: 'session main', at: '2026-10-20T12:04:00Z' }
/** A text that came in before Tessa spoke (the harness clock starts at 2026-10-20T12:00Z). */
const EARLY = '2026-10-20T11:00:00Z'
const MIN = 60_000
const CHAT = 'c-2001'
const NEW_NUMBER = '+15555550199'

const post = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H, over: Record<string, unknown> = {}) => post(h, '/api/work', { account, sends: true, ...over })
const outcomes = (h: H, list: Record<string, unknown>[]) =>
  post(h, '/api/outcomes', {
    account,
    outcomes: list.map((o) =>
      o.kind === 'send' && o.key === undefined ? { ...o, key: keyOf(h, String(o.messageId)) } : o,
    ),
  })
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
/** The repeat key the send was offered under, as the bridge would send it back; a key of the right shape for a message nothing is owed for. */
const keyOf = (h: H, messageId: string): string => {
  const r = rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'texts-send:${messageId}'`)[0]
  return r ? (JSON.parse(r.value) as { key: string }).key : '00000000-0000-4000-8000-000000000000'
}
const conversationOf = (h: H, chatId: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const detail = async (h: H, conversationId: string) =>
  (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
const messages = (h: H, chatId: string) =>
  rows<{
    id: string
    status: string
    direction: string
    body: string
    arrival_key: string | null
    sent_by: string | null
    read_at: string | null
    closed_at: string | null
    instruction_text: string | null
  }>(
    h,
    `SELECT m.id, m.status, m.direction, m.body, m.arrival_key, m.sent_by, m.read_at, m.closed_at, m.instruction_text
       FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.text_chat_id = '${chatId}' ORDER BY m.rowid`,
  )
type Send = { kind: 'send'; messageId: string; key: string; text: string; chatId?: string; to?: string }
const owedSends = (owed: { kind: string }[]) => owed.filter((o) => o.kind === 'send') as Send[]
const asHttpish = (r: unknown): { status: number; error: string } => {
  const x = r as { ok: boolean; status?: number; error?: string }
  return x.ok ? { status: 200, error: '' } : { status: x.status ?? 0, error: x.error ?? '' }
}
const drafts = async (h: H) => unwrap(await h.space().drafts(await asker(OWNER)))

/** Tessa presses Send on a reply in the chat, as the space does for a reply box. */
async function press(h: H, chatId: string, text = WORDS, key = KEY(1), through?: number) {
  const id = conversationOf(h, chatId)
  return h.space().send(await asker(OWNER), {
    key,
    conversationId: id,
    through: through ?? (await detail(h, id)).through,
    text,
  })
}

/** A chat with one text from the other side, the way the bridge's fill leaves it. */
async function oneToOne(h: H, over: { at?: string } = {}) {
  await feed(h, push([person()], [message({ id: 'm1', text: 'Can we move it?', at: over.at ?? EARLY })]))
}

describe('Tessa presses Send', () => {
  test('a reply in a one-to-one chat is claimed for the bridge and nothing leaves until the bridge takes it: the answer is "sending", the bridge is offered the exact words once, and the text is filed when the phone says it took it', async () => {
    const h = harness()
    await oneToOne(h)
    expect(owedSends((await work(h)).owed)).toEqual([])

    const answer = unwrap(await press(h, CHAT))
    expect(answer).toMatchObject({ status: 'sending' })
    const waiting = messages(h, CHAT)
    expect(waiting.map((m) => m.status)).toEqual(['sent', 'sending'])
    // It is not yet a message of the conversation: it waits, as a stuck send does.
    expect(waiting[1]).toMatchObject({ direction: 'out', body: WORDS, arrival_key: null, sent_by: null })

    const offered = owedSends((await work(h)).owed)
    expect(offered).toHaveLength(1)
    expect(offered[0]).toMatchObject({ kind: 'send', chatId: CHAT, text: WORDS, messageId: waiting[1]?.id })
    expect(offered[0]?.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(offered[0]).not.toHaveProperty('to')

    h.tick(2000)
    const done = await outcomes(h, [
      { kind: 'send', messageId: offered[0]?.messageId, ok: true, at: '2026-10-20T12:00:02Z' },
    ])
    expect(done).toEqual({ settled: 1, unknown: 0 })
    expect(owedSends((await work(h)).owed)).toEqual([])
    const filed = messages(h, CHAT)
    expect(filed).toHaveLength(2)
    expect(filed[1]).toMatchObject({
      status: 'sent',
      direction: 'out',
      body: WORDS,
      arrival_key: `${CHAT}:sent:${offered[0]?.key}`,
      sent_by: OWNER_EMAIL,
    })
    // As every message she sends from anywhere: read and closed by her.
    expect(filed[1]?.read_at).not.toBeNull()
    expect(filed[1]?.closed_at).not.toBeNull()
  })

  test('a text never touches Gmail: pressing Send, the bridge’s offer and its outcome make no call to Google, and the sent message is a text of the texts mailbox with no Gmail id', async () => {
    const h = harness()
    await oneToOne(h)
    const before = [...h.google.calls]
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    expect(h.google.calls).toEqual(before)
    const sent = rows<{ gmail_id: string | null; jmap_id: string | null; rfc_message_id: string | null; mailbox_kind: string }>(
      h,
      `SELECT m.gmail_id, m.jmap_id, m.rfc_message_id, (SELECT kind FROM mailbox WHERE id = m.mailbox_id) AS mailbox_kind FROM message m WHERE m.id = '${offered.messageId}'`,
    )[0]
    expect(sent).toEqual({ gmail_id: null, jmap_id: null, rfc_message_id: null, mailbox_kind: 'texts' })
  })

  test('a send is offered ONCE: a work request that does not say it sends is offered nothing, the first that does is, and no later one is, however long the bridge goes on asking', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    expect(owedSends((await work(h, { sends: undefined })).owed)).toEqual([])
    const first = owedSends((await work(h)).owed)
    expect(first).toHaveLength(1)
    for (const minutes of [0, 1, 5, 30]) {
      h.tick(minutes * MIN)
      expect(owedSends((await work(h)).owed), `${minutes} min`).toEqual([])
    }
    // The same key never reaches a second offer, and the draft is still waiting, not filed.
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending'])
  })

  test('the repeat key is made once with the claim; another send of other words has another', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const first = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: first.messageId, ok: true, at: '2026-10-20T12:00:40Z' }])
    unwrap(await press(h, CHAT, 'And Saturday too.', KEY(2)))
    const second = owedSends((await work(h)).owed)[0] as Send
    expect(second.key).not.toBe(first.key)
  })

  test('the phone’s copy that arrives AFTER the outcome carries the key and the phone’s own id: it is the same message, stored once, and takes the id and the phone’s time', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])

    const echo = await feed(
      h,
      push([person()], [message({ id: 'm77', out: true, text: WORDS, at: '2026-10-20T12:00:03Z', key: offered.key })]),
    )
    expect(echo).toMatchObject({ stored: 0, repeated: 1 })
    const filed = messages(h, CHAT)
    expect(filed.map((m) => m.status)).toEqual(['sent', 'sent'])
    expect(filed[1]).toMatchObject({ arrival_key: `${CHAT}:m77`, body: WORDS, sent_by: OWNER_EMAIL })
    // And the same copy again (a push repeated after a timeout) is the plain repeat.
    expect(
      await feed(
        h,
        push(
          [person()],
          [message({ id: 'm77', out: true, text: WORDS, at: '2026-10-20T12:00:03Z', key: offered.key })],
        ),
      ),
    ).toMatchObject({ stored: 0, repeated: 1 })
    expect(messages(h, CHAT)).toHaveLength(2)
  })

  test('a copy with no key (the phone left it out) is still the same message when the words are the same, in the same chat, within minutes', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: true, at: '2026-10-20T12:00:02Z' }])
    const echo = await feed(
      h,
      push([person()], [message({ id: 'm78', out: true, text: WORDS, at: '2026-10-20T12:00:03Z' })]),
    )
    expect(echo).toMatchObject({ stored: 0, repeated: 1 })
    expect(messages(h, CHAT).map((m) => m.arrival_key)).toEqual([`${CHAT}:m1`, `${CHAT}:m78`])
  })

  test('and the copy that arrives BEFORE the outcome settles the send by itself, by its key: it takes the sender, the draft goes and nothing is owed, and the outcome, when it comes, finds nothing waiting', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send

    // The stream got there first: Tessa's own text, as the phone copies it.
    const echo = await feed(
      h,
      push(
        [person()],
        // Other words on purpose: the key is what names it, not the words (the phone may have normalised them).
        [message({ id: 'm77', out: true, text: `${WORDS} `, at: '2026-10-20T12:00:02Z', key: offered.key })],
      ),
    )
    expect(echo).toMatchObject({ stored: 1, repeated: 0 })
    const filed = messages(h, CHAT)
    expect(filed.map((m) => m.status)).toEqual(['sent', 'sent'])
    expect(filed[1]).toMatchObject({ arrival_key: `${CHAT}:m77`, sent_by: OWNER_EMAIL })
    expect(owedSends((await work(h)).owed)).toEqual([])

    expect(
      await outcomes(h, [
        { kind: 'send', messageId: offered.messageId, key: offered.key, ok: true, at: '2026-10-20T12:00:02Z' },
      ]),
    ).toEqual({ settled: 0, unknown: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
  })

  test('a text Tessa typed on her phone with the same words does not settle a send nothing has tried to send; one without the key does only a send the bridge was offered', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    // Never offered: a phone message with the same words, and a key of some other message, settle nothing.
    await feed(h, push([person()], [message({ id: 'm5', out: true, text: WORDS, at: '2026-10-20T12:00:30Z' })]))
    await feed(
      h,
      push(
        [person()],
        [
          message({
            id: 'm6',
            out: true,
            text: 'other',
            at: '2026-10-20T12:00:40Z',
            key: '11111111-2222-4333-8444-555555555555',
          }),
        ],
      ),
    )
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending', 'sent', 'sent'])
  })

  test('a business sender’s chat (a short code, a named sender, a business chat) is not answered: a draft on it stays a hand draft and is refused with the words', async () => {
    const h = harness()
    await feed(
      h,
      push([shortCode()], [message({ chatId: 'c-5501', id: 'b1', text: 'Your code is 000000', at: EARLY })]),
    )
    const id = conversationOf(h, 'c-5501')
    const draft = unwrap(
      (await h.store.call('createDraft', { conversationId: id, body: 'STOP' }, OWNER_EMAIL)) as never,
    ) as { id: string; rev: number; kind: string }
    // A business sender is an identity of no number, so its draft is a direct-message kind: sent by hand.
    expect(draft).toMatchObject({ kind: 'manual' })
    const sent = asHttpish(
      await h.store.call(
        'sendDraft',
        draft.id,
        { rev: draft.rev, through: (await detail(h, id)).through },
        OWNER_EMAIL,
      ),
    )
    expect(sent).toMatchObject({ status: 422 })
    expect(sent.error).toContain('Mark sent')
    expect(owedSends((await work(h)).owed)).toEqual([])
    const listed = (await drafts(h))[0]
    expect(listed).toMatchObject({ kind: 'manual' })
    expect(listed).not.toHaveProperty('canText')
  })

  test('only a one-to-one chat with a person can be answered: canReply is true for it and false for a business sender', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person(), business()],
        [message({ id: 'm1', at: EARLY }), message({ chatId: 'c-7701', id: 'b1', at: EARLY })],
      ),
    )
    const a = await asker(OWNER)
    const canReply: Record<string, boolean> = {}
    for (const contact of rows<{ id: string; name: string }>(h, 'SELECT id, name FROM contact')) {
      const history = unwrap(
        await h.space().messagesWith(a, { contactId: contact.id }, { include: ['bulk', 'closed'] }),
      )
      for (const t of history.threads) canReply[contact.name] = t.canReply
    }
    expect(canReply).toMatchObject({ 'Dana Reyes': true, 'Example Air': false })
  })
})

describe('a text to a number the phone has not texted', () => {
  async function toNumber(h: H, body = WORDS) {
    const r = await ownerDraft(h, { address: NEW_NUMBER, name: 'New Person', body, subject: '' })
    expect(r.status, JSON.stringify(r.json)).toBe(201)
    return r.json as { id: string; rev: number; kind: string; conversationId: string | null }
  }
  const press2 = async (h: H, draft: { id: string; rev: number }, key = KEY(1)) =>
    h.space().send(await asker(OWNER), { key, draftId: draft.id, rev: draft.rev, through: null })

  test('a draft to a number on no conversation can be sent: the card says it can, the bridge is offered the number (and no chat), and the phone’s answer names the chat it opened, which the text is filed in', async () => {
    const h = harness()
    await oneToOne(h) // the texts mailbox exists
    const draft = await toNumber(h)
    expect(draft).toMatchObject({ kind: 'sms', conversationId: null })
    expect((await drafts(h)).find((d) => d.id === draft.id)).toMatchObject({ kind: 'sms', canText: true })

    expect(unwrap(await press2(h, draft))).toMatchObject({ status: 'sending' })
    const offered = owedSends((await work(h)).owed)
    expect(offered).toEqual([expect.objectContaining({ messageId: draft.id, text: WORDS, to: NEW_NUMBER })])
    expect(offered[0]).not.toHaveProperty('chatId')

    h.tick(1000)
    const chat = { id: 'c-9100', kind: 'person', name: NEW_NUMBER, address: NEW_NUMBER }
    expect(
      await outcomes(h, [{ kind: 'send', messageId: draft.id, ok: true, at: '2026-10-20T12:00:03Z', chat }]),
    ).toEqual({ settled: 1, unknown: 0 })
    const filed = messages(h, 'c-9100')
    expect(filed).toHaveLength(1)
    expect(filed[0]).toMatchObject({
      status: 'sent',
      direction: 'out',
      body: WORDS,
      sent_by: OWNER_EMAIL,
      arrival_key: `c-9100:sent:${offered[0]?.key}`,
    })
    // The draft is that message: one row, in the conversation the phone opened, under the person of that number.
    expect(rows<{ n: number }>(h, `SELECT count(*) AS n FROM message WHERE id = '${draft.id}'`)[0]?.n).toBe(1)
    expect(rows<{ n: number }>(h, `SELECT count(*) AS n FROM contact WHERE name = 'New Person'`)[0]?.n).toBe(1)
    expect(await drafts(h)).toEqual([])
    // And the phone's copy later is that message.
    expect(
      await feed(
        h,
        push(
          [chat as never],
          [
            message({
              chatId: 'c-9100',
              id: 'z1',
              out: true,
              text: WORDS,
              at: '2026-10-20T12:00:03Z',
              key: offered[0]?.key,
            }),
          ],
        ),
      ),
    ).toMatchObject({ stored: 0, repeated: 1 })
  })

  test('the copy in the stream arriving first settles a send to a number by its key, in the conversation the copy made', async () => {
    const h = harness()
    await oneToOne(h)
    const draft = await toNumber(h)
    unwrap(await press2(h, draft))
    const offered = owedSends((await work(h)).owed)[0] as Send
    const chat = { id: 'c-9100', kind: 'person', name: 'New Person', address: NEW_NUMBER }
    await feed(
      h,
      push(
        [chat as never],
        [message({ chatId: 'c-9100', id: 'z1', out: true, text: WORDS, at: '2026-10-20T12:00:03Z', key: offered.key })],
      ),
    )
    expect(messages(h, 'c-9100').map((m) => [m.status, m.arrival_key])).toEqual([['sent', 'c-9100:z1']])
    expect(await drafts(h)).toEqual([])
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('a send to a number whose outcome names no chat cannot be filed: it stays waiting, and nothing is invented', async () => {
    const h = harness()
    await oneToOne(h)
    const draft = await toNumber(h)
    unwrap(await press2(h, draft))
    await work(h)
    expect(await outcomes(h, [{ kind: 'send', messageId: draft.id, ok: true, at: '2026-10-20T12:00:03Z' }])).toEqual({
      settled: 0,
      unknown: 1,
    })
    expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${draft.id}'`)[0]?.status).toBe(
      'sending',
    )
  })

  test('a number the phone cannot be asked about (not E.164) stays a hand draft, and before the texts mailbox exists every text draft is one', async () => {
    const h = harness()
    const early = await toNumber(h) // no texts mailbox yet
    expect((await drafts(h))[0]).not.toHaveProperty('canText')
    const sent = asHttpish(await h.store.call('sendDraft', early.id, { rev: early.rev, through: null }, OWNER_EMAIL))
    expect(sent).toMatchObject({ status: 422 })
    await oneToOne(h)
    expect((await drafts(h)).find((d) => d.id === early.id)).toMatchObject({ canText: true })
    // Seven digits that begin with a zero are a number to the inbox but not an E.164 one: the phone is not asked about it.
    const odd = await ownerDraft(h, { address: '0123456', name: 'Odd', body: 'Hi', subject: '' })
    expect(odd.status).toBe(201)
    expect((await drafts(h)).find((d) => d.id === odd.json.id)).not.toHaveProperty('canText')
  })
})

describe('every safeguard of the send holds for texts', () => {
  test('a second press, a double click and a repeat of the same key claim once and offer once', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const repeat = await press(h, CHAT)
    expect(repeat).toMatchObject({ ok: false, kind: 'refused', reason: 'repeated' })
    expect(owedSends((await work(h)).owed)).toHaveLength(1)
    const id = (messages(h, CHAT)[1] as { id: string }).id
    const again = asHttpish(
      await h.store.call(
        'sendDraft',
        id,
        { rev: 0, through: (await detail(h, conversationOf(h, CHAT))).through },
        OWNER_EMAIL,
      ),
    )
    expect(again.status).toBe(409)
    expect(again.error).toContain('check your phone')
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('a text that arrived after the page was drawn refuses the send and claims nothing, and then goes once the page has read it', async () => {
    const h = harness()
    await oneToOne(h)
    const stale = (await detail(h, conversationOf(h, CHAT))).through
    await feed(h, push([person()], [message({ id: 'm2', at: '2026-10-20T11:30:00Z', text: 'Actually, Thursday?' })]))

    const refused = await press(h, CHAT, WORDS, KEY(1), stale)
    expect(refused).toMatchObject({ ok: false, kind: 'refused', reason: 'conflict' })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
    expect(owedSends((await work(h)).owed)).toEqual([])

    expect(unwrap(await press(h, CHAT))).toMatchObject({ status: 'sending' })
    expect(owedSends((await work(h)).owed)).toHaveLength(1)
  })

  test('an em dash, no words, words past what is sent, and a stale revision are refused with nothing claimed', async () => {
    const h = harness()
    await oneToOne(h)
    const id = conversationOf(h, CHAT)
    const through = (await detail(h, id)).through
    const make = async (body: string) =>
      unwrap((await h.store.call('createDraft', { conversationId: id, body }, OWNER_EMAIL)) as never) as {
        id: string
        rev: number
      }
    const dash = await make(`Friday ${DASH} works.`)
    const refusedDash = asHttpish(await h.store.call('sendDraft', dash.id, { rev: dash.rev, through }, OWNER_EMAIL))
    expect(refusedDash).toMatchObject({ status: 422 })
    expect(refusedDash.error).toContain('em dash')

    const long = await make('x'.repeat(4001))
    const tooLong = asHttpish(await h.store.call('sendDraft', long.id, { rev: long.rev, through }, OWNER_EMAIL))
    expect(tooLong).toMatchObject({ status: 422 })
    expect(tooLong.error).toContain('4000')

    const fits = await make('y'.repeat(4000))
    expect(
      asHttpish(await h.store.call('sendDraft', fits.id, { rev: fits.rev + 1, through }, OWNER_EMAIL)).status,
    ).toBe(409)
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft', 'draft', 'draft'])
  })

  test('only the owner and Claude send as her: a person of the install, and a file, are refused', async () => {
    const h = harness()
    await oneToOne(h)
    const id = conversationOf(h, CHAT)
    const draft = unwrap(
      (await h.store.call('createDraft', { conversationId: id, body: WORDS }, OWNER_EMAIL)) as never,
    ) as { id: string; rev: number }
    const through = (await detail(h, id)).through
    const stranger = asHttpish(
      await h.store.call('sendDraft', draft.id, { rev: draft.rev, through }, 'sam@elsewhere.example'),
    )
    expect([403, 404]).toContain(stranger.status)
    expect(owedSends((await work(h)).owed)).toEqual([])
  })
})

describe('when the phone will not take it', () => {
  test('a refusal puts the draft back with no instruction and the reason in words on it, nothing is owed, and it can be sent again with a new key', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send

    expect(await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'NO_SIM' }])).toEqual({
      settled: 1,
      unknown: 0,
    })
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    const listed = (await h.request(AGENT, 'GET', '/api/drafts')).json as {
      id: string
      refusal?: string
      rev: number
    }[]
    expect(listed).toEqual([
      expect.objectContaining({
        id: offered.messageId,
        refusal: 'The phone would not take this, so nothing was sent. The phone has no SIM to send from.',
      }),
    ])
    const audit = (await ownerRequest(h, 'GET', '/api/audit')).json as { action: string; after: { reason?: string } }[]
    expect(audit.find((a) => a.action === 'message.send-refused')?.after).toEqual({ reason: 'texts: NO_SIM' })

    const draft = listed[0] as { id: string; rev: number }
    unwrap(
      await h.space().send(await asker(OWNER), {
        key: KEY(2),
        draftId: draft.id,
        rev: draft.rev,
        through: (await detail(h, conversationOf(h, CHAT))).through,
      }),
    )
    const next = owedSends((await work(h)).owed)[0] as Send
    expect(next.key).not.toBe(offered.key)
    expect(((await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[])[0]?.refusal).toBeUndefined()
  })

  test('a send the bridge was too slow to begin is put back with words that say nothing was sent, and the bound that makes it certain holds: a send that began could not outlast the time the owner may not answer for it', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'TOO_LATE' }])
    expect(((await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[])[0]?.refusal).toContain(
      'did not get to it in time, so nothing was sent.',
    )
    // The latest a send is begun, plus its whole timeout, is inside the time the owner may not answer for it (with the offer's own way to the bridge on top).
    expect(TEXTS_SEND_BEGIN_WITHIN_MS + TEXTS_SEND_TIMEOUT_MS).toBeLessThan(TEXTS_SEND_IN_FLIGHT_MS)
  })

  test('a code the inbox has no words for is said as the code', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    await outcomes(h, [{ kind: 'send', messageId: offered.messageId, ok: false, reason: 'SOMETHING_NEW' }])
    expect(((await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[])[0]?.refusal).toBe(
      'The phone would not take this, so nothing was sent. The phone said SOMETHING_NEW.',
    )
  })
})

describe('a send the bridge never reported', () => {
  test('is offered once and never again: its outcome is unknown, shown so, and only Tessa settles it', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const first = owedSends((await work(h)).owed)[0] as Send
    expect(first).toBeDefined()
    h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)
    expect(owedSends((await work(h)).owed)).toEqual([])
    h.tick(60 * MIN)
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending'])

    // A late outcome (the bridge did send it after all) still files it: it names a send that is waiting.
    expect(
      await outcomes(h, [{ kind: 'send', messageId: first.messageId, ok: true, at: '2026-10-20T13:00:00Z' }]),
    ).toEqual({ settled: 1, unknown: 0 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
  })

  test('Tessa says it did not go out: it is a draft again and nothing is offered; she says it did: the stuck draft is removed; both only once the send can no longer land', async () => {
    for (const wentOut of [false, true]) {
      const h = harness()
      await oneToOne(h)
      unwrap(await press(h, CHAT))
      const first = owedSends((await work(h)).owed)[0] as Send
      const early = asHttpish(await h.store.call('resolveSend', first.messageId, wentOut, OWNER_EMAIL))
      expect(early.status).toBe(409)
      expect(early.error).toContain('may still be sending')
      h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)

      const answered = asHttpish(await h.store.call('resolveSend', first.messageId, wentOut, OWNER_EMAIL))
      expect(answered.status).toBe(200)
      expect(owedSends((await work(h)).owed)).toEqual([])
      expect(messages(h, CHAT).map((m) => m.status)).toEqual(wentOut ? ['sent'] : ['sent', 'draft'])
      if (!wentOut) expect(messages(h, CHAT)[1]?.instruction_text).toBeNull()
    }
  })

  test('his own text with these words arriving while the send may still land is the send; once it is past the bound, it is for Tessa to see: "it did not go out" is refused while the copy is held', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const first = owedSends((await work(h)).owed)[0] as Send
    h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)
    // The copy has no key (the phone left it out) and the send is past the bound: it is stored, and the draft stays for Tessa.
    await feed(h, push([person()], [message({ id: 'm9', out: true, text: WORDS, at: '2026-10-20T12:10:00Z' })]))
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending', 'sent'])
    const said = asHttpish(await h.store.call('resolveSend', first.messageId, false, OWNER_EMAIL))
    expect(said.status).toBe(409)
    expect(said.error).toContain('did go out')
    expect(asHttpish(await h.store.call('resolveSend', first.messageId, true, OWNER_EMAIL)).status).toBe(200)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
  })

  test('before the bridge has been offered it at all (it is down), nothing can have gone out, so Tessa may take it back at once', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const id = (messages(h, CHAT)[1] as { id: string }).id
    expect(asHttpish(await h.store.call('resolveSend', id, false, OWNER_EMAIL)).status).toBe(200)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('Claude cannot say whether it went out', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const first = owedSends((await work(h)).owed)[0] as Send
    h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)
    const res = await h.request(AGENT, 'POST', `/api/drafts/${first.messageId}/resolve-send`, { sent: true })
    expect([403, 404]).toContain(res.status)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending'])
  })
})

describe('what the person is shown while a send is going out', () => {
  test('"sending" while it may still land, and the "check your phone" card only once it cannot: stuck is false and sending is true until then', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    expect((await drafts(h))[0]).toMatchObject({ kind: 'sms', stuck: false, sending: true })
    await work(h)
    h.tick(TEXTS_SEND_IN_FLIGHT_MS - 1000)
    expect((await drafts(h))[0]).toMatchObject({ stuck: false, sending: true })
    h.tick(2000)
    const after = (await drafts(h))[0]
    expect(after).toMatchObject({ stuck: true })
    expect(after).not.toHaveProperty('sending')
  })

  test('a send the bridge was never offered shows as sending for five minutes and then is a draft again with a plain note: nothing can have gone out, so nothing is asked', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    h.tick(TEXTS_SEND_NOT_OFFERED_MS - MIN)
    expect((await drafts(h))[0]).toMatchObject({ stuck: false, sending: true })
    h.tick(2 * MIN)
    const back = (await drafts(h))[0] as unknown as Record<string, unknown>
    expect(back).toMatchObject({
      stuck: false,
      refusal: 'Not sent: the texts bridge was not running, or does not send yet. Press Send again.',
    })
    expect(back).not.toHaveProperty('sending')
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    expect(messages(h, CHAT)[1]?.instruction_text).toBeNull()
  })

  test('and it never goes out when the bridge comes back an hour later, or when a bridge that cannot send keeps asking', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    h.tick(60 * MIN)
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
  })
})

describe('what the bridge’s door will and will not do', () => {
  test('a draft is never offered: only a send Tessa pressed (or Claude on her word) is owed, and an outcome naming a draft changes nothing', async () => {
    const h = harness()
    await oneToOne(h)
    const id = conversationOf(h, CHAT)
    const draft = unwrap(
      (await h.store.call('createDraft', { conversationId: id, body: WORDS }, OWNER_EMAIL)) as never,
    ) as { id: string }
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(
      await outcomes(h, [
        {
          kind: 'send',
          messageId: draft.id,
          key: '11111111-2222-4333-8444-555555555555',
          ok: true,
          at: '2026-10-20T12:00:02Z',
        },
      ]),
    ).toEqual({ settled: 0, unknown: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
  })

  test('an outcome names the key the send was offered under: another key settles nothing, and a send cannot be settled twice', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    const wrong = '11111111-2222-4333-8444-555555555555'
    expect(
      await outcomes(h, [
        { kind: 'send', messageId: offered.messageId, key: wrong, ok: true, at: '2026-10-20T12:00:02Z' },
      ]),
    ).toEqual({ settled: 0, unknown: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending'])
    const ok = { kind: 'send', messageId: offered.messageId, key: offered.key, ok: true, at: '2026-10-20T12:00:02Z' }
    expect(await outcomes(h, [ok])).toEqual({ settled: 1, unknown: 0 })
    expect(await outcomes(h, [ok])).toEqual({ settled: 0, unknown: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sent'])
  })

  test('a late answer settles only the claim it was offered under: Tessa took the send back and sent it again, and a late ok naming the old key settles nothing', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const first = owedSends((await work(h)).owed)[0] as Send
    expect(asHttpish(await h.store.call('resolveSend', first.messageId, false, OWNER_EMAIL)).status).toBe(409)
    h.tick(TEXTS_SEND_IN_FLIGHT_MS + 1000)
    expect(asHttpish(await h.store.call('resolveSend', first.messageId, false, OWNER_EMAIL)).status).toBe(200)
    const draft = rows<{ id: string; rev: number }>(
      h,
      `SELECT id, rev FROM message WHERE id = '${first.messageId}'`,
    )[0] as {
      id: string
      rev: number
    }
    unwrap(
      await h.space().send(await asker(OWNER), {
        key: KEY(2),
        draftId: draft.id,
        rev: draft.rev,
        through: (await detail(h, conversationOf(h, CHAT))).through,
      }),
    )
    const second = owedSends((await work(h)).owed)[0] as Send
    expect(second.key).not.toBe(first.key)
    expect(
      await outcomes(h, [
        { kind: 'send', messageId: first.messageId, key: first.key, ok: true, at: '2026-10-20T14:00:00Z' },
      ]),
    ).toEqual({ settled: 0, unknown: 1 })
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'sending'])
    expect(
      await outcomes(h, [
        { kind: 'send', messageId: second.messageId, key: second.key, ok: true, at: '2026-10-20T14:00:01Z' },
      ]),
    ).toEqual({ settled: 1, unknown: 0 })
  })

  test('the contract is bounded: a send outcome needs the draft’s id, a key of its shape and a time, or a short reason', async () => {
    const h = harness()
    const key = '11111111-2222-4333-8444-555555555555'
    const bad = async (o: Record<string, unknown>) =>
      (await h.texts(TEXTS_BRIDGE, '/api/outcomes', { account, outcomes: [o] })).status
    expect(await bad({ kind: 'send', messageId: 'd1', key, ok: true })).toBe(422)
    expect(await bad({ kind: 'send', messageId: 'd1', key: 'nope', ok: true, at: '2026-10-20T12:00:02Z' })).toBe(422)
    expect(await bad({ kind: 'send', messageId: 'd 1', key, ok: true, at: '2026-10-20T12:00:02Z' })).toBe(422)
    expect(await bad({ kind: 'send', messageId: 'd1', key, ok: false })).toBe(422)
    expect(await bad({ kind: 'send', messageId: 'd1', key, ok: false, reason: 'a message: hello <b>' })).toBe(422)
    expect(
      await bad({ kind: 'send', messageId: 'd1', key, ok: true, at: '2026-10-20T12:00:02Z', chat: { id: 'x' } }),
    ).toBe(422)
    expect(await bad({ kind: 'send', messageId: 'd1', key, ok: false, reason: 'NO_SIM' })).toBe(200)
  })

  test('a key on a text that is not the owner’s, or not a key’s shape, is dropped and never refuses the push', async () => {
    const h = harness()
    const res = await h.texts(
      TEXTS_BRIDGE,
      '/api/push',
      push(
        [person()],
        [
          message({ id: 'a', at: EARLY, key: '11111111-2222-4333-8444-555555555555' }),
          message({ id: 'b', out: true, at: EARLY, key: 'not a key' }),
        ],
      ),
    )
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ stored: 2 })
  })
})

describe('Claude’s send of a text draft is the existing instructed send, and nothing more', () => {
  async function draftOf(h: H, chatId = CHAT) {
    const res = await h.request(AGENT, 'POST', '/api/drafts', {
      conversationId: conversationOf(h, chatId),
      body: WORDS,
      why: 'She asked to move it.',
    })
    expect(res.status, JSON.stringify(res.json)).toBe(201)
    return res.json as { id: string; rev: number }
  }
  const claudeSends = async (
    h: H,
    draft: { id: string; rev: number },
    over: Record<string, unknown> = {},
    chatId = CHAT,
  ) =>
    h.request(AGENT, 'POST', `/api/drafts/${draft.id}/send`, {
      rev: draft.rev,
      through: (await detail(h, conversationOf(h, chatId))).through,
      instruction: SAID,
      ...over,
    })
  const allow = async (h: H) =>
    expect((await ownerRequest(h, 'PUT', '/api/settings/claude-sending', { enabled: true })).status).toBe(200)

  test('with her switch off (how it ships) Claude’s send is refused, claims nothing, and the bridge is offered nothing', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    const draft = await draftOf(h)
    expect((await claudeSends(h, draft)).status).toBe(403)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('with the switch on but no instruction, or one that says nothing, it is refused the same way', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    await allow(h)
    const draft = await draftOf(h)
    for (const instruction of [
      undefined,
      null,
      {},
      { text: '', where: 'x', at: SAID.at },
      { ...SAID, where: 'the inbox' },
    ]) {
      const sent = await claudeSends(h, draft, instruction === undefined ? { instruction: undefined } : { instruction })
      expect([403, 422]).toContain(sent.status)
    }
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft'])
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('with the switch on and her instruction recorded it is claimed with the instruction, offered to the bridge, and filed as sent by Claude on her word', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    await allow(h)
    const draft = await draftOf(h)
    const sent = await claudeSends(h, draft)
    expect(sent.status, JSON.stringify(sent.json)).toBe(200)
    expect(sent.json).toMatchObject({ status: 'sending', instruction: { text: SAID.text, where: SAID.where } })

    const offered = owedSends((await work(h)).owed)
    expect(offered).toEqual([expect.objectContaining({ messageId: draft.id, text: WORDS, chatId: CHAT })])
    h.tick(1000)
    await outcomes(h, [{ kind: 'send', messageId: draft.id, ok: true, at: '2026-10-20T12:00:03Z' }])

    const filed = messages(h, CHAT)[1]
    expect(filed).toMatchObject({
      status: 'sent',
      sent_by: `agent:${AGENT_ID}`,
      instruction_text: SAID.text,
    })
    const audit = (await ownerRequest(h, 'GET', '/api/audit')).json as {
      action: string
      actor: string
      after: { instruction?: unknown }
    }[]
    expect(audit.find((a) => a.action === 'message.sending')).toMatchObject({
      actor: `agent:${AGENT_ID}`,
      after: { chat: CHAT, instruction: { text: SAID.text, where: SAID.where } },
    })
  })

  test('over a text that came in after she spoke it is refused: go back to her; and a draft anyone but Claude changed after the instruction is refused', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    await allow(h)
    const draft = await draftOf(h)
    await feed(h, push([person()], [message({ id: 'm2', at: '2026-10-20T12:05:00Z', text: 'Wait, Thursday?' })]))
    h.tick(6 * MIN)
    const refused = await claudeSends(h, draft)
    expect(refused.status).toBe(409)
    expect(messages(h, CHAT).map((m) => m.status)).toEqual(['sent', 'draft', 'sent'])
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('naming a picture on a draft that carries none is refused: it is not the draft the owner approved', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    await allow(h)
    const draft = await draftOf(h)
    const sent = await claudeSends(h, draft, { picture: 'a'.repeat(64) })
    expect(sent.status).toBe(409)
    expect(owedSends((await work(h)).owed)).toEqual([])
  })

  test('Claude’s door has no route that reaches the bridge’s work: reading texts sends nothing', async () => {
    const h = harness()
    await oneToOne(h, { at: EARLY })
    const res = await h.request(AGENT, 'POST', '/agent/texts/api/work', { account, sends: true })
    expect([403, 404]).toContain(res.status)
  })
})

describe('leaving a chat out takes its waiting send with it', () => {
  test('a send waiting on a chat that is left out is not offered, and nothing of it is kept', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const id = conversationOf(h, CHAT)
    expect(asHttpish(await h.store.call('leaveOutTextChat', id, OWNER_EMAIL)).status).toBe(200)
    expect(owedSends((await work(h)).owed)).toEqual([])
    expect(rows<{ n: number }>(h, `SELECT count(*) AS n FROM setting WHERE key LIKE 'texts-send:%'`)[0]?.n).toBe(0)
  })
})

describe('the number is the one the owner texts', () => {
  test('Dana’s number is the join: a text to her chat goes into the chat, not to the number', async () => {
    const h = harness()
    await oneToOne(h)
    unwrap(await press(h, CHAT))
    const offered = owedSends((await work(h)).owed)[0] as Send
    expect(offered.chatId).toBe(CHAT)
    expect(offered).not.toHaveProperty('to')
    expect(DANA).toMatch(/^\+1555/)
  })
})
