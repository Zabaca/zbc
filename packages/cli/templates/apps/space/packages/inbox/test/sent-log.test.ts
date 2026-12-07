import { describe, expect, test } from 'bun:test'
import type { SentLogEntry } from '../src/store/sent-log'
import { AGENT, AGENT_ID, asker, BRIDGE, harness, OWNER, ownerDraft, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { as, ownerRequest } from '../test-support/owner-requests'
import {
  chat,
  group,
  groupMessage,
  member,
  account as tgAccount,
  message as tgMessage,
  push as tgPush,
} from '../test-support/telegram'
import { person, message as textMessage, account as textsAccount, push as textsPush } from '../test-support/texts'

/**
 * THE SENT LOG. What a warehouse is let read of the messages the space sent: when, on what channel, whether it went at a set time, whether it opened its chat, and nothing else. It is worked out from the store's audit
 * (no table of its own), so what is proved here is each fact from the real flow that makes it: a send pressed at once, a send scheduled and made by the alarm, a schedule ended by an edit or by a cancel, the first message
 * to a person on Telegram and in texts, a reply in a chat that exists, and that the answer holds no words, address, name or id of a conversation or a person.
 *
 * The seam is the store's own `call('sentLog')`, which is what the space's Worker asks (src/space-part.ts); the sends are made by the same paths the other send suites use, over the real store on a real SQLite.
 */

type H = ReturnType<typeof harness>

const HOUR = 60 * 60_000
const MIN = 60_000
const WORDS = 'Thanks Dana. Tuesday works for me.'
const KEY = (n: number | string) => `compose-${n}`.padEnd(24, '0')
const iso = (ms: number) => new Date(ms).toISOString()
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}

const log = async (h: H, over: { since?: string | null; limit?: number } = {}) =>
  (await h.store.call('sentLog', { since: over.since ?? null, limit: over.limit ?? 100 })) as {
    sends: SentLogEntry[]
    more: boolean
  }
const sends = async (h: H) => (await log(h)).sends

// ── Gmail ───────────────────────────────────────────────────────────────────────────────────────────────────────

async function live(h: H, setup?: () => void) {
  setup?.()
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
}
const dana = (h: H) => () => h.google.mailbox.add({ id: 'm1', threadId: 't1', subject: 'Quote for the shop' })
const convoId = (h: H, threadId: string): string =>
  (h.db.query(`SELECT id FROM conversation WHERE gmail_thread_id = ?`).get(threadId) as { id: string }).id
const through = async (h: H) =>
  ((await ownerRequest(h, 'GET', `/api/conversations/${convoId(h, 't1')}`)).json as { through: number }).through
async function replyDraft(h: H) {
  const res = await ownerDraft(h, { conversationId: convoId(h, 't1'), body: WORDS })
  expect(res.status, JSON.stringify(res.json)).toBe(201)
  return res.json as { id: string; rev: number }
}
async function pressReply(h: H, draft: { id: string; rev: number }) {
  const res = await as(h, OWNER, 'POST', `/api/drafts/${draft.id}/send`, { rev: draft.rev, through: await through(h) })
  expect(res.status, JSON.stringify(res.json)).toBe(200)
}
async function schedule(h: H, draft: { id: string; rev: number }, at: number) {
  unwrap(
    await h
      .space()
      .scheduleSend(await asker(OWNER), { draftId: draft.id, rev: draft.rev, through: await through(h), at } as never),
  )
}

describe('mail', () => {
  test('a reply pressed at once is one entry: mail, not scheduled, not the first of its thread; the time is when it was filed', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await replyDraft(h)
    h.tick(5 * MIN)
    await pressReply(h, draft)
    const [entry, ...rest] = await sends(h)
    expect(rest).toEqual([])
    expect(entry).toEqual({
      id: expect.any(Number),
      at: iso(h.now()),
      channel: 'mail',
      scheduled: false,
      firstInChat: false,
    })
  })

  test('a new email to someone is the first message of its chat', async () => {
    const h = harness()
    await live(h)
    const made = await ownerRequest(h, 'POST', '/api/drafts', {
      address: 'new@example.com',
      name: 'New Person',
      subject: 'Hello',
      body: 'Hi there.',
    })
    h.tick()
    const draft = made.json as { id: string; rev: number }
    const res = await as(h, OWNER, 'POST', `/api/drafts/${draft.id}/send`, { rev: draft.rev })
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    expect(await sends(h)).toEqual([expect.objectContaining({ channel: 'mail', scheduled: false, firstInChat: true })])
  })

  test('a send made by the alarm at the time it was set for is scheduled', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await replyDraft(h)
    await schedule(h, draft, h.now() + 2 * HOUR)
    expect(await sends(h)).toEqual([])
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toEqual([expect.objectContaining({ channel: 'mail', scheduled: true, firstInChat: false })])
  })

  test('a schedule pressed over by Send before its time is not a scheduled send', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await replyDraft(h)
    await schedule(h, draft, h.now() + 2 * HOUR)
    h.tick(30 * MIN)
    await pressReply(h, draft)
    expect(await sends(h)).toEqual([expect.objectContaining({ scheduled: false })])
    // The time comes and finds a message that is not a draft: nothing more is sent, nothing more is logged.
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toHaveLength(1)
  })

  test('a schedule cancelled, or ended by an edit of the draft, is not in force when the draft is sent later', async () => {
    const h = harness()
    await live(h, dana(h))
    const cancelled = await replyDraft(h)
    await schedule(h, cancelled, h.now() + HOUR)
    unwrap(await h.space().cancelSchedule(await asker(OWNER), cancelled.id))
    h.tick(2 * HOUR)
    await pressReply(h, cancelled)

    h.tick(MIN)
    const edited = await replyDraft(h)
    await schedule(h, edited, h.now() + HOUR)
    const saved = await as(h, OWNER, 'PATCH', `/api/drafts/${edited.id}`, {
      rev: edited.rev,
      body: `${WORDS} Thanks again.`,
    })
    expect(saved.status, JSON.stringify(saved.json)).toBe(200)
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toHaveLength(1)
    await pressReply(h, { id: edited.id, rev: (saved.json as { rev: number }).rev })

    expect((await sends(h)).map((s) => s.scheduled)).toEqual([false, false])
  })

  test('a schedule made again replaces the one before it, and the time it ends on is the one that counts', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await replyDraft(h)
    await schedule(h, draft, h.now() + HOUR)
    await schedule(h, draft, h.now() + 3 * HOUR)
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toEqual([])
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toEqual([expect.objectContaining({ scheduled: true })])
  })

  test('Claude’s scheduled send, made on the owner’s word, is scheduled like the owner’s', async () => {
    const h = harness()
    await live(h, dana(h))
    expect(h.inbox.setClaudeSending(true, OWNER_EMAIL)).toMatchObject({ ok: true })
    const made = await h.request(AGENT, 'POST', '/api/drafts', {
      conversationId: convoId(h, 't1'),
      body: WORDS,
      why: 'She asked for a time.',
    })
    const draft = made.json as { id: string; rev: number }
    const said = { text: 'send it at three', where: 'session main', at: '2026-10-20T12:04:00Z' }
    const at = iso(h.now() + 2 * HOUR)
    const res = await h.request(AGENT, 'POST', `/api/drafts/${draft.id}/schedule`, {
      rev: draft.rev,
      through: await through(h),
      instruction: said,
      at,
    })
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(await sends(h)).toEqual([expect.objectContaining({ channel: 'mail', scheduled: true })])
    expect(AGENT_ID).toBeTruthy()
  })
})

// ── Telegram ────────────────────────────────────────────────────────────────────────────────────────────────────

const ANA = member('3001', 'Ana Ruiz')
const tgPost = async (h: H, path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
const tgWork = (h: H) => tgPost(h, '/api/work', { account: tgAccount })
const tgOutcome = (h: H, o: Record<string, unknown>) => {
  const raw = rows<{ value: string }>(
    h,
    `SELECT value FROM setting WHERE key = 'telegram-send:${String(o.messageId)}'`,
  )[0]?.value
  const randomId = (JSON.parse(raw ?? '{}') as { randomId?: string }).randomId ?? '1'
  return tgPost(h, '/api/outcomes', { account: tgAccount, outcomes: [{ randomId, ...o }] })
}
const tgPress = async (h: H, draft: { id: string; rev: number }, key = KEY(1)) =>
  h.space().send(await asker(OWNER), { key, draftId: draft.id, rev: draft.rev, through: null })

async function inAGroup(h: H) {
  await tgPost(
    h,
    '/api/push',
    tgPush([group()], [groupMessage({ id: 1, at: '2026-10-20T11:00:00Z', sender: ANA, text: 'hello' })]),
  )
}
async function draftToAna(h: H) {
  const contactId = (rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = 'Ana Ruiz'`)[0] as { id: string }).id
  return unwrap(
    (await h.store.call('createDraft', { contactId, body: 'Hi Ana, are you coming Friday?' }, OWNER_EMAIL)) as never,
  ) as {
    id: string
    rev: number
  }
}

describe('Telegram', () => {
  test('the first message to a person is the first of its chat, and a message in a chat that exists is not', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftToAna(h)
    unwrap(await tgPress(h, draft))
    await tgWork(h)
    h.tick(2000)
    await tgOutcome(h, { kind: 'send', messageId: draft.id, ok: true, telegramId: 88, at: '2026-10-20T12:00:02Z' })
    expect(await sends(h)).toEqual([
      expect.objectContaining({ channel: 'telegram', scheduled: false, firstInChat: true }),
    ])

    // A reply in the chat that send opened.
    const convo = (
      rows<{ id: string }>(h, `SELECT id FROM conversation WHERE telegram_chat_id = '3001'`)[0] as { id: string }
    ).id
    const detail = (await h.request(AGENT, 'GET', `/api/conversations/${convo}`)).json as { through: number }
    h.tick(MIN)
    unwrap(
      await h.space().send(await asker(OWNER), {
        key: KEY(2),
        conversationId: convo,
        through: detail.through,
        text: 'See you there.',
      } as never),
    )
    await tgWork(h)
    h.tick(2000)
    const second = rows<{ id: string }>(h, `SELECT id FROM message WHERE status = 'sending'`)[0] as { id: string }
    await tgOutcome(h, { kind: 'send', messageId: second.id, ok: true, telegramId: 89, at: '2026-10-20T12:02:02Z' })
    expect((await sends(h)).map((s) => [s.channel, s.firstInChat])).toEqual([
      ['telegram', true],
      ['telegram', false],
    ])
  })

  test('the first message is still found when the copy in the bridge’s own stream arrived first and the draft is gone', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftToAna(h)
    unwrap(await tgPress(h, draft))
    await tgWork(h)
    await tgPost(
      h,
      '/api/push',
      tgPush(
        [chat({ id: '3001', name: 'Ana Ruiz' })],
        [
          tgMessage({
            chatId: '3001',
            id: 88,
            out: true,
            at: '2026-10-20T12:00:02Z',
            text: 'Hi Ana, are you coming Friday?',
          }),
        ],
      ),
    )
    await tgOutcome(h, { kind: 'send', messageId: draft.id, ok: true, telegramId: 88, at: '2026-10-20T12:00:02Z' })
    expect(rows(h, `SELECT 1 FROM message WHERE id = '${draft.id}'`)).toHaveLength(0)
    expect(await sends(h)).toEqual([expect.objectContaining({ channel: 'telegram', firstInChat: true })])
  })

  test('a message claimed for the bridge and not yet taken by Telegram is not a send yet', async () => {
    const h = harness()
    await inAGroup(h)
    const draft = await draftToAna(h)
    unwrap(await tgPress(h, draft))
    await tgWork(h)
    expect(await sends(h)).toEqual([])
  })
})

// ── Texts ───────────────────────────────────────────────────────────────────────────────────────────────────────

const textsPost = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json

describe('texts', () => {
  test('a reply in a chat that exists is not the first of its chat; a text to a number with no chat is', async () => {
    const h = harness()
    await textsPost(
      h,
      '/api/push',
      textsPush([person()], [textMessage({ id: 'm1', text: 'Can we move it?', at: '2026-10-20T11:00:00Z' })]),
    )
    const convo = (
      rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = 'c-2001'`)[0] as { id: string }
    ).id
    const detail = (await h.request(AGENT, 'GET', `/api/conversations/${convo}`)).json as { through: number }
    unwrap(
      await h.space().send(await asker(OWNER), {
        key: KEY(1),
        conversationId: convo,
        through: detail.through,
        text: 'Friday works.',
      } as never),
    )
    const owed = (await textsPost(h, '/api/work', { account: textsAccount, sends: true })).owed as {
      kind: string
      messageId: string
      key: string
    }[]
    const first = owed.find((o) => o.kind === 'send') as { messageId: string; key: string }
    h.tick(2000)
    await textsPost(h, '/api/outcomes', {
      account: textsAccount,
      outcomes: [{ kind: 'send', messageId: first.messageId, key: first.key, ok: true, at: '2026-10-20T12:00:02Z' }],
    })

    const made = await ownerDraft(h, {
      address: '+15555550199',
      name: 'New Person',
      body: 'Friday works for me.',
      subject: '',
    })
    expect(made.status, JSON.stringify(made.json)).toBe(201)
    const draft = made.json as { id: string; rev: number }
    unwrap(
      await h
        .space()
        .send(await asker(OWNER), { key: KEY(2), draftId: draft.id, rev: draft.rev, through: null } as never),
    )
    const owed2 = (await textsPost(h, '/api/work', { account: textsAccount, sends: true })).owed as {
      kind: string
      messageId: string
      key: string
    }[]
    const second = owed2.find((o) => o.kind === 'send') as { messageId: string; key: string }
    h.tick(1000)
    await textsPost(h, '/api/outcomes', {
      account: textsAccount,
      outcomes: [
        {
          kind: 'send',
          messageId: second.messageId,
          key: second.key,
          ok: true,
          at: '2026-10-20T12:00:03Z',
          chat: { id: 'c-9100', kind: 'person', name: '+15555550199', address: '+15555550199' },
        },
      ],
    })
    expect((await sends(h)).map((s) => [s.channel, s.scheduled, s.firstInChat])).toEqual([
      ['texts', false, false],
      ['texts', false, true],
    ])
  })
})

// ── What the log is ─────────────────────────────────────────────────────────────────────────────────────────────

describe('what the log holds', () => {
  test('an entry has five fields and none holds words, an address, a name or the id of a conversation, a message or a person', async () => {
    const h = harness()
    await live(h, dana(h))
    await pressReply(h, await replyDraft(h))
    const page = await log(h)
    expect(
      page.sends.every(
        (s) =>
          JSON.stringify(Object.keys(s).sort()) === JSON.stringify(['at', 'channel', 'firstInChat', 'id', 'scheduled']),
      ),
    ).toBe(true)
    const text = JSON.stringify(page)
    for (const secret of [
      WORDS,
      'Tuesday',
      'dana@example.com',
      'Dana',
      'Quote for the shop',
      'tessa@northfield.example',
      'Tessa',
      convoId(h, 't1'),
    ]) {
      expect(text).not.toContain(secret)
    }
    for (const row of rows<{ id: string }>(h, `SELECT id FROM message`)) expect(text).not.toContain(row.id)
  })

  test('it is read from a time: a send at or after `since` is in, an earlier one is not, and the same send has the same id however it is read', async () => {
    const h = harness()
    await live(h, dana(h))
    const first = await replyDraft(h)
    h.tick(HOUR)
    await pressReply(h, first)
    h.tick(HOUR)
    const second = await replyDraft(h)
    await pressReply(h, second)
    const all = await sends(h)
    expect(all).toHaveLength(2)
    const later = await log(h, { since: all[1]?.at ?? '' })
    expect(later.sends).toEqual([all[1] as SentLogEntry])
    expect((await log(h, { since: iso(h.now() + MIN) })).sends).toEqual([])
    expect(all[0]?.id).toBeLessThan(all[1]?.id ?? 0)
  })

  test('a page is cut at the limit, says there is more, and the next read from the last entry’s time finds the rest (and that entry again, under its same id)', async () => {
    const h = harness()
    await live(h, dana(h))
    for (let i = 0; i < 3; i++) {
      h.tick(MIN)
      await pressReply(h, await replyDraft(h))
    }
    const page = await log(h, { limit: 2 })
    expect(page.sends).toHaveLength(2)
    expect(page.more).toBe(true)
    const rest = await log(h, { since: page.sends[1]?.at ?? '', limit: 2 })
    expect(rest.more).toBe(false)
    expect(rest.sends.map((s) => s.id)).toEqual([
      page.sends[1]?.id as number,
      ...(await sends(h)).slice(2).map((s) => s.id),
    ])
  })

  test('with nothing sent the log is empty', async () => {
    const h = harness()
    expect(await log(h)).toEqual({ sends: [], more: false })
  })
})
