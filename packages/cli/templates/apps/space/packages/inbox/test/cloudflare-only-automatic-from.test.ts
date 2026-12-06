import { describe, expect, test } from 'bun:test'
import { createInstall } from '@space/workspace'
import type { ContactCard, MessageRow } from '../src/types'
import { AGENT, asHttp, harness, ownerDraft, RIDGEWAY, T0, TEAM } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { rawMail } from '../test-support/raw-mail'

/**
 * An install that sends from its business mailboxes alone (the `gmail` switch off, so no Gmail account is ever connected): a new email to someone who never wrote to any of them, with From left on Automatic, must go
 * out from a business mailbox and say which, not pick a Gmail account that is not there ("Gmail is not connected, so nothing was sent"). The real store, the real send and the fake binding, over two business mailboxes.
 */

const SHOP = RIDGEWAY
const WORKSHOP = { address: 'hello@shiftlantern.example', name: 'ShiftLantern' }
const STRANGER = 'priya@harbor.example'

type H = ReturnType<typeof harness>

/** Two business mailboxes and no Gmail, each with a row (a business mailbox has one from its first mail), the shop's first. */
async function world(): Promise<H> {
  const h = harness({}, { mailboxes: [SHOP, WORKSHOP] })
  for (const to of [SHOP.address, WORKSHOP.address])
    expect((await h.deliver(rawMail('first'), { to })).entered).toBe('filed')
  return h
}

async function newEmail(h: H, address = STRANGER): Promise<MessageRow> {
  const made = await ownerDraft(h, { address, name: 'Priya Nair', subject: 'Hello', body: 'Hello Priya.' })
  expect(made.status, JSON.stringify(made.json)).toBe(201)
  return made.json as MessageRow
}

const press = async (h: H, draft: MessageRow) =>
  asHttp(
    await h.store.call('sendDraft', draft.id, { rev: draft.rev, through: null, instruction: undefined }, OWNER_EMAIL),
  )

const cardOf = async (h: H, address: string): Promise<ContactCard> => {
  const row = h.db.query(`SELECT contact_id FROM identity WHERE address = ?`).get(address) as { contact_id: string }
  return (await h.request(AGENT, 'GET', `/api/contacts/${row.contact_id}`)).json as ContactCard
}

describe('Automatic on an install with business mailboxes and no Gmail', () => {
  test('a new email to someone who never wrote records the oldest business mailbox, the card names it, and Send goes out from it without asking Gmail', async () => {
    const h = await world()
    expect(h.db.query(`SELECT count(*) AS n FROM mailbox WHERE kind = 'gmail'`).get()).toEqual({ n: 0 })
    const draft = await newEmail(h)
    expect(draft.sentFrom).toBe(SHOP.address)
    expect((await cardOf(h, STRANGER)).sendsFrom).toEqual({ name: SHOP.name, address: SHOP.address })
    h.tick()
    const res = await press(h, draft)
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    expect(h.email.handed).toHaveLength(1)
    expect(h.email.handed[0]).toMatchObject({ from: `${SHOP.name} <${SHOP.address}>`, to: STRANGER, subject: 'Hello' })
    expect(h.google.calls.filter((c) => c.startsWith('send:'))).toHaveLength(0)
  })

  test('someone who last wrote to the second mailbox still hears from it', async () => {
    const h = await world()
    h.tick()
    const from = rawMail('first')
      .replace(/^From: .*$/m, 'From: Priya Nair <priya@harbor.example>')
      .replace('Message-ID: <', 'Message-ID: <p-')
    expect((await h.deliver(from, { to: WORKSHOP.address })).entered).toBe('filed')
    const draft = await newEmail(h)
    expect(draft.sentFrom).toBe(WORKSHOP.address)
    expect((await cardOf(h, STRANGER)).sendsFrom).toEqual({ name: WORKSHOP.name, address: WORKSHOP.address })
  })

  test('with a Gmail account connected the choice is the install’s as it was: Gmail, and no business mailbox recorded', async () => {
    const h = await world()
    h.google.mailbox.add({ id: 'g1', threadId: 'tg', subject: 'Quote for the shop' })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const draft = await newEmail(h)
    expect(draft.sentFrom ?? null).toBe(null)
    expect((await cardOf(h, STRANGER)).sendsFrom).toEqual({ name: 'northfield', address: 'tessa@northfield.example' })
  })
})

/**
 * One rule for Automatic, in one place (`automaticBusinessSender`): the send follows it and the space's `mailboxes` answer says it, for the asker's own scope. A team of three over two business mailboxes: Alex (owner) on both, Bea on Desk
 * alone, Cal on Books alone.
 */
const ALEX = 'alex@harborline.example'
const BEA = 'bea@harborline.example'
const CAL = 'cal@harborline.example'
const DESK = 'desk@harborline.example'
const BOOKS = 'books@harborline-books.example'
const TEAM_INSTALL = createInstall({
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
    { address: ALEX, name: 'Alex', role: 'owner' },
    { address: BEA, name: 'Bea', role: 'member' },
    { address: CAL, name: 'Cal', role: 'member' },
  ],
  businesses: [
    { id: 'harborline', name: 'Harborline Boats', mailboxes: [DESK] },
    { id: 'books', name: 'Harborline Books', mailboxes: [BOOKS] },
  ],
  cloudflareMailboxes: [
    { address: DESK, name: 'Desk', people: [ALEX, BEA] },
    { address: BOOKS, name: 'Books', people: [ALEX, CAL] },
  ],
  switches: { gmail: false },
})

async function team(withGmail: boolean): Promise<H> {
  const h = harness(
    {},
    {
      install: TEAM_INSTALL,
      ai: null,
      mailboxes: [
        { address: DESK, name: 'Desk' },
        { address: BOOKS, name: 'Books' },
      ],
    },
  )
  for (const to of [DESK, BOOKS]) expect((await h.deliver(rawMail('first'), { to })).entered).toBe('filed')
  if (withGmail) {
    h.google.mailbox.address = ALEX
    h.google.mailbox.add({
      id: 'ga1',
      threadId: 'tga1',
      subject: 'Alex only',
      from: 'Sam Ortiz <sam@harbor.example>',
      to: ALEX,
      at: T0,
    })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
  }
  return h
}

const said = (h: H, who: string) => h.inbox.automaticBusinessSender(h.inbox.mailScope(who))?.address ?? null
const draftTo = (h: H, who: string) =>
  h.store.call(
    'createDraft',
    { address: STRANGER, name: 'Priya Nair', subject: 'Hello', body: 'Hello Priya.', why: 'x' } as never,
    who,
  ) as Promise<{ ok: boolean; reason?: string; value?: { sentFrom?: string } }>

describe('the one rule, said for each person', () => {
  test('on an install with no Gmail: the owner is told the first mailbox, a person on one mailbox that one, and the draft goes out from it', async () => {
    const h = await team(false)
    expect(said(h, ALEX)).toBe(DESK)
    expect(said(h, BEA)).toBe(DESK)
    expect(said(h, CAL)).toBe(BOOKS)
    for (const [who, from] of [
      [ALEX, DESK],
      [BEA, DESK],
      [CAL, BOOKS],
    ] as const) {
      const made = await draftTo(h, who)
      expect(made.ok, JSON.stringify(made)).toBe(true)
      expect(made.value?.sentFrom).toBe(from)
    }
  })

  test('on a Gmail install it says nothing to anyone, and a team member on a business mailbox is refused as before', async () => {
    const h = await team(true)
    for (const who of [ALEX, BEA, CAL]) expect(said(h, who)).toBeNull()
    const refused = await draftTo(h, BEA)
    expect(refused.ok).toBe(false)
    expect(JSON.stringify(refused)).toContain('You are not on a mailbox a new email can go out from')
    // The owner's own draft still records none: the default Gmail account is read when it is sent.
    expect((await draftTo(h, ALEX)).value?.sentFrom ?? null).toBeNull()
  })

  test('on a hosted-only install it names the mail-server mailbox the send takes', async () => {
    const h = harness({}, { jmap: true, ai: null, mailboxes: [] })
    h.jmapServer.deliver({
      from: 'Kim Alder <kim@alder.example>',
      to: 'test@harborline.example',
      subject: 'Walk-ins on Saturday?',
      body: 'Do you take walk-ins?',
    })
    await h.jmapRoom.requestJmapSync()
    await h.drain()
    expect(h.inbox.automaticBusinessSender()?.address).toBe('test@harborline.example')
    const made = (await h.store.call(
      'createDraft',
      { address: STRANGER, name: 'Priya Nair', subject: 'Hello', body: 'Hello.', why: 'x' } as never,
      h.owner.email,
    )) as { ok: boolean; value?: { id: string } }
    expect(made.ok, JSON.stringify(made)).toBe(true)
    const recorded = h.db
      .query(`SELECT mb.address FROM message m JOIN mailbox mb ON mb.id = m.mailbox_id WHERE m.id = ?`)
      .get(made.value?.id as string)
    expect(recorded).toEqual({ address: 'test@harborline.example' })
  })
})
