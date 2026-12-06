// An install that sends from its business mailboxes alone (the `gmail` switch off), in the New email box as a browser runs it in a stand-in DOM, over the REAL inbox with two business mailboxes and no Gmail account:
// From says no Gmail anywhere, Automatic names the mailbox it will send from for an address nobody has written to, and Send goes out from that mailbox. The inbox's rule is packages/inbox/test/cloudflare-only-automatic-from.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { harness, TEAM } from '@space/inbox/test-support/harness'
import { createInstall, signedIn } from '@space/workspace'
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
const DESK = 'desk@harborline.example'
const BOOKS = 'books@harborline-books.example'

/** Two business mailboxes, no Gmail, no hosted mailboxes: the install a Cloudflare-only company declares. */
const HARBORLINE = createInstall({
  company: { id: 'harborline', name: 'Harborline Boats', domain: 'harborline.example', timeZone: 'America/Los_Angeles' },
  access: { teamDomain: TEAM },
  formsService: { contact: 'help@harborline.example' },
  space: { host: 'space.harborline.example', sessionDuration: '730h' },
  people: [{ address: ALEX, name: 'Alex', role: 'owner' }],
  businesses: [
    { id: 'harborline', name: 'Harborline Boats', mailboxes: [DESK] },
    { id: 'books', name: 'Harborline Books', mailboxes: [BOOKS] },
  ],
  cloudflareMailboxes: [
    { address: DESK, name: 'Desk' },
    { address: BOOKS, name: 'Books' },
  ],
  switches: { gmail: false },
})

const mail = (from: string, to: string, subject: string, id: string) =>
  [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@mail.example>`, 'Date: Mon, 20 Oct 2026 12:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', '', 'Hello.', ''].join('\r\n')

async function world() {
  const h = harness({}, { install: HARBORLINE, ai: null, mailboxes: [{ address: DESK, name: 'Desk' }, { address: BOOKS, name: 'Books' }] })
  expect((await h.deliver(mail('Cora Lund <cora@dock.example>', DESK, 'A quote', 'd1'), { to: DESK })).entered).toBe('filed')
  expect((await h.deliver(mail('Vic Tran <vic@vendor.example>', BOOKS, 'The invoice', 'b1'), { to: BOOKS })).entered).toBe('filed')
  const ask = {
    apps: { inbox: h.space({ install: HARBORLINE }), meet: undefined },
    install: HARBORLINE,
    signedIn: signedIn(HARBORLINE.person(ALEX) as never, 4_000_000_000),
    self: [ALEX],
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

describe('the New email box of an install with business mailboxes and no Gmail', () => {
  test('says no Gmail, names the mailbox Automatic sends from for an address nobody wrote from, and Send goes out from it', async () => {
    const h = await world()
    const { NewEmailPane } = await import('../src/client/NewEmail')
    const { SwitchesContext } = await import('../src/client/switches')
    const { meOf } = await import('../src/app')
    const switches = meOf({ address: ALEX, name: 'Alex' }, HARBORLINE).switches
    expect(switches.gmail).toBe(false)
    const page = await mount((h2) => h2(SwitchesContext.Provider, { value: switches }, h2(NewEmailPane, { to: '', onChanged: () => undefined, go: () => undefined })) as never)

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
})
