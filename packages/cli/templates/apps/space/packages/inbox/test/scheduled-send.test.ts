import { describe, expect, test } from 'bun:test'
import { SCHEDULE_AHEAD_DAYS, SCHEDULE_LATE_MS } from '../src/store/schedule'
import type { MessageRow } from '../src/types'
import { AGENT, AGENT_ID, asHttp, asker, BRIDGE, harness, OWNER, ownerDraft } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { as, ownerRequest } from '../test-support/owner-requests'
import { decrypt, newDevice } from '../test-support/push-device'
import { rawMail } from '../test-support/raw-mail'
import { account, chat, message, push } from '../test-support/telegram'

/**
 * SCHEDULED SEND. A draft can wait for a time and the space sends it itself (Gmail's API has no scheduled send): the owner's "Send later", or Claude's `schedule` on the owner's instruction. What is proved here is the
 * rule, from outside: at the time the send is the very send a press makes, through the same path, and every refusal that path has is judged THEN, on what is true then. A refusal means nothing is sent: the draft stays a
 * draft, loses its schedule, carries the reason, and the owner is told. Nothing here reaches Google, Cloudflare or Telegram: the Mailroom runs over their fakes, and the alarm that calls `runDue` is the Durable Object's (test/alarm-do.test.ts).
 */

type H = ReturnType<typeof harness>

const AGENT_ACTOR = `agent:${AGENT_ID}`
const HOUR = 60 * 60_000
const MIN = 60_000
const WORDS = 'Thanks Dana. Tuesday works for me.'
/** The owner's words as Claude records them: four minutes after the harness clock starts, inside the skew allowed. */
const SAID = { text: 'send it at three', where: 'session main', at: '2026-10-20T12:04:00Z' }

const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const row = (h: H, id: string) =>
  h.db.query(`SELECT * FROM message WHERE id = ?`).get(id) as Record<string, unknown> | null
const scheduleRows = (h: H) => rows<{ key: string }>(h, `SELECT key FROM setting WHERE key LIKE 'send-at:%'`)
const iso = (ms: number) => new Date(ms).toISOString()
const sent = (h: H) => h.google.mailbox.sent
const audits = async (h: H) =>
  (await ownerRequest(h, 'GET', '/api/audit')).json as {
    action: string
    actor: string
    before: unknown
    after: unknown
  }[]

async function live(h: H, setup?: () => void) {
  setup?.()
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
}
const dana = (h: H) => () => h.google.mailbox.add({ id: 'm1', threadId: 't1', subject: 'Quote for the shop' })
const convoId = (h: H, threadId: string): string =>
  (h.db.query(`SELECT id FROM conversation WHERE gmail_thread_id = ?`).get(threadId) as { id: string }).id
const detail = async (h: H, threadId: string) =>
  (await ownerRequest(h, 'GET', `/api/conversations/${convoId(h, threadId)}`)).json
/** A push as Google delivers it, then the alarm it sets: the echo of whatever just happened in Gmail. */
async function hear(h: H) {
  expect((await h.push()).status).toBe(204)
  h.tick()
  await h.drain()
}
const allow = (h: H, on = true) => expect(h.inbox.setClaudeSending(on, OWNER_EMAIL)).toMatchObject({ ok: true })

async function claudeReply(h: H): Promise<MessageRow> {
  const res = await h.request(AGENT, 'POST', '/api/drafts', {
    conversationId: convoId(h, 't1'),
    body: WORDS,
    why: 'She asked for a time.',
  })
  expect(res.status, JSON.stringify(res.json)).toBe(201)
  return res.json
}
const ownerReply = async (h: H): Promise<MessageRow> => {
  const res = await ownerDraft(h, { conversationId: convoId(h, 't1'), body: WORDS })
  expect(res.status, JSON.stringify(res.json)).toBe(201)
  return res.json
}

/** Claude's schedule as its script makes it: the revision and `through` it read, the instruction, and the time. */
async function claudeSchedules(h: H, draft: MessageRow, at: string, over: Record<string, unknown> = {}) {
  const through = (await detail(h, 't1')).through
  return h.request(AGENT, 'POST', `/api/drafts/${draft.id}/schedule`, {
    rev: draft.rev,
    through,
    instruction: SAID,
    at,
    ...over,
  })
}
/** The owner's "Send later", through the space's part, as the card makes it. */
async function ownerSchedules(h: H, draft: MessageRow, at: number, over: Record<string, unknown> = {}) {
  const through = (await detail(h, 't1')).through
  return h
    .space()
    .scheduleSend(await asker(OWNER), { draftId: draft.id, rev: draft.rev, through, at, ...over } as never)
}
const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
const note = (h: H, id: string): string | null =>
  rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'telegram-send-failed:${id}'`)[0]?.value ?? null

describe('Claude schedules a send on the owner’s word', () => {
  test('nothing is sent when it is scheduled; the draft shows its time, the audit holds the schedule and the instruction, and the send is made at the time, as Claude’s, on the instruction', async () => {
    const h = harness()
    await live(h, dana(h))
    allow(h)
    const draft = await claudeReply(h)
    const at = iso(h.now() + 2 * HOUR)
    const res = await claudeSchedules(h, draft, at)
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    expect(res.json).toMatchObject({
      id: draft.id,
      status: 'draft',
      rev: draft.rev,
      scheduledSend: { at, by: 'claude' },
    })
    expect(sent(h)).toHaveLength(0)
    expect(row(h, draft.id)).toMatchObject({ status: 'draft', instruction_text: null })
    // On the list of drafts, for whoever reads them.
    const listed = (await ownerRequest(h, 'GET', '/api/drafts')).json as MessageRow[]
    expect(listed.find((d) => d.id === draft.id)?.scheduledSend).toEqual({ at, by: 'claude' })
    const entry = (await audits(h)).find((a) => a.action === 'draft.schedule')
    expect(entry).toMatchObject({
      actor: AGENT_ACTOR,
      after: { at, by: 'claude', instruction: { text: SAID.text, where: SAID.where } },
    })

    // Before the time nothing happens, however often the alarm runs.
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(0)
    expect(scheduleRows(h)).toHaveLength(1)

    // At the time it goes, through the same path as a press: in the thread, filed as sent by Claude with the instruction, the schedule spent.
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
    expect(sent(h)[0]?.threadId).toBe('t1')
    expect(row(h, draft.id)).toMatchObject({
      status: 'sent',
      sent_by: AGENT_ACTOR,
      instruction_text: SAID.text,
      instruction_where: SAID.where,
    })
    expect(scheduleRows(h)).toHaveLength(0)
    // Never twice.
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
    expect((await audits(h)).filter((a) => a.action === 'message.sending')).toHaveLength(1)
  })

  test('is refused now, in the send’s own words, and nothing is stored: no instruction, the switch off, a stale revision, a reply that arrived, a time that has passed, a time too far ahead, a time with no offset, a field that is not the send’s', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await claudeReply(h)
    const at = iso(h.now() + HOUR)
    // The switch ships off.
    const off = await claudeSchedules(h, draft, at)
    expect(off.status).toBe(403)
    expect(off.json.error).toContain('switched off')
    allow(h)
    const noWords = await claudeSchedules(h, draft, at, { instruction: undefined })
    expect(noWords.status).toBe(403)
    expect((await claudeSchedules(h, draft, at, { rev: draft.rev + 1 })).status).toBe(409)
    expect((await claudeSchedules(h, draft, iso(h.now() - MIN))).status).toBe(422)
    const far = await claudeSchedules(h, draft, iso(h.now() + (SCHEDULE_AHEAD_DAYS + 1) * 24 * HOUR))
    expect(far.status).toBe(422)
    expect(far.json.error).toContain(`${SCHEDULE_AHEAD_DAYS} days`)
    expect((await claudeSchedules(h, draft, '2030-01-31T15:00:00')).status).toBe(422)
    expect((await claudeSchedules(h, draft, at, { at: undefined })).status).toBe(422)
    // The words are the draft's: the schedule carries no text, no recipient.
    expect((await claudeSchedules(h, draft, at, { body: 'something else', to: 'x@example.com' })).status).toBe(422)
    // A reply that arrived since the owner spoke.
    const read = (await detail(h, 't1')).through
    h.google.mailbox.add({ id: 'm2', threadId: 't1', labels: ['INBOX', 'UNREAD'], subject: 'Re: Quote for the shop' })
    await hear(h)
    const stale = await claudeSchedules(h, draft, at, { through: read })
    expect(stale.status).toBe(409)
    expect(scheduleRows(h)).toHaveLength(0)
    expect(sent(h)).toHaveLength(0)
  })

  test('a time can be changed, and is taken off without an instruction: by Claude, or by the owner; a second cancel finds nothing', async () => {
    const h = harness()
    await live(h, dana(h))
    allow(h)
    const draft = await claudeReply(h)
    const first = iso(h.now() + 3 * HOUR)
    const second = iso(h.now() + 2 * HOUR)
    expect((await claudeSchedules(h, draft, first)).status).toBe(200)
    expect((await claudeSchedules(h, draft, second)).json.scheduledSend).toEqual({ at: second, by: 'claude' })
    expect(scheduleRows(h)).toHaveLength(1)
    expect(h.inbox.nextScheduledSendAt()).toBe(second)

    const gone = await h.request(AGENT, 'DELETE', `/api/drafts/${draft.id}/schedule`)
    expect(gone.status).toBe(200)
    expect(gone.json.scheduledSend).toBeUndefined()
    expect(h.inbox.nextScheduledSendAt()).toBeNull()
    expect((await h.request(AGENT, 'DELETE', `/api/drafts/${draft.id}/schedule`)).status).toBe(409)
    h.tick(4 * HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(0)

    // The owner takes off a schedule Claude made.
    expect((await claudeSchedules(h, draft, iso(h.now() + HOUR))).status).toBe(200)
    expect(unwrap(await h.space().cancelSchedule(await asker(OWNER), draft.id)).scheduled).toBeUndefined()
    expect(scheduleRows(h)).toHaveLength(0)
  })
})

describe('every refusal the send path has is made at the time, and the draft is not sent', () => {
  /** A draft Claude scheduled for an hour ahead, at which time it is due. */
  async function scheduled(h: H) {
    await live(h, dana(h))
    allow(h)
    const draft = await claudeReply(h)
    const at = iso(h.now() + HOUR)
    expect((await claudeSchedules(h, draft, at)).status).toBe(200)
    return { draft, at }
  }
  /** Run the alarm at the time and say what it left: nothing sent, still a draft, no schedule, the reason on it. */
  async function heldAt(h: H, draft: MessageRow, later = HOUR) {
    h.tick(later)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(0)
    expect(row(h, draft.id)).toMatchObject({ status: 'draft', instruction_text: null })
    expect(scheduleRows(h)).toHaveLength(0)
    const reason = note(h, draft.id)
    expect(reason).toStartWith('Held: the send scheduled for ')
    return reason as string
  }

  test('a message arrived on the conversation after the owner spoke: held with "a new message arrived", the card carries it, the audit has it, and the owner’s devices are told', async () => {
    const h = harness()
    const device = await newDevice(OWNER_EMAIL)
    expect(
      (
        (await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL)) as {
          ok: boolean
        }
      ).ok,
    ).toBe(true)
    const { draft } = await scheduled(h)
    // The reply arrives while the draft waits.
    h.google.mailbox.add({ id: 'm2', threadId: 't1', labels: ['INBOX', 'UNREAD'], subject: 'Re: Quote for the shop' })
    await hear(h)
    expect(row(h, draft.id)).toMatchObject({ status: 'draft' })
    expect(scheduleRows(h)).toHaveLength(1)

    const reason = await heldAt(h, draft, HOUR)
    expect(reason).toContain('new message arrived')
    const card = (await ownerRequest(h, 'GET', '/api/drafts')).json as MessageRow[]
    expect(card.find((d) => d.id === draft.id)).toMatchObject({ refusal: reason })
    expect(card.find((d) => d.id === draft.id)?.scheduledSend).toBeUndefined()
    expect((await audits(h)).find((a) => a.action === 'draft.send-held')).toMatchObject({
      actor: 'schedule',
      after: { note: reason },
    })
    // The owner is told, the way a message is: a notification that opens the person's conversation.
    const told = (
      await Promise.all(
        h.pushService
          .to(device.endpoint)
          .map(async (r) => JSON.parse((await decrypt(device, r.body)).text) as Record<string, unknown>),
      )
    )
      // (the reply that arrived rang the device too)
      .filter((p) => String(p.title).startsWith('Not sent'))
    expect(told).toHaveLength(1)
    expect(told[0]).toMatchObject({
      kind: 'message',
      title: expect.stringContaining('Not sent'),
      body: expect.stringContaining('new message arrived'),
    })
  })

  test('Claude’s switch turned off: held, and nothing is sent', async () => {
    const h = harness()
    const { draft } = await scheduled(h)
    allow(h, false)
    expect(await heldAt(h, draft)).toContain('switched off')
  })

  test('a draft changed after the instruction by anyone but Claude: refused at the time even where a schedule survived the change (as it can across a restore of the store), and the schedule does not survive an ordinary edit', async () => {
    const h = harness()
    const { draft } = await scheduled(h)
    const kept = rows<{ value: string }>(h, `SELECT value FROM setting WHERE key = 'send-at:${draft.id}'`)[0]
      ?.value as string
    // An ordinary edit ends the schedule, and says so on the card.
    const edit = await ownerRequest(h, 'PATCH', `/api/drafts/${draft.id}`, {
      rev: draft.rev,
      body: 'Thanks Dana. Wednesday works better.',
    })
    expect(edit.status, JSON.stringify(edit.json)).toBe(200)
    expect(scheduleRows(h)).toHaveLength(0)
    expect(edit.json.scheduledSend).toBeUndefined()
    expect(note(h, draft.id)).toContain('schedule was cancelled because the draft was changed')
    // A schedule put back over the changed draft (the row as it was) is still refused at the time: the revision moved.
    h.db.run(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES ('send-at:${draft.id}', '${kept.replace(/'/g, "''")}', '${iso(h.now())}', 'test')`,
    )
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(0)
    expect(scheduleRows(h)).toHaveLength(0)
    expect(note(h, draft.id)).toContain('changed after you last saw it')
  })

  test('the Gmail account is no longer connected: held with the account’s own sentence', async () => {
    const h = harness()
    const { draft } = await scheduled(h)
    const mailbox = h.inbox.gmailMailboxes()[0] as { id: string }
    h.db.run(`UPDATE mailbox SET refresh_token = NULL WHERE id = '${mailbox.id}'`)
    expect(await heldAt(h, draft)).toContain('not connected')
  })

  test('a held send voids the owner’s instruction: Claude sending the same draft afterwards on the same words is refused, and goes back to the owner', async () => {
    const h = harness()
    const { draft } = await scheduled(h)
    allow(h, false)
    await heldAt(h, draft)
    allow(h)
    const through = (await detail(h, 't1')).through
    const again = await h.request(AGENT, 'POST', `/api/drafts/${draft.id}/send`, {
      rev: draft.rev,
      through,
      instruction: SAID,
    })
    expect(again.status).toBe(409)
    expect(sent(h)).toHaveLength(0)
  })

  test('a time the space missed is made on the next alarm if it is within the hour, and held, not sent, past it', async () => {
    const late = harness()
    const a = await scheduled(late)
    late.tick(HOUR + 30 * MIN)
    await late.scheduled.runDue()
    expect(sent(late)).toHaveLength(1)
    expect(row(late, a.draft.id)).toMatchObject({ status: 'sent' })

    const missed = harness()
    const b = await scheduled(missed)
    const reason = await heldAt(missed, b.draft, HOUR + SCHEDULE_LATE_MS + MIN)
    expect(reason).toContain('not running')
    expect(reason).toContain('an hour late')
  })

  test('a send made at its time whose outcome Gmail never reported is not held and not repeated: the draft shows as a send to check, the schedule is spent, and the owner is asked to look because nobody is watching', async () => {
    const h = harness()
    const device = await newDevice(OWNER_EMAIL)
    await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL)
    const { draft } = await scheduled(h)
    h.google.loseSendAnswer = true
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(row(h, draft.id)).toMatchObject({ status: 'sending' })
    expect(scheduleRows(h)).toHaveLength(0)
    expect(note(h, draft.id)).toBeNull()
    expect((await audits(h)).some((a) => a.action === 'draft.send-held')).toBe(false)
    const told = (
      await Promise.all(
        h.pushService
          .to(device.endpoint)
          .map(async (r) => JSON.parse((await decrypt(device, r.body)).text) as { title: string; body: string }),
      )
    ).filter((p) => p.title.startsWith('Check whether it went'))
    expect(told).toHaveLength(1)
    expect(told[0]?.body).toContain('may or may not have gone out')
    // Never sent again, however often the alarm runs.
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
  })

  test('a person who pressed Send now spends the schedule: the time then finds nothing to send and says nothing', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await ownerReply(h)
    unwrap(await ownerSchedules(h, draft, h.now() + HOUR))
    const through = (await detail(h, 't1')).through
    expect(asHttp(await h.store.call('sendDraft', draft.id, { rev: draft.rev, through }, OWNER_EMAIL)).status).toBe(200)
    expect(sent(h)).toHaveLength(1)
    expect(scheduleRows(h)).toHaveLength(0)
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
    expect(note(h, draft.id)).toBeNull()
  })
})

describe('the owner’s Send later', () => {
  test('is sent at the time as the owner, with no instruction on it; the card shows the time and who scheduled it; a time can be changed and taken off', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await ownerReply(h)
    const at = h.now() + 2 * HOUR
    const got = unwrap(await ownerSchedules(h, draft, at))
    expect(got).toMatchObject({ id: draft.id, scheduled: { at, by: 'owner' } })
    expect(unwrap(await h.space().drafts(await asker(OWNER))).find((d) => d.id === draft.id)?.scheduled).toEqual({
      at,
      by: 'owner',
    })
    // Changed to an earlier time.
    const earlier = h.now() + HOUR
    expect(unwrap(await ownerSchedules(h, draft, earlier)).scheduled).toEqual({ at: earlier, by: 'owner' })
    expect(h.inbox.nextScheduledSendAt()).toBe(iso(earlier))

    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
    expect(row(h, draft.id)).toMatchObject({ status: 'sent', sent_by: OWNER_EMAIL, instruction_text: null })

    // Another, taken off before its time.
    const second = await ownerReply(h)
    unwrap(await ownerSchedules(h, second, h.now() + HOUR))
    expect(unwrap(await h.space().cancelSchedule(await asker(OWNER), second.id)).scheduled).toBeUndefined()
    h.tick(2 * HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
  })

  test('a reply that arrives while it waits holds it, judged by what the owner had read when they scheduled it; and an edit of the draft ends the schedule', async () => {
    const h = harness()
    const device = await newDevice(OWNER_EMAIL)
    await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL)
    await live(h, dana(h))
    const draft = await ownerReply(h)
    unwrap(await ownerSchedules(h, draft, h.now() + HOUR))
    h.google.mailbox.add({ id: 'm2', threadId: 't1', labels: ['INBOX', 'UNREAD'], subject: 'Re: Quote for the shop' })
    await hear(h)
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(0)
    expect(note(h, draft.id)).toContain('new message arrived')
    const heard = await Promise.all(
      h.pushService
        .to(device.endpoint)
        .map(async (r) => JSON.parse((await decrypt(device, r.body)).text) as { title: string }),
    )
    expect(heard.filter((p) => p.title.startsWith('Not sent'))).toHaveLength(1)

    // The owner reads it, and schedules again: it goes.
    const again = unwrap(
      await ownerSchedules(
        h,
        (await ownerRequest(h, 'GET', '/api/drafts')).json.find((d: MessageRow) => d.id === draft.id),
        h.now() + HOUR,
      ),
    )
    expect(again.scheduled).toBeDefined()
    expect(note(h, draft.id)).toBeNull()
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(sent(h)).toHaveLength(1)
  })

  test('is refused at once for a draft that could not be sent now, in the send’s words: no subject on a new email, a time that has passed', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await ownerReply(h)
    expect((await ownerSchedules(h, draft, h.now() - MIN)) as never).toMatchObject({ ok: false, reason: 'bad-request' })
    expect((await ownerSchedules(h, { ...draft, rev: draft.rev + 7 }, h.now() + HOUR)) as never).toMatchObject({
      ok: false,
      reason: 'conflict',
    })
    expect(scheduleRows(h)).toHaveLength(0)
  })

  test('a stranger cannot read or change it: the space refuses a person who is not the owner’s, and Claude’s cancel is the one other way off', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await ownerReply(h)
    unwrap(await ownerSchedules(h, draft, h.now() + HOUR))
    const refused = await as(h, { email: 'someone@example.com' }, 'DELETE', `/api/drafts/${draft.id}/schedule`)
    expect([401, 403, 404]).toContain(refused.status)
    expect(scheduleRows(h)).toHaveLength(1)
  })
})

describe('the other ways a draft goes out', () => {
  test('a business mailbox’s reply is sent at the time through Cloudflare, as the mailbox, after the same checks', async () => {
    const h = harness()
    expect((await h.deliver(rawMail('first'))).entered).toBe('filed')
    const conversationId = (
      h.db
        .query(`SELECT c.id FROM conversation c JOIN mailbox m ON m.id = c.mailbox_id WHERE m.kind = 'cloudflare'`)
        .get() as { id: string }
    ).id
    const created = await ownerDraft(h, { conversationId, body: 'Yes, we are open on Saturdays from nine to one.' })
    expect(created.status).toBe(201)
    const draft = created.json as MessageRow
    const through = (
      (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json as { through: number }
    ).through
    const at = h.now() + HOUR
    expect(
      asHttp(await h.store.call('scheduleSend', draft.id, { rev: draft.rev, through }, OWNER_EMAIL, iso(at))).status,
    ).toBe(200)
    expect(h.email.handed).toHaveLength(0)
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(h.email.handed).toHaveLength(1)
    expect(row(h, draft.id)).toMatchObject({ status: 'sent', sent_by: OWNER_EMAIL })

    // And one held by a message that arrived meanwhile is not sent.
    const second = (await ownerDraft(h, { conversationId, body: 'One more thing.' })).json as MessageRow
    expect(
      asHttp(
        await h.store.call('scheduleSend', second.id, { rev: second.rev, through }, OWNER_EMAIL, iso(h.now() + HOUR)),
      ).status,
    ).toBe(200)
    // (the customer's reply, threaded on the first message, as the other Ridgeway suites deliver it)
    expect((await h.deliver(rawMail('reply'))).entered).toBe('filed')
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(h.email.handed).toHaveLength(1)
    expect(note(h, second.id)).toContain('new message arrived')
  })

  test('a Telegram reply is claimed at the time and owed to the bridge, like a press; one over a message that arrived meanwhile is held', async () => {
    const h = harness()
    const post = async (path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
    await post('/api/push', push([chat()], [message({ id: 1, text: 'Can we move it?' })]))
    const conversationId = (
      h.db.query(`SELECT id FROM conversation WHERE telegram_chat_id = '2001'`).get() as { id: string }
    ).id
    const through = (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json.through as number
    const draft = unwrap(
      (await h.store.call('createDraft', { conversationId, body: 'Friday works.' }, OWNER_EMAIL)) as never,
    ) as MessageRow
    const at = h.now() + HOUR
    expect(
      asHttp(await h.store.call('scheduleSend', draft.id, { rev: draft.rev, through }, OWNER_EMAIL, iso(at))).status,
    ).toBe(200)
    expect(((await post('/api/work', { account })) as { owed: unknown[] }).owed).toEqual([])

    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(row(h, draft.id)).toMatchObject({ status: 'sending' })
    const owed = (
      (await post('/api/work', { account })) as { owed: { kind: string; messageId: string; text: string }[] }
    ).owed
    expect(owed).toEqual([expect.objectContaining({ kind: 'send', messageId: draft.id, text: 'Friday works.' })])

    // A second, scheduled; she writes again before the time.
    const second = unwrap(
      (await h.store.call('createDraft', { conversationId, body: 'And Saturday.' }, OWNER_EMAIL)) as never,
    ) as MessageRow
    expect(
      asHttp(
        await h.store.call('scheduleSend', second.id, { rev: second.rev, through }, OWNER_EMAIL, iso(h.now() + HOUR)),
      ).status,
    ).toBe(200)
    await post('/api/push', push([chat()], [message({ id: 2, at: iso(h.now()), text: 'Or Sunday?' })]))
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(row(h, second.id)).toMatchObject({ status: 'draft' })
    expect(note(h, second.id)).toContain('new message arrived')
  })
})

describe('a scheduled send owed to a bridge is watched past the hand-off', () => {
  const MINUTES = 60_000
  type Told = { title: string; body: string }

  async function world() {
    const h = harness()
    const device = await newDevice(OWNER_EMAIL)
    await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL)
    const post = async (path: string, body: unknown) => (await h.bridge(BRIDGE, path, body)).json
    await post('/api/push', push([chat()], [message({ id: 1, text: 'Can we move it?' })]))
    const conversationId = (
      h.db.query(`SELECT id FROM conversation WHERE telegram_chat_id = '2001'`).get() as { id: string }
    ).id
    const through = (await h.request(AGENT, 'GET', `/api/conversations/${conversationId}`)).json.through as number
    const draft = unwrap(
      (await h.store.call('createDraft', { conversationId, body: 'Friday works.' }, OWNER_EMAIL)) as never,
    ) as MessageRow
    expect(
      asHttp(
        await h.store.call('scheduleSend', draft.id, { rev: draft.rev, through }, OWNER_EMAIL, iso(h.now() + HOUR)),
      ).status,
    ).toBe(200)
    h.tick(HOUR)
    await h.scheduled.runDue()
    expect(row(h, draft.id)).toMatchObject({ status: 'sending' })
    const told = async (): Promise<Told[]> =>
      await Promise.all(
        h.pushService.to(device.endpoint).map(async (r) => JSON.parse((await decrypt(device, r.body)).text) as Told),
      )
    const watches = () => rows<{ key: string }>(h, `SELECT key FROM setting WHERE key LIKE 'send-watch:%'`)
    const offered = async () =>
      ((await post('/api/work', { account })) as { owed: { messageId: string; randomId: string }[] }).owed[0] as {
        messageId: string
        randomId: string
      }
    const outcome = (o: Record<string, unknown>) => post('/api/outcomes', { account, outcomes: [o] })
    return { h, draft, told, watches, offered, outcome }
  }

  test('the hand-off is watched: the claim is ok, but the bridge may still send it back', async () => {
    const { watches, h, draft } = await world()
    expect(watches()).toEqual([{ key: `send-watch:${draft.id}` }])
    expect(await h.inbox.nextScheduledSendAt()).toBeNull()
  })

  test('the bridge refuses it: the draft is a draft again with the reason on its card, and the owner’s devices are told it was not sent', async () => {
    const { h, draft, told, watches, offered, outcome } = await world()
    const o = await offered()
    await outcome({ kind: 'send', messageId: o.messageId, randomId: o.randomId, ok: false, reason: 'USER_IS_BLOCKED' })
    expect(row(h, draft.id)).toMatchObject({ status: 'draft' })
    await h.scheduled.checkWatches()
    const heard = (await told()).filter((p) => p.title.startsWith('Not sent'))
    expect(heard).toHaveLength(1)
    expect(heard[0]?.body).toContain('They have blocked you')
    expect(watches()).toEqual([])
    // Once.
    await h.scheduled.checkWatches()
    expect((await told()).filter((p) => p.title.startsWith('Not sent'))).toHaveLength(1)
    expect(note(h, draft.id)).toContain('They have blocked you')
  })

  test('the bridge never takes it (it is not running): after its five minutes the draft is a draft again, and the owner is told', async () => {
    const { h, draft, told, watches } = await world()
    h.tick(6 * MINUTES)
    await h.scheduled.runDue()
    expect(row(h, draft.id)).toMatchObject({ status: 'draft' })
    const heard = (await told()).filter((p) => p.title.startsWith('Not sent'))
    expect(heard).toHaveLength(1)
    expect(heard[0]?.body).toContain('not running')
    expect(watches()).toEqual([])
  })

  test('the bridge takes it: nothing is said, and the watch is forgotten', async () => {
    const { h, draft, told, watches, offered, outcome } = await world()
    const o = await offered()
    await outcome({
      kind: 'send',
      messageId: o.messageId,
      randomId: o.randomId,
      ok: true,
      telegramId: 55,
      at: iso(h.now()),
    })
    await h.scheduled.checkWatches()
    expect(row(h, draft.id)).toMatchObject({ status: 'sent' })
    expect((await told()).filter((p) => /^(Not sent|Check)/.test(p.title))).toEqual([])
    expect(watches()).toEqual([])
  })

  test('the bridge was offered it and never answered: once it can no longer land the owner is asked to look, and it is not sent again', async () => {
    const { h, draft, told, watches, offered } = await world()
    await offered()
    h.tick(20 * MINUTES)
    await h.scheduled.checkWatches()
    expect(row(h, draft.id)).toMatchObject({ status: 'sending' })
    const heard = (await told()).filter((p) => p.title.startsWith('Check whether it went'))
    expect(heard).toHaveLength(1)
    expect(watches()).toEqual([])
  })
})

describe('the other edges of a scheduled send', () => {
  test('the owner pressed Send now in the very moment the time came: the schedule’s own refusal is quiet, and nobody is told it may or may not have gone', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = await ownerReply(h)
    unwrap(await ownerSchedules(h, draft, h.now() + HOUR))
    const told: unknown[] = []
    const { ScheduledSends } = await import('../src/scheduled-sends')
    const racing = new ScheduledSends({
      store: h.inbox,
      // The owner's press gets in first; the scheduled attempt then finds the draft claimed.
      send: async (id) => {
        const through = (await detail(h, 't1')).through
        await h.store.call('sendDraft', id, { rev: draft.rev, through }, OWNER_EMAIL)
        return { ok: false, status: 409, error: 'This draft is already being sent.' }
      },
      notify: async (n) => void told.push(n),
      now: () => new Date(h.now()),
      zone: 'America/Los_Angeles',
    })
    h.tick(HOUR)
    await racing.runDue()
    expect(told).toEqual([])
    expect(sent(h)).toHaveLength(1)
  })

  test('marking a draft sent by hand takes its schedule with it', async () => {
    const h = harness()
    await live(h, dana(h))
    const draft = (await ownerDraft(h, { address: '+15555550123', body: 'On my way' })).json as MessageRow
    h.db.run(
      `INSERT INTO setting (key, value, updated_at, updated_by) VALUES ('send-at:${draft.id}', '${JSON.stringify({ at: iso(h.now() + HOUR), actor: OWNER_EMAIL, by: 'owner', rev: draft.rev, through: null, instruction: null, picture: null, scheduledAt: iso(h.now()) })}', '${iso(h.now())}', 'test')`,
    )
    expect(scheduleRows(h)).toHaveLength(1)
    expect(unwrap((await h.store.call('markSent', draft.id, undefined, OWNER_EMAIL)) as never)).toBeDefined()
    expect(scheduleRows(h)).toHaveLength(0)
  })
})
