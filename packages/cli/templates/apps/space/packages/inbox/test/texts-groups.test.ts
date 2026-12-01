import { describe, expect, test } from 'bun:test'
import { AGENT, asHttp, asker, harness, OWNER, ownerDraft, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { account, ELI, group, groupMessage, MINA, message, person, push } from '../test-support/texts'

/**
 * GROUPS. A group chat is one conversation under one contact that stands for it, named as the phone names it; every member who writes is a person (the same one as their one-to-one chat); it is never Needs reply, a
 * live message in it reopens a group the owner closed as a one-to-one chat's does (a mirror never does), and it can be answered from the space. The seam is the same as the other texts suites': the bridge's door as a function over the real store on a real SQLite, then
 * Claude's script and the space's own views for what comes back. What this cannot show is the phone: that the library describes a group, its members and who wrote each text as the bridge's fake says it does.
 */

type H = ReturnType<typeof harness>

const KEY = (n: number | string) => `compose-${n}`.padEnd(24, '0')
const G = 'g-9001'
const EARLY = '2026-10-20T11:00:00Z'

const post = async (h: H, path: string, body: unknown) => (await h.texts(TEXTS_BRIDGE, path, body)).json
const feed = (h: H, body: unknown) => post(h, '/api/push', body)
const work = (h: H, over: Record<string, unknown> = {}) => post(h, '/api/work', { account, sends: true, ...over })
const outcomes = (h: H, list: Record<string, unknown>[]) => post(h, '/api/outcomes', { account, outcomes: list })
const queue = async (h: H, filter = 'inbox') => (await h.request(AGENT, 'GET', `/api/queue?filter=${filter}`)).json
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const count = (h: H, table: string) =>
  (rows<{ n: number }>(h, `SELECT count(*) AS n FROM ${table}`)[0] as { n: number }).n
const idOf = (h: H, name: string) =>
  (rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = '${name}'`)[0] as { id: string }).id
const conversationOf = (h: H, chatId: string) =>
  (rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = '${chatId}'`)[0] as { id: string }).id
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
const detail = async (h: H, id: string) => (await h.request(AGENT, 'GET', `/api/conversations/${id}`)).json
const messages = (h: H, chatId: string) =>
  rows<{
    id: string
    status: string
    direction: string
    body: string
    from_header: string
    arrival_key: string | null
    read_at: string | null
    closed_at: string | null
    sent_by: string | null
  }>(
    h,
    `SELECT m.id, m.status, m.direction, m.body, m.from_header, m.arrival_key, m.read_at, m.closed_at, m.sent_by FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.text_chat_id = '${chatId}' ORDER BY m.rowid`,
  )

/** Close a conversation the way the owner does (read it, then close it), through the store. */
async function close(h: H, conversationId: string) {
  const through = rows<{ n: number }>(
    h,
    `SELECT max(rowid) AS n FROM message WHERE conversation_id = '${conversationId}'`,
  )[0]?.n
  expect(
    asHttp(await h.store.call('changeConversation', conversationId, 'read', OWNER_EMAIL, through ?? null)).status,
  ).toBe(200)
  expect(
    asHttp(await h.store.call('changeConversation', conversationId, 'close', OWNER_EMAIL, through ?? null)).status,
  ).toBe(200)
}

describe('a group comes in as one conversation under its own name', () => {
  test('one conversation and one row named as the phone names it, each message showing who wrote it, and nobody a participant but the group', async () => {
    const h = harness()
    const res = await feed(
      h,
      push(
        [group()],
        [
          groupMessage({ id: 'g1', text: 'Chapter nine?', sender: ELI, at: EARLY }),
          groupMessage({ id: 'g2', text: 'Done', sender: MINA, at: '2026-10-20T11:01:00Z' }),
          groupMessage({ id: 'g3', text: 'Same', out: true, at: '2026-10-20T11:02:00Z' }),
        ],
      ),
    )
    expect(res).toEqual({ stored: 3, repeated: 0, leftOut: 0, groups: 0, skipped: 0, leftOutChats: [] })
    const q = await queue(h)
    expect(q.rows).toHaveLength(1)
    expect(q.rows[0]).toMatchObject({
      title: 'Book club',
      mailbox: { name: 'Texts' },
      mailboxKind: 'texts',
      telegramChat: 'group',
      unread: true,
      open: true,
      bulk: false,
    })
    const page = await detail(h, q.rows[0].id)
    expect(page.messages.map((m: { from: string; direction: string }) => [m.from, m.direction])).toEqual([
      ['Eli Park', 'in'],
      ['Mina Cho', 'in'],
      ['Tessa Marlow', 'out'],
    ])
    expect(page.contacts.map((c: { name: string }) => c.name)).toEqual(['Book club'])
    expect(rows(h, 'SELECT * FROM participant')).toHaveLength(1)
    // The group's own contact is no number and no business sender's: its identity says so.
    expect(
      rows<{ kind: string; address: string }>(
        h,
        `SELECT kind, address FROM identity WHERE contact_id = '${idOf(h, 'Book club')}'`,
      ),
    ).toEqual([{ kind: 'manual', address: `text-group:${G}` }])
  })

  test('the same group pushed again stores once, and a second group is a second conversation', async () => {
    const h = harness()
    const body = push([group()], [groupMessage({ id: 'g1', sender: ELI })])
    expect((await feed(h, body)).stored).toBe(1)
    expect(await feed(h, body)).toMatchObject({ stored: 0, repeated: 1 })
    await feed(
      h,
      push([group({ id: 'g-9002', name: 'Garden' })], [groupMessage({ id: 'g1', chatId: 'g-9002', sender: ELI })]),
    )
    expect(count(h, 'conversation')).toBe(2)
  })

  test('a group the phone gives no name is named by its members, else plainly', async () => {
    const h = harness()
    await feed(h, push([group({ name: '' })], [groupMessage({ id: 'g1', sender: ELI })]))
    expect((await queue(h)).rows[0].title).toBe('Eli Park')
    await feed(
      h,
      push([{ id: 'g-9002', kind: 'group', name: '' }], [groupMessage({ id: 'g1', chatId: 'g-9002', sender: ELI })]),
    )
    expect((await queue(h)).rows.map((r: { title: string }) => r.title).sort()).toEqual(['Eli Park', 'Group text'])
  })

  test('a text with no sender number is filed under the group itself, headed by the name the phone gave', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group()],
        [
          groupMessage({ id: 'g1', sender: { name: 'Someone' } }),
          groupMessage({ id: 'g2', at: '2026-11-05T10:03:00Z' }),
        ],
      ),
    )
    expect(messages(h, G).map((m) => m.from_header)).toEqual(['Someone', 'Book club'])
    expect(count(h, 'contact')).toBe(1)
  })
})

describe('every member who writes is a person', () => {
  test('a contact per sender, once, the same contact as their one-to-one chat, and the owner is none', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person({ id: 'c-2002', name: 'Eli Park', address: ELI.address })],
        [message({ id: 'm1', chatId: 'c-2002', text: 'just us', at: EARLY })],
      ),
    )
    await feed(
      h,
      push(
        [group()],
        [
          groupMessage({ id: 'g1', sender: ELI, at: '2026-10-20T11:05:00Z' }),
          groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:06:00Z' }),
          groupMessage({ id: 'g3', sender: MINA, at: '2026-10-20T11:07:00Z' }),
          groupMessage({ id: 'g4', out: true, at: '2026-10-20T11:08:00Z' }),
        ],
      ),
    )
    expect(rows<{ name: string }>(h, 'SELECT name FROM contact ORDER BY name').map((c) => c.name)).toEqual([
      'Book club',
      'Eli Park',
      'Mina Cho',
    ])
    expect(
      rows<{ n: number }>(h, `SELECT count(*) AS n FROM identity WHERE kind = 'sms' AND address = '${ELI.address}'`)[0]
        ?.n,
    ).toBe(1)
    // Eli's message in the group is filed under Eli, the same contact the one-to-one chat made.
    const filed = rows<{ name: string }>(
      h,
      `SELECT ct.name AS name FROM message m JOIN identity i ON i.id = m.identity_id JOIN contact ct ON ct.id = i.contact_id WHERE m.arrival_key = '${G}:g1'`,
    )
    expect(filed).toEqual([{ name: 'Eli Park' }])
  })

  test('People lists the members and leaves the group out, and does not count it among the automated senders', async () => {
    const h = harness()
    await feed(
      h,
      push([group(), person()], [groupMessage({ id: 'g1', sender: ELI }), message({ id: 'm1', at: EARLY })]),
    )
    const { contacts, automated } = unwrap(await h.space().contacts(await asker(OWNER)))
    expect(contacts.map((c) => c.name).sort()).toEqual(['Dana Reyes', 'Eli Park'])
    expect(automated).toBe(0)
  })

  test('a person’s own history holds only what passed between the two of them: the group is a list beside it, opening the group’s row', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person({ id: 'c-2002', name: 'Eli Park', address: ELI.address })],
        [message({ id: 'm1', chatId: 'c-2002', text: 'just us', at: EARLY })],
      ),
    )
    await feed(
      h,
      push([group()], [groupMessage({ id: 'g1', text: 'in the group', sender: ELI, at: '2026-10-20T11:30:00Z' })]),
    )
    const a = await asker(OWNER)
    const eli = idOf(h, 'Eli Park')
    const history = unwrap(await h.space().messagesWith(a, { contactId: eli }, { include: ['bulk', 'closed'] }))
    expect(history.messages.map((m) => m.text)).toEqual(['just us'])
    expect(history.threads).toHaveLength(1)
    const profile = unwrap(await h.space().contact(a, eli))
    expect(profile.groups).toEqual([
      { contactId: idOf(h, 'Book club'), name: 'Book club', lastWroteAt: Date.parse('2026-10-20T11:30:00Z') },
    ])
    const groupHistory = unwrap(await h.space().messagesWith(a, { contactId: idOf(h, 'Book club') }))
    expect(groupHistory.messages.map((m) => [m.from, m.text])).toEqual([['Eli Park', 'in the group']])
    expect(groupHistory.threads[0]).toMatchObject({ textChat: true, telegramChat: 'group', canReply: true })
  })

  test('a member who has only ever written in groups is a person with no conversation of their own', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: MINA })]))
    const mina = idOf(h, 'Mina Cho')
    const history = unwrap(await h.space().messagesWith(await asker(OWNER), { contactId: mina }))
    expect(history.threads).toEqual([])
    expect(unwrap(await h.space().contact(await asker(OWNER), mina)).groups).toHaveLength(1)
  })

  test('a sender’s name the phone gives later replaces the number it was made under, once; the owner’s rename stands', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group()],
        [groupMessage({ id: 'g1', sender: { address: MINA.address as string, name: MINA.address as string } })],
      ),
    )
    expect(idOf(h, MINA.address as string)).toBeDefined()
    await feed(h, push([group()], [groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:09:00Z' })]))
    expect(rows<{ name: string }>(h, `SELECT name FROM contact WHERE id = '${idOf(h, 'Mina Cho')}'`)).toHaveLength(1)
    expect(count(h, 'contact')).toBe(2)
  })
})

describe('a group is never Needs reply, and reopens as a one-to-one chat does', () => {
  test('its row is under the group’s own contact whoever wrote last, and says it needs no reply however its newest message went', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [group()],
        [
          groupMessage({ id: 'g1', sender: ELI, at: EARLY }),
          groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:01:00Z' }),
        ],
      ),
    )
    const people = unwrap(await h.space().people(await asker(OWNER)))
    expect(people.people.map((p) => p.name)).toEqual(['Book club'])
    expect(people.people[0]?.conversations[0]).toMatchObject({
      listed: true,
      telegramChat: 'group',
      direction: 'in',
      needsReply: false,
    })
  })

  test('an open group is an unread open row, and not in Bulk', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI })]))
    expect((await queue(h, 'unread')).rows).toHaveLength(1)
    expect((await queue(h, 'bulk')).rows).toHaveLength(0)
  })

  test('a live text from someone else reopens a closed group, unread and open, and it is still not Needs reply', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: EARLY })]))
    await close(h, conversationOf(h, G))
    expect((await queue(h)).rows).toHaveLength(0)
    await feed(h, push([group()], [groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:30:00Z' })]))
    expect((await queue(h)).rows).toHaveLength(1)
    expect((await queue(h, 'closed')).rows).toHaveLength(0)
    expect(messages(h, G).map((m) => m.closed_at !== null)).toEqual([true, false])
    expect(rows(h, `SELECT 1 FROM message WHERE notify IS NOT NULL`)).toEqual([])
    const people = unwrap(await h.space().people(await asker(OWNER)))
    expect(people.people[0]?.conversations[0]).toMatchObject({ listed: true, needsReply: false })
  })

  test('a catch-up text (pushed without mirror) reopens a closed group, and a text of the owner’s own does not', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: EARLY })]))
    await close(h, conversationOf(h, G))
    await feed(h, push([group()], [groupMessage({ id: 'g2', out: true, at: '2026-10-20T11:20:00Z' })]))
    expect((await queue(h)).rows).toHaveLength(0)
    expect(messages(h, G).map((m) => m.closed_at !== null)).toEqual([true, true])
    await feed(h, push([group()], [groupMessage({ id: 'g3', sender: MINA, at: '2026-10-20T11:30:00Z' })]))
    expect((await queue(h)).rows).toHaveLength(1)
  })

  test('texts read back from the phone (a mirror) are filed closed on a closed group and never reopen it', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: EARLY })]))
    await close(h, conversationOf(h, G))
    await feed(
      h,
      push([group()], [groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:31:00Z' })], { mirror: true }),
    )
    expect((await queue(h)).rows).toHaveLength(0)
    expect((await queue(h, 'closed')).rows).toHaveLength(1)
    expect(messages(h, G).map((m) => m.closed_at !== null)).toEqual([true, true])
  })

  test('an open group stays open for every text that comes in', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: EARLY })]))
    await feed(h, push([group()], [groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:30:00Z' })]))
    expect((await queue(h)).rows).toHaveLength(1)
    expect(messages(h, G).map((m) => m.closed_at !== null)).toEqual([false, false])
  })

  test('a one-to-one chat reopens too, the same rule', async () => {
    const h = harness()
    await feed(h, push([person()], [message({ id: 'm1', at: EARLY })]))
    await close(h, conversationOf(h, 'c-2001'))
    await feed(h, push([person()], [message({ id: 'm2', at: '2026-10-20T11:30:00Z' })]))
    expect((await queue(h)).rows).toHaveLength(1)
  })
})

describe('the first fill of a group', () => {
  test('a group comes in read as far as the phone has it read, and a text pushed again changes nothing', async () => {
    const h = harness()
    const fill = push(
      [group()],
      [
        groupMessage({ id: 'g1', sender: ELI, read: true, at: EARLY }),
        groupMessage({ id: 'g2', sender: MINA, read: false, at: '2026-10-20T11:01:00Z' }),
      ],
      { mirror: true },
    )
    expect(await feed(h, fill)).toMatchObject({ stored: 2 })
    expect(messages(h, G).map((m) => m.read_at !== null)).toEqual([true, false])
    expect(await feed(h, fill)).toMatchObject({ stored: 0, repeated: 2 })
    expect((await queue(h)).rows[0]).toMatchObject({ unread: true, open: true })
  })

  test('the newest message held per group is what the catch-up starts from', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: EARLY })]))
    const w = await work(h, { newest: true })
    expect(w.newest[G]).toEqual({ id: 'g1', at: '2026-10-20T11:00:00.000Z' })
  })
})

describe('leaving a group out', () => {
  test('removes its conversation and the contact that stood for it, and nothing of it is stored again; the members stay people', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI })]))
    expect(asHttp(await h.store.call('leaveOutTextChat', conversationOf(h, G), OWNER_EMAIL)).status).toBe(200)
    expect(count(h, 'conversation')).toBe(0)
    expect(rows<{ name: string }>(h, 'SELECT name FROM contact').map((c) => c.name)).toEqual(['Eli Park'])
    expect(await feed(h, push([group()], [groupMessage({ id: 'g2', sender: ELI })]))).toMatchObject({
      stored: 0,
      leftOut: 1,
      leftOutChats: [G],
    })
  })
})

describe('answering in a group', () => {
  async function inGroup(h: H) {
    await feed(h, push([group()], [groupMessage({ id: 'g1', text: 'Thursday?', sender: ELI, at: EARLY })]))
  }
  const press = async (h: H, text = 'Thursday works.', key = KEY(1)) => {
    const id = conversationOf(h, G)
    return h.space().send(await asker(OWNER), { key, conversationId: id, through: (await detail(h, id)).through, text })
  }
  const offers = (owed: { kind: string }[]) =>
    owed.filter((o) => o.kind === 'send') as unknown as {
      messageId: string
      key: string
      text: string
      chatId?: string
      to?: string
    }[]

  test('a group has a reply box and a reply is sent into it by its chat id, filed under the group as the owner’s, and the phone’s copy is the same message', async () => {
    const h = harness()
    await inGroup(h)
    const a = await asker(OWNER)
    const hist = unwrap(await h.space().messagesWith(a, { contactId: idOf(h, 'Book club') }))
    expect(hist.threads[0]).toMatchObject({ canReply: true, textChat: true, telegramChat: 'group' })

    expect(unwrap(await press(h))).toMatchObject({ status: 'sending' })
    const offered = offers((await work(h)).owed)
    expect(offered).toEqual([expect.objectContaining({ chatId: G, text: 'Thursday works.' })])
    expect(offered[0]).not.toHaveProperty('to')
    await outcomes(h, [
      { kind: 'send', messageId: offered[0]?.messageId, key: offered[0]?.key, ok: true, at: '2026-10-20T12:00:02Z' },
    ])
    const filed = messages(h, G)
    expect(filed[1]).toMatchObject({
      status: 'sent',
      direction: 'out',
      body: 'Thursday works.',
      sent_by: OWNER_EMAIL,
      arrival_key: `${G}:sent:${offered[0]?.key}`,
    })
    expect(count(h, 'conversation')).toBe(1)
    // The copy in the phone's stream, with the key, is that message.
    expect(
      await feed(
        h,
        push(
          [group()],
          [
            groupMessage({
              id: 'g9',
              out: true,
              text: 'Thursday works.',
              at: '2026-10-20T12:00:03Z',
              key: offered[0]?.key,
            }),
          ],
        ),
      ),
    ).toMatchObject({ stored: 0, repeated: 1 })
    expect(messages(h, G).map((m) => m.arrival_key)).toEqual([`${G}:g1`, `${G}:g9`])
  })

  test('the card of a draft in a group is a text the inbox can send, to the group by name and with no number', async () => {
    const h = harness()
    await inGroup(h)
    const draft = unwrap(
      (await h.store.call(
        'createDraft',
        { conversationId: conversationOf(h, G), body: 'On my way' },
        OWNER_EMAIL,
      )) as never,
    ) as { id: string; kind: string }
    expect(draft.kind).toBe('manual')
    const listed = unwrap(await h.space().drafts(await asker(OWNER)))[0]
    expect(listed).toMatchObject({ id: draft.id, kind: 'sms', canText: true, to: '', toName: 'Book club' })
  })

  test('a group send goes once, to the chat, with every safeguard of a one-to-one send; Claude’s send needs the owner’s words', async () => {
    const h = harness()
    await inGroup(h)
    const id = conversationOf(h, G)
    const res = await h.request(AGENT, 'POST', '/api/drafts', {
      conversationId: id,
      body: 'On my way',
      why: 'He asked.',
    })
    expect(res.status).toBe(201)
    const sent = await h.request(AGENT, 'POST', `/api/drafts/${res.json.id}/send`, {
      rev: res.json.rev,
      through: (await detail(h, id)).through,
    })
    expect(sent.status).toBe(403)
    expect(offers((await work(h)).owed)).toEqual([])
    // A text that came in after the page was drawn refuses the owner's press, as in any chat.
    const stale = (await detail(h, id)).through
    await feed(h, push([group()], [groupMessage({ id: 'g2', sender: MINA, at: '2026-10-20T11:30:00Z' })]))
    expect(await press(h)).toMatchObject({ ok: true })
    const refused = await h
      .space()
      .send(await asker(OWNER), { key: KEY(2), conversationId: id, through: stale, text: 'Late' })
    expect(refused).toMatchObject({ ok: false, reason: 'conflict' })
  })

  test('a refusal the bridge gives for a business sender is said in words', async () => {
    const h = harness()
    await inGroup(h)
    expect(unwrap(await press(h))).toMatchObject({ status: 'sending' })
    const offered = offers((await work(h)).owed)[0]
    await outcomes(h, [
      { kind: 'send', messageId: offered?.messageId, key: offered?.key, ok: false, reason: 'BUSINESS_SENDER' },
    ])
    const drafts = (await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[]
    expect(drafts[0]?.refusal).toContain('business sender’s chat cannot be answered')
  })

  test('a send to a number the phone answered with a group is refused in words, and nothing is sent', async () => {
    const h = harness()
    await feed(h, push([person()], [message({ id: 'm1', at: EARLY })]))
    const draft = unwrap((await ownerDraftTo(h, '+15555550199')) as never) as { id: string; rev: number }
    unwrap(await h.space().send(await asker(OWNER), { key: KEY(7), draftId: draft.id, rev: draft.rev, through: null }))
    const offered = offers((await work(h)).owed)[0]
    expect(offered).toMatchObject({ to: '+15555550199' })
    await outcomes(h, [
      { kind: 'send', messageId: offered?.messageId, key: offered?.key, ok: false, reason: 'NUMBER_OPENED_A_GROUP' },
    ])
    const drafts = (await h.request(AGENT, 'GET', '/api/drafts')).json as { refusal?: string }[]
    expect(drafts[0]?.refusal).toContain('group conversation, so nothing was sent')
  })

  test('a business sender’s chat still has no reply box', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [{ id: 'c-5501', kind: 'short-code', name: '55501', address: '55501' }],
        [message({ chatId: 'c-5501', id: 'b1', at: EARLY })],
      ),
    )
    const hist = unwrap(
      await h
        .space()
        .messagesWith(await asker(OWNER), { contactId: idOf(h, '55501') }, { include: ['bulk', 'closed'] }),
    )
    expect(hist.threads[0]?.canReply).toBe(false)
  })
})

const ownerDraftTo = async (h: H, number: string) => ({
  ok: true,
  value: (await ownerDraft(h, { address: number, name: 'New Person', body: 'Hello', subject: '' })).json,
})
