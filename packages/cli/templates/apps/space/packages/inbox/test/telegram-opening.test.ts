import { describe, expect, test } from 'bun:test'
import { createInstall } from '@space/workspace'
import { putPeople } from '../src/store/people'
import { TELEGRAM_NEW_CHAT_WINDOW_MS, TELEGRAM_NEW_CHATS_PER_DAY } from '../src/telegram/wire'
import { AGENT, AGENT_ID, asker, BRIDGE, harness, OWNER, TEAM } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { sqlOver } from '../test-support/sql-over-sqlite'
import { account, chat, group, groupMessage, member, message, push } from '../test-support/telegram'

/**
 * THE FIRST MESSAGE TO SOMEONE THE OWNER SHARES ONLY A GROUP WITH. A draft to a Telegram person who has no one-to-one chat here used to be refused ("send it yourself in Telegram, then press Mark sent"). Where the person is one the
 * bridge has seen (the space cannot know that: it asks the bridge, which answers with a refusal in words when it has not), the send opens the chat: the same claim, owed to the bridge as a send marked `open`, and the sent message
 * is filed in a conversation made for it, so their reply lands there as usual. Protected: one PERSON per draft (never a group, a channel or a bot, never someone who already has a chat here), words only, a cap on how many new
 * chats the space opens in a day, and the owner's (or Claude's, on the owner's word) alone.
 *
 * The seam is the bridge's door as a function over the real store (`h.bridge`), as the other Telegram suites use it. What this cannot show is Telegram (that the bridge's `messages.sendMessage` to an input peer built from a
 * remembered access hash opens the chat): the bridge's own tests show what it does with the offer, and the hand test shows Telegram.
 */

type H = ReturnType<typeof harness>

const ANA = member('3001', 'Ana Ruiz')
const BEN = member('3002', 'Ben Cole')
const BOT = member('3009', 'Weather', { bot: true })
const KEY = (n: number | string) => `compose-${n}`.padEnd(24, '0')
const WORDS = 'Hi Ana, it is Tessa. Are you coming Friday?'
const MIN = 60_000
const SAID = { text: 'send it', where: 'session main', at: '2026-10-20T12:04:00Z' }

const post = async (h: H, path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H) => post(h, '/api/work', { account })
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
const asHttpish = (r: unknown): { status: number; error: string } => {
  const x = r as { ok: boolean; status?: number; error?: string }
  return x.ok ? { status: 200, error: '' } : { status: x.status ?? 0, error: x.error ?? '' }
}
type Owed = { kind: string; messageId: string; chatId: string; text: string; randomId: string; open?: true }
const sendsOwed = (owed: { kind: string }[]) => owed.filter((o) => o.kind === 'send') as Owed[]
const randomIdOf = (h: H, messageId: string): string =>
  (
    JSON.parse(
      rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'telegram-send:${messageId}'`)[0]?.value ??
        '{}',
    ) as { randomId?: string }
  ).randomId ?? '1'
const outcome = (h: H, o: Record<string, unknown>) =>
  post(h, '/api/outcomes', { account, outcomes: [{ randomId: randomIdOf(h, String(o.messageId)), ...o }] })

/** Ana and Ben write in a supergroup the owner is in: their contacts exist, and neither has a chat of their own with the owner. */
async function inAGroup(h: H, who = [ANA, BEN]) {
  await feed(
    h,
    push(
      [group()],
      who.map((m, i) =>
        groupMessage({ id: i + 1, at: `2026-10-20T11:0${i}:00Z`, sender: m, text: `hello from ${m.name}` }),
      ),
    ),
  )
}

const contactOf = (h: H, name: string): string =>
  (rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = '${name}'`)[0] as { id: string }).id

/** A draft to the person, on no conversation, as the owner's own (or Claude's) hand makes one. */
async function draftTo(h: H, name: string, body = WORDS, by: 'owner' | 'claude' = 'owner') {
  const contactId = contactOf(h, name)
  if (by === 'claude') {
    const res = await h.request(AGENT, 'POST', '/api/drafts', { contactId, body, why: 'He asked me to write to her.' })
    expect(res.status, JSON.stringify(res.json)).toBe(201)
    return res.json as { id: string; rev: number; conversationId: string | null; kind: string }
  }
  return unwrap((await h.store.call('createDraft', { contactId, body }, OWNER_EMAIL)) as never) as {
    id: string
    rev: number
    conversationId: string | null
    kind: string
  }
}

/** The owner presses Send on the draft, as the space's card does for one on no conversation. */
async function press(h: H, draft: { id: string; rev: number }, key = KEY(1)) {
  return h.space().send(await asker(OWNER), { key, draftId: draft.id, rev: draft.rev, through: null })
}

const conversationOf = (h: H, chatId: string) =>
  rows<{ id: string; telegram_kind: string | null }>(
    h,
    `SELECT id, telegram_kind FROM conversation WHERE telegram_chat_id = '${chatId}'`,
  )[0]

describe('a draft to someone with no chat here can open one', () => {
  test('the card is offered Send (canTelegram), the press is claimed and owed to the bridge as an `open` send of words only, and no chat exists until Telegram has taken it', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftTo(h, 'Ana Ruiz')
    expect(draft).toMatchObject({ kind: 'telegram', conversationId: null })

    const listed = unwrap(await h.space().drafts(await asker(OWNER)))
    expect(listed.find((d) => d.id === draft.id)).toMatchObject({ kind: 'telegram', canTelegram: true })

    const sent = unwrap(await press(h, draft))
    expect(sent).toMatchObject({ status: 'sending' })
    expect(conversationOf(h, '3001')).toBeUndefined()

    const offered = sendsOwed((await work(h)).owed)
    expect(offered).toEqual([expect.objectContaining({ messageId: draft.id, chatId: '3001', text: WORDS, open: true })])
    expect(rows(h, `SELECT 1 FROM setting WHERE key = 'telegram-open:${draft.id}'`)).toHaveLength(1)
  })

  test('when Telegram has taken it the message is filed in a new one-to-one conversation with them, as the owner’s own, read and closed; their reply lands in that same conversation', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftTo(h, 'Ana Ruiz')
    unwrap(await press(h, draft))
    await work(h)
    h.tick(2000)
    expect(
      await outcome(h, { kind: 'send', messageId: draft.id, ok: true, telegramId: 88, at: '2026-10-20T12:00:02Z' }),
    ).toEqual({ settled: 1, unknown: 0 })

    const made = conversationOf(h, '3001')
    expect(made).toMatchObject({ telegram_kind: 'user' })
    const filed = rows<Record<string, unknown>>(h, `SELECT * FROM message WHERE id = '${draft.id}'`)[0]
    expect(filed).toMatchObject({
      status: 'sent',
      conversation_id: made?.id,
      arrival_key: '3001:88',
      telegram_msg_id: 88,
      sent_by: OWNER_EMAIL,
      body: WORDS,
    })
    expect(filed?.read_at).not.toBeNull()
    expect(filed?.closed_at).not.toBeNull()
    // The person is the conversation's participant, under the identity the group's message made.
    expect(
      rows<{ contact_id: string }>(
        h,
        `SELECT i.contact_id FROM participant p JOIN identity i ON i.id = p.identity_id WHERE p.conversation_id = '${made?.id}'`,
      ),
    ).toEqual([{ contact_id: contactOf(h, 'Ana Ruiz') }])
    expect(sendsOwed((await work(h)).owed)).toEqual([])

    // Their reply, from their own chat, is the same conversation and the same contact.
    await feed(
      h,
      push(
        [chat({ id: '3001', name: 'Ana Ruiz' })],
        [message({ chatId: '3001', id: 89, at: '2026-10-20T12:05:00Z', text: 'Yes!' })],
      ),
    )
    expect(rows(h, `SELECT 1 FROM conversation WHERE telegram_chat_id = '3001'`)).toHaveLength(1)
    expect(rows(h, `SELECT 1 FROM message WHERE conversation_id = '${made?.id}'`)).toHaveLength(2)
    expect(rows(h, `SELECT 1 FROM contact WHERE name = 'Ana Ruiz'`)).toHaveLength(1)
  })

  test('the copy of the message in the bridge’s own stream can arrive first: it makes the conversation, and the outcome then finds it and files nothing twice', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftTo(h, 'Ana Ruiz')
    unwrap(await press(h, draft))
    await work(h)

    await feed(
      h,
      push(
        [chat({ id: '3001', name: 'Ana Ruiz' })],
        [message({ chatId: '3001', id: 88, out: true, at: '2026-10-20T12:00:02Z', text: WORDS })],
      ),
    )
    expect(rows(h, `SELECT 1 FROM message WHERE conversation_id IS NULL AND status = 'sending'`)).toHaveLength(1)
    expect(
      await outcome(h, { kind: 'send', messageId: draft.id, ok: true, telegramId: 88, at: '2026-10-20T12:00:02Z' }),
    ).toEqual({ settled: 1, unknown: 0 })

    const made = conversationOf(h, '3001')
    expect(rows(h, `SELECT 1 FROM conversation WHERE telegram_chat_id = '3001'`)).toHaveLength(1)
    expect(
      rows<{ status: string; arrival_key: string }>(
        h,
        `SELECT status, arrival_key FROM message WHERE conversation_id = '${made?.id}'`,
      ),
    ).toEqual([{ status: 'sent', arrival_key: '3001:88' }])
    expect(rows(h, `SELECT 1 FROM message WHERE id = '${draft.id}'`)).toHaveLength(0)
  })

  test('Claude’s send on the owner’s word opens the chat the same way, and is filed as Claude’s with the instruction', async () => {
    const h = harness()
    await inAGroup(h)
    h.inbox.setClaudeSending(true, OWNER_EMAIL)
    const draft = await draftTo(h, 'Ana Ruiz', WORDS, 'claude')
    const sent = await h.request(AGENT, 'POST', `/api/drafts/${draft.id}/send`, { rev: draft.rev, instruction: SAID })
    expect(sent.status, JSON.stringify(sent.json)).toBe(200)
    expect(sendsOwed((await work(h)).owed)).toEqual([expect.objectContaining({ chatId: '3001', open: true })])
    await outcome(h, { kind: 'send', messageId: draft.id, ok: true, telegramId: 90, at: '2026-10-20T12:00:03Z' })
    expect(rows<Record<string, unknown>>(h, `SELECT * FROM message WHERE id = '${draft.id}'`)[0]).toMatchObject({
      status: 'sent',
      sent_by: `agent:${AGENT_ID}`,
      instruction_text: SAID.text,
      arrival_key: '3001:90',
    })
  })
})

describe('what is never opened', () => {
  test('a group, a bot and a person who already has a chat here are refused in words, nothing is claimed, and the card is not offered Send', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group(), chat({ id: '3003', name: 'Cara Diaz' })],
        [
          groupMessage({ id: 1, sender: ANA }),
          groupMessage({ id: 2, sender: BOT }),
          message({ chatId: '3003', id: 1 }),
        ],
      ),
    )
    const listed = unwrap(await h.space().drafts(await asker(OWNER)))
    expect(listed).toEqual([])

    for (const [name, words] of [
      ['Founders', 'one person'],
      ['Weather', 'bot'],
      ['Cara Diaz', 'already has a chat'],
    ] as const) {
      const draft = await draftTo(h, name)
      const refused = asHttpish(
        await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null }, OWNER_EMAIL),
      )
      expect(refused, name).toMatchObject({ status: 422 })
      expect(refused.error, name).toContain(words)
      expect(rows(h, `SELECT 1 FROM setting WHERE key = 'telegram-open:${draft.id}'`)).toHaveLength(0)
    }
    expect(sendsOwed((await work(h)).owed)).toEqual([])
    const after = unwrap(await h.space().drafts(await asker(OWNER)))
    expect(after.some((d) => d.canTelegram === true)).toBe(false)
  })

  test('a first message carries words only: a picture attached by the press is refused and nothing is claimed', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftTo(h, 'Ana Ruiz')
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const refused = asHttpish(
      await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null }, OWNER_EMAIL, [
        { name: 'a.png', type: 'image/png', bytes: png },
      ]),
    )
    expect(refused.status).toBe(422)
    expect(refused.error).toContain('words only')
    expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${draft.id}'`)).toEqual([
      { status: 'draft' },
    ])
  })

  test('a person of the install is not the owner: even one who is on the owner’s Gmail account sends nothing from the owner’s Telegram', async () => {
    const ALEX = 'alex@harborline.example'
    const BEA = 'bea@harborline.example'
    const install = createInstall({
      company: {
        id: 'harborline',
        name: 'Harborline Boats',
        domain: 'harborline.example',
        timeZone: 'America/Los_Angeles',
      },
      access: { teamDomain: TEAM },
      formsService: { contact: 'help@harborline.example' },
      space: { host: 'space.harborline.example', sessionDuration: '730h' },
      people: [
        { address: ALEX, name: 'Alex', mailName: 'Alex Rowe', role: 'owner' },
        { address: BEA, name: 'Bea', role: 'member' },
      ],
      businesses: [],
      cloudflareMailboxes: [],
      agent: { path: '/agent/inbox' },
      switches: { claudeScript: true },
    })
    const h = harness({}, { install, mailboxes: [] })
    h.google.mailbox.address = ALEX
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    // Bea is on the owner's Gmail account, so the draft (which has no mailbox of its own, and so goes from the default account) is on a mailbox she may send from.
    const gmail = (h.inbox.mailboxRowAt(ALEX) as { id: string }).id
    putPeople(sqlOver(h.db), gmail, [ALEX, BEA], 'test', new Date(h.now()).toISOString())
    await inAGroup(h)
    const draft = unwrap(
      (await h.store.call('createDraft', { contactId: contactOf(h, 'Ana Ruiz'), body: WORDS }, ALEX)) as never,
    ) as { id: string; rev: number }
    const refused = asHttpish(await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null }, BEA))
    expect(refused.status).toBe(403)
    // Not the mailbox gate (she is on it): the owner's Telegram gate.
    expect(refused.error).toContain('sends, and Claude on his instruction')
    expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${draft.id}'`)).toEqual([
      { status: 'draft' },
    ])
    expect(rows(h, `SELECT 1 FROM setting WHERE key = 'telegram-open:${draft.id}'`)).toHaveLength(0)
    // The owner's own press goes.
    expect(asHttpish(await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null }, ALEX)).status).toBe(
      200,
    )
  })

  test('a person who writes to the owner first has a chat: the draft is then refused, and the reply is made on that chat', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftTo(h, 'Ana Ruiz')
    await feed(
      h,
      push(
        [chat({ id: '3001', name: 'Ana Ruiz' })],
        [message({ chatId: '3001', id: 5, text: 'Hey, are you around?' })],
      ),
    )
    const refused = asHttpish(await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null }, OWNER_EMAIL))
    expect(refused.status).toBe(422)
    expect(refused.error).toContain('already has a chat')
  })
})

describe('the account is the owner’s own, so the space opens few chats', () => {
  async function many(h: H, n: number) {
    const people = Array.from({ length: n }, (_, i) =>
      member(`31${String(i).padStart(2, '0')}`, `Person ${String.fromCharCode(65 + i)}`),
    )
    await inAGroup(h, people)
    return people
  }

  test(`${TELEGRAM_NEW_CHATS_PER_DAY} new chats in a rolling day are opened and the next is refused in a plain sentence naming the limit, nothing claimed; a place frees when the oldest is a day old`, async () => {
    const h = harness()
    const people = await many(h, TELEGRAM_NEW_CHATS_PER_DAY + 1)
    for (const [i, p] of people.slice(0, TELEGRAM_NEW_CHATS_PER_DAY).entries()) {
      const draft = await draftTo(h, p.name)
      expect(unwrap(await press(h, draft, KEY(i + 1)))).toMatchObject({ status: 'sending' })
      h.tick(MIN)
    }
    const last = await draftTo(h, (people[TELEGRAM_NEW_CHATS_PER_DAY] as { name: string }).name)
    const refused = asHttpish(await h.store.call('sendDraft', last.id, { rev: last.rev, through: null }, OWNER_EMAIL))
    expect(refused.status).toBe(409)
    expect(refused.error).toContain(`${TELEGRAM_NEW_CHATS_PER_DAY} new Telegram chats in the last day`)
    expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${last.id}'`)).toEqual([
      { status: 'draft' },
    ])
    // The card is still offered Send: the limit is said when the press is made, in words.
    expect(unwrap(await h.space().drafts(await asker(OWNER))).find((d) => d.id === last.id)).toMatchObject({
      canTelegram: true,
    })

    // A day after the first, its place is free again.
    h.tick(TELEGRAM_NEW_CHAT_WINDOW_MS - TELEGRAM_NEW_CHATS_PER_DAY * MIN + MIN)
    expect(
      asHttpish(await h.store.call('sendDraft', last.id, { rev: last.rev, through: null }, OWNER_EMAIL)).status,
    ).toBe(200)
  })

  test('the space cannot get round it with a repeat: one draft takes one place however often it is claimed and handed back', async () => {
    const h = harness()
    const people = await many(h, 1)
    const draft = await draftTo(h, (people[0] as { name: string }).name)
    for (let i = 0; i < 3; i += 1) {
      unwrap(await press(h, draft, KEY(i + 1)))
      const offered = sendsOwed((await work(h)).owed)
      await outcome(h, { kind: 'send', messageId: draft.id, ok: false, reason: 'PEER_FLOOD' })
      expect(offered).toHaveLength(1)
      const back = rows<{ rev: number }>(h, `SELECT rev FROM message WHERE id = '${draft.id}'`)[0] as { rev: number }
      draft.rev = back.rev
    }
    expect(rows(h, `SELECT 1 FROM setting WHERE key LIKE 'telegram-open:%'`)).toHaveLength(1)
  })

  test('a refusal that never reached Telegram (the bridge has not seen them, or does not know the chat) gives its place back; Telegram’s own flood answer does not', async () => {
    const h = harness()
    const people = await many(h, 3)
    const results: Record<string, string> = {}
    for (const [i, reason] of ['USER_NOT_KNOWN', 'UNKNOWN_CHAT', 'PEER_FLOOD'].entries()) {
      const draft = await draftTo(h, (people[i] as { name: string }).name)
      unwrap(await press(h, draft, KEY(i + 1)))
      await work(h)
      await outcome(h, { kind: 'send', messageId: draft.id, ok: false, reason })
      results[reason] =
        rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'telegram-send-failed:${draft.id}'`)[0]
          ?.value ?? ''
      expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${draft.id}'`)).toEqual([
        { status: 'draft' },
      ])
    }
    // Only the flood answer still holds a place.
    expect(rows(h, `SELECT 1 FROM setting WHERE key LIKE 'telegram-open:%'`)).toHaveLength(1)
    // Each says why in words and what the owner can do.
    expect(results.USER_NOT_KNOWN).toContain('cannot address this person')
    expect(results.USER_NOT_KNOWN).toContain('Mark sent')
    expect(results.PEER_FLOOD).toContain('limiting new chats')
  })

  test('a send the bridge was never offered (it is down) hands the draft back and its place with it', async () => {
    const h = harness()
    const people = await many(h, 1)
    const draft = await draftTo(h, (people[0] as { name: string }).name)
    unwrap(await press(h, draft))
    expect(rows(h, `SELECT 1 FROM setting WHERE key LIKE 'telegram-open:%'`)).toHaveLength(1)
    h.tick(6 * MIN)
    unwrap(await h.space().drafts(await asker(OWNER)))
    expect(rows<{ status: string }>(h, `SELECT status FROM message WHERE id = '${draft.id}'`)).toEqual([
      { status: 'draft' },
    ])
    expect(rows(h, `SELECT 1 FROM setting WHERE key LIKE 'telegram-open:%'`)).toHaveLength(0)
  })
})
