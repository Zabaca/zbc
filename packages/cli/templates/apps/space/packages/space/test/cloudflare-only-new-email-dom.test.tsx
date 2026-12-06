// An install that sends from its business mailboxes alone (the `gmail` switch off), in the New email box as a browser runs it in a stand-in DOM, over the REAL inbox with two business mailboxes and no Gmail account:
// From says no Gmail anywhere, Automatic names the mailbox it will send from for an address nobody has written to, and Send goes out from that mailbox. The inbox's rule is packages/inbox/test/cloudflare-only-automatic-from.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { harness, T0, TEAM } from '@space/inbox/test-support/harness'
import { createInstall, type Install, signedIn } from '@space/workspace'
import { parseEmail, sendEmail } from '../src/conversation'
import { people } from '../src/people'
import { READ_NAMES, type ReadName, readView } from '../src/views'
import { mount, realFetch } from './compose-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const ALEX = 'alex@harborline.example'
const BEA = 'bea@harborline.example'
const CAL = 'cal@harborline.example'
const DESK = 'desk@harborline.example'
const BOOKS = 'books@harborline-books.example'
const HOSTED = 'test@harborline.example'

const company = {
  company: { id: 'harborline', name: 'Harborline Boats', domain: 'harborline.example', timeZone: 'America/Los_Angeles' },
  access: { teamDomain: TEAM },
  formsService: { contact: 'help@harborline.example' },
  space: { host: 'space.harborline.example', sessionDuration: '730h' },
  people: [
    { address: ALEX, name: 'Alex', role: 'owner' },
    { address: BEA, name: 'Bea', role: 'member' },
    { address: CAL, name: 'Cal', role: 'member' },
  ],
}

/** Two business mailboxes, no Gmail, no hosted mailboxes: the install a Cloudflare-only company declares. Bea is on Desk alone and Cal on Books alone. */
const CLOUDFLARE_ONLY = createInstall({
  ...company,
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

/** Mailboxes on the company's own mail server alone: no Gmail, no Cloudflare mailbox. */
const HOSTED_ONLY = createInstall({
  ...company,
  businesses: [{ id: 'harborline', name: 'Harborline Boats', mailboxes: [HOSTED] }],
  hostedMailboxes: [{ address: HOSTED, name: 'harborline', door: 'https://jmap-test.harborline.example', secret: 'INBOX_JMAP_HARBORLINE_TEST' }],
  switches: { gmail: false, hostedMailboxes: true },
})

const mail = (from: string, to: string, subject: string, id: string) =>
  [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@mail.example>`, 'Date: Mon, 20 Oct 2026 12:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', '', 'Hello.', ''].join('\r\n')

/** The real inbox for `install`, with mail delivered to each business mailbox, an owner's Gmail connected where `gmail` says so, and the page's `fetch` answering from the space's own functions for `who`. */
async function world(install: Install, who: string, o: { gmail?: boolean; hosted?: boolean } = {}) {
  const h = o.hosted
    ? harness({}, { install, ai: null, jmap: true, mailboxes: [] })
    : harness({}, { install, ai: null, mailboxes: [{ address: DESK, name: 'Desk' }, { address: BOOKS, name: 'Books' }] })
  if (o.hosted) {
    h.jmapServer.deliver({ from: 'Kim Alder <kim@alder.example>', to: HOSTED, subject: 'Walk-ins on Saturday?', body: 'Do you take walk-ins?' })
    await h.jmapRoom.requestJmapSync()
    await h.drain()
  } else {
    expect((await h.deliver(mail('Cora Lund <cora@dock.example>', DESK, 'A quote', 'd1'), { to: DESK })).entered).toBe('filed')
    expect((await h.deliver(mail('Vic Tran <vic@vendor.example>', BOOKS, 'The invoice', 'b1'), { to: BOOKS })).entered).toBe('filed')
  }
  if (o.gmail) {
    h.google.mailbox.address = ALEX
    h.google.mailbox.add({ id: 'ga1', threadId: 'tga1', subject: 'Alex only', from: 'Sam Ortiz <sam@harbor.example>', to: ALEX, at: T0 })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
  }
  const ask = {
    apps: { inbox: h.space({ install }), meet: undefined },
    install,
    signedIn: signedIn(install.person(who) as never, 4_000_000_000),
    self: [who],
    answerWithinMs: 2000,
    writeWithinMs: 2000,
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/people') return json(await people(ask as never, { automated: false }))
    if (url.pathname === '/api/email') {
      const parsed = parseEmail(JSON.parse(String(init?.body)), { wordsMayBeEmpty: false })
      if (!parsed.ok) return json({ error: parsed.message }, 400)
      return json(await sendEmail(ask as never, parsed.value))
    }
    const name = url.pathname.replace('/api/inbox/', '')
    const got = READ_NAMES.includes(name as ReadName) ? await readView(ask as never, name as ReadName, url.searchParams) : { ok: false as const, message: 'no' }
    return got.ok ? json(got.value) : json({ error: got.message }, 400)
  }) as typeof fetch
  return h
}

/** The New email box as `who` has it, for the install's own switches. */
async function open(install: Install, who: string, over: Record<string, boolean> = {}) {
  const { NewEmailPane } = await import('../src/client/NewEmail')
  const { SwitchesContext } = await import('../src/client/switches')
  const { meOf } = await import('../src/app')
  const switches = { ...meOf({ address: who, name: who }, install).switches, ...over }
  return mount((h2) => h2(SwitchesContext.Provider, { value: switches }, h2(NewEmailPane, { to: '', onChanged: () => undefined, go: () => undefined })) as never)
}

describe('the New email box of an install with business mailboxes and no Gmail', () => {
  test('the owner: says no Gmail, names the mailbox Automatic sends from for an address nobody wrote from, and Send goes out from it', async () => {
    const h = await world(CLOUDFLARE_ONLY, ALEX)
    const page = await open(CLOUDFLARE_ONLY, ALEX)

    const options = [...(page.q('new-from')?.querySelectorAll('option') ?? [])].map((o) => o.textContent)
    expect(options).toEqual(['Automatic: where they last wrote to', 'Desk (desk@harborline.example)', 'Books (books@harborline-books.example)'])
    expect(page.text()).not.toMatch(/gmail/i)

    await page.type(page.q('new-to'), 'priya@harbor.example')
    expect(page.q('new-from-auto')?.textContent).toBe('Automatic sends this from Desk (desk@harborline.example).')
    await page.type(page.q('new-subject'), 'Your quote')
    await page.type(page.q('compose-text'), 'Hello Priya, the quote is attached to this.')
    await page.click(page.q('send'))
    await page.wait(400)

    expect(page.text()).not.toMatch(/not connected|nothing was sent/i)
    expect(h.email.handed).toHaveLength(1)
    expect(h.email.handed[0]).toMatchObject({ from: `Desk <${DESK}>`, to: 'priya@harbor.example', subject: 'Your quote' })
    await page.unmount()
  })

  test('a person on the second mailbox only is told that one, and a person on the first only is told the first', async () => {
    await world(CLOUDFLARE_ONLY, CAL)
    const cal = await open(CLOUDFLARE_ONLY, CAL)
    await cal.type(cal.q('new-to'), 'priya@harbor.example')
    expect(cal.q('new-from-auto')?.textContent).toBe('Automatic sends this from Books (books@harborline-books.example).')
    await cal.unmount()
    await world(CLOUDFLARE_ONLY, BEA)
    const bea = await open(CLOUDFLARE_ONLY, BEA)
    await bea.type(bea.q('new-to'), 'priya@harbor.example')
    expect(bea.q('new-from-auto')?.textContent).toBe('Automatic sends this from Desk (desk@harborline.example).')
    await bea.unmount()
  })

  test('a hosted-only install names the mail-server mailbox, as the send takes it', async () => {
    await world(HOSTED_ONLY, ALEX, { hosted: true })
    const page = await open(HOSTED_ONLY, ALEX)
    await page.type(page.q('new-to'), 'priya@harbor.example')
    expect(page.q('new-from-auto')?.textContent).toBe(`Automatic sends this from harborline (${HOSTED}).`)
    await page.unmount()
  })
})

describe('the New email box of a Gmail install, for a team member on a business mailbox only', () => {
  test('names nothing under From, as before: the inbox would refuse a new email to someone nobody wrote from, and the box says nothing of a mailbox it will not use', async () => {
    // The same company with the owner's Gmail connected in the inbox (and the page told the install has Gmail).
    const h = await world(CLOUDFLARE_ONLY, BEA, { gmail: true })
    const page = await open(CLOUDFLARE_ONLY, BEA, { gmail: true })
    await page.type(page.q('new-to'), 'priya@harbor.example')
    expect(page.q('new-from-auto')).toBeNull()
    await page.unmount()
    expect(h.email.handed).toHaveLength(0)
  })

  test('an inbox that does not say (an older Worker) shows nothing, and the page without the field still draws', async () => {
    await world(CLOUDFLARE_ONLY, ALEX)
    const real = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init)
      if (!String(input).includes('/api/inbox/mailboxes')) return res
      const body = (await res.json()) as { value: Record<string, unknown> }
      const { automaticFrom: _said, ...older } = body.value
      return new Response(JSON.stringify({ ...body, value: older }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const page = await open(CLOUDFLARE_ONLY, ALEX)
    await page.type(page.q('new-to'), 'priya@harbor.example')
    expect(page.q('new-from-auto')).toBeNull()
    expect(page.q('new-from')).not.toBeNull()
    await page.unmount()
  })
})
