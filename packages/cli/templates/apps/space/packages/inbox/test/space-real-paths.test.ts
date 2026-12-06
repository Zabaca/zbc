import { describe, expect, test } from 'bun:test'
import { suggestClients, suggestionMatching } from '../src/clients'
import { ALL_MAIL, type MailScope } from '../src/queue'
import { createInboxPartFactory, type InboxPartEnv } from '../src/space-part'
import type { ListedClient } from '../src/types'
import { AGENT_ID, asker, harness, OWNER, TELEGRAM_ID } from '../test-support/harness'

/**
 * THE SPACE'S REAL CALLS, over the owner's real scope. The first version of the kept summary was measured in a lab with `ALL_MAIL` (`mailboxIds: null`) and no team, and read 13 to 16 thousand rows a call on a live
 * store: the owner's own scope is a LIST of every mailbox there is, which the menu's count took for a scope that sees only some. What is held here is the call as the Worker makes it (`readNavigation`, `readPeople`
 * through the part's factory, src/space-part.ts), with the scope the object works out for the owner, over two stores of the same shape and different sizes: the statements it runs scan no table that grows with
 * the store, and the rows they return are the same for the larger store as for the smaller.
 *
 * The test SQL has no `rowsRead` (Cloudflare's own count), so what stands for it is what a statement is planned to scan (`EXPLAIN QUERY PLAN`, which is what a read of every row is) and what it returns.
 */

const T = Date.parse('2026-11-10T12:00:00.000Z')

/** Every table whose size follows the mail: reading one whole is reading the store. */
const GROWS = [
  'conversation',
  'participant',
  'identity',
  'contact',
  'message',
  'conversation_summary',
  'conversation_party',
  'menu_part',
  'menu_ref',
  'attachment',
]

type Ran = { query: string; bindings: unknown[] }

/**
 * A world of `people` people, each in a conversation of their own on Gmail; the first four write from one domain of a Client's and one of them is that Client's. `more` gives the fourth person (p3) that many conversations
 * besides their own, at times that fall between the others' and two of them at one time, so the order of a person's history is more than one row's.
 */
async function worldOf(people: number, more = 0) {
  const h = harness({}, { ai: null, readsSummary: true })
  for (let i = 0; i < more; i++)
    h.google.mailbox.add({
      id: `gx${i}`,
      threadId: `tx${i}`,
      from: 'Person 3 <p3@acme.example>',
      subject: `Also ${i}`,
      at: T - 7 * 60_000 - Math.floor(i / 2) * 11 * 60_000,
      labels: i % 3 === 0 ? ['INBOX'] : ['INBOX', 'UNREAD'],
    })
  for (let i = 0; i < people; i++)
    h.google.mailbox.add({
      id: `g${i}`,
      threadId: `t${i}`,
      from: i < 4 ? `Person ${i} <p${i}@acme.example>` : `Person ${i} <p${i}@town${i % 50}.example>`,
      subject: `Matter ${i}`,
      at: T - i * 60_000,
      labels: i % 5 === 0 ? ['INBOX'] : ['INBOX', 'UNREAD'],
    })
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
  h.inbox.listQueueFacts()
  const owner = h.inbox.mailScope(OWNER.email)
  // The owner's real scope is a list of the mailboxes, not null: the shape the lab did not use.
  expect(Array.isArray(owner.mailboxIds)).toBe(true)
  const linked = (
    h.db.query(`SELECT contact_id FROM identity WHERE address = 'p0@acme.example'`).get() as {
      contact_id: string
    }
  ).contact_id
  h.inbox.assignClient(linked, 1, OWNER.email)
  h.inbox.listQueueFacts()
  return h
}
type H = Awaited<ReturnType<typeof worldOf>>

/** The statements a read runs, and the rows they return. */
function tap(h: H) {
  const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
  const real = ports.sql
  const ran: Ran[] = []
  const rows = { n: 0 }
  ports.sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      ran.push({ query, bindings })
      const cursor = real.exec(query, ...bindings) as { toArray: () => unknown[]; one: () => unknown }
      return {
        ...cursor,
        toArray: () => {
          const r = cursor.toArray()
          rows.n += r.length
          return r
        },
        one: () => {
          rows.n += 1
          return cursor.one()
        },
      }
    },
  }
  return { ran, rows, stop: () => (ports.sql = real) }
}

/** The tables, by name, that the plans of these statements read whole (a SCAN, whatever it scans through). An alias is traced back to its table in the statement's own text. */
function scansOf(h: H, ran: Ran[]): string[] {
  const found = new Set<string>()
  for (const r of ran) {
    if (!/^\s*(SELECT|WITH)/i.test(r.query)) continue
    const plan = h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]
    for (const p of plan) {
      // A scan, or a search by an index on one column that most rows share (the kind of an identity): the same walk of the table.
      const at =
        /^SCAN (\w+)/.exec(p.detail)?.[1] ??
        /^SEARCH (\w+) USING (?:COVERING )?INDEX \w+ \(kind=\?\)$/.exec(p.detail)?.[1]
      if (at === undefined) continue
      const table =
        GROWS.includes(at) || /^(mailbox|client|lead|audit|summary_meta|menu_total)$/.test(at)
          ? at
          : (new RegExp(`\\b(?:FROM|JOIN)\\s+(\\w+)\\s+(?:AS\\s+)?${at}\\b`, 'i').exec(r.query)?.[1] ?? at)
      // The list reads the summary down an ordered index and stops at its screen: a scan with a LIMIT, whose rows are what the test of the rows holds.
      if (table === 'conversation_summary' && /USING (COVERING )?INDEX summary_\w+_idx/.test(p.detail)) continue
      if (GROWS.includes(table)) found.add(`${table}: ${r.query.replace(/\s+/g, ' ').trim().slice(0, 90)}`)
    }
  }
  return [...found]
}

function partOf(h: H) {
  const calls: string[] = []
  const stub = {
    call: (method: string, args: unknown[]) => {
      calls.push(method)
      return (h.store.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, ...args)
    },
    restart: async () => {},
  }
  const part = createInboxPartFactory()({
    INBOX: { idFromName: (name: string) => name, get: () => stub } as unknown as InboxPartEnv['INBOX'],
    clients: h.directory,
    INBOX_ACCESS_CLIENT_ID: AGENT_ID,
    TELEGRAM_ACCESS_CLIENT_ID: TELEGRAM_ID,
  })
  return { part, calls }
}

/** What a call reads: its statements, the tables it scans whole and the rows it returned; the first call settles anything owed, so it is made once beforehand. */
async function measured(h: H, read: (part: ReturnType<typeof partOf>['part']) => Promise<unknown>) {
  const { part } = partOf(h)
  await read(part)
  h.tick(20_000)
  // Any write since the last read (a stamp, a push that brought nothing) makes the store's kept fold of every conversation stale: the first read after it is the one that costs.
  h.db.run(`INSERT OR REPLACE INTO setting (key, value, updated_at, updated_by) VALUES ('probe', 'x', 'now', 'test')`)
  const t = tap(h)
  const answer = await read(part)
  t.stop()
  expect(answer).toMatchObject({ ok: true })
  expect(t.ran.length).toBeGreaterThan(0)
  return { scans: scansOf(h, t.ran), rows: t.rows.n, ran: t.ran }
}

describe("the space's real calls, with the owner's real scope", () => {
  const a = asker(OWNER)

  test('the menu counts are the kept totals: the owner on every mailbox is the scope that sees everything', async () => {
    const h = await worldOf(30)
    const owner = h.inbox.mailScope(OWNER.email)
    const team = [[OWNER.email]]
    expect(h.inbox.spaceRowCounts(team, owner)).toEqual(h.inbox.spaceRowCounts(team, ALL_MAIL))
    const t = tap(h)
    h.inbox.spaceRowCounts(team, owner)
    t.stop()
    expect(scansOf(h, t.ran)).toEqual([])
  })

  test('readNavigation reads no table that grows with the store, and the same rows for ten times the people', async () => {
    const small = await measured(await worldOf(30), (part) => part.navigation(a))
    const large = await measured(await worldOf(300), (part) => part.navigation(a))
    expect(large.scans).toEqual([])
    expect(small.scans).toEqual([])
    expect(large.rows).toBe(small.rows)
  })

  test("readPeople's first screen reads the people it shows and what says their Clients, and no table whole", async () => {
    const small = await measured(await worldOf(260), (part) => part.people(a))
    const large = await measured(await worldOf(800), (part) => part.people(a))
    expect(large.scans).toEqual([])
    expect(small.scans).toEqual([])
    // A first screen is a screen of people, however many there are behind it.
    expect(large.rows).toBe(small.rows)
  })

  test('the first list page of a mailbox reads one screen', async () => {
    const small = await measured(await worldOf(260), (part) => part.people(a, { include: ['bulk'] }))
    const large = await measured(await worldOf(800), (part) => part.people(a, { include: ['bulk'] }))
    expect(large.scans).toEqual([])
    expect(large.rows).toBe(small.rows)
  })
})

describe("a person's page", () => {
  const a = asker(OWNER)
  const ofPerson = (h: H) =>
    (h.db.query(`SELECT contact_id FROM identity WHERE address = 'p3@acme.example'`).get() as { contact_id: string })
      .contact_id

  test('their conversations are read by the ids they are on: the same rows at three times the store, and the answer the whole-store read gave', async () => {
    const small = await worldOf(260)
    const large = await worldOf(800)
    const read = (h: H) => (part: ReturnType<typeof partOf>['part']) =>
      part.messagesWith(a, { contactId: ofPerson(h) }, { include: ['bulk', 'closed'] })
    const little = await measured(small, read(small))
    const big = await measured(large, read(large))
    expect(big.scans).toEqual([])
    expect(little.scans).toEqual([])
    expect(big.rows).toBe(little.rows)
  })

  test('the conversations `all` names for a person are the ones the lists would show them in, in the same order', async () => {
    const h = await worldOf(30, 6)
    const owner = h.inbox.mailScope(OWNER.email)
    const person = ofPerson(h)
    const all = h.inbox.spaceConversations({
      mail: owner,
      contactIds: [person],
      all: true,
      bulk: true,
      closed: true,
      team: [],
    })
    // The oracle does not take its membership from the answer: the conversations the person is on are read from the participants, and the whole-store read of the lists is cut to them.
    const theirs = new Set(
      (
        h.db
          .query(
            `SELECT DISTINCT p.conversation_id AS id FROM participant p JOIN identity i ON i.id = p.identity_id WHERE i.contact_id = ?1`,
          )
          .all(person) as { id: string }[]
      ).map((r) => r.id),
    )
    const oldWay = h.inbox
      .listQueueFacts(owner)
      .filter((f) => theirs.has(f.id))
      .map((f) => f.id)
    // Their own conversation and the six more: seven, over times that tie, so an order that differs from the lists' would show.
    expect(oldWay.length).toBe(7)
    expect(all.conversations.map((c) => c.id)).toEqual(oldWay)
    expect(all.more).toBe(false)
  })
})

describe("the suggestions for the people a page names are the ones the whole store's facts give for them", () => {
  test('the domain rule and the address rule, over the owner, ask of the named contacts and the contacts with a Client only', async () => {
    const h = await worldOf(60)
    const owner = h.inbox.mailScope(OWNER.email)
    const named = (
      h.db
        .query(
          `SELECT contact_id FROM identity WHERE address IN ('p1@acme.example', 'p2@acme.example', 'p9@town9.example')`,
        )
        .all() as {
        contact_id: string
      }[]
    ).map((r) => r.contact_id)
    const dir = [
      {
        id: 1,
        name: 'Acme Legal',
        legalEntity: null,
        matchAddress: 'p3@acme.example',
        extra: {},
        adminUrl: null,
        archived: false,
      },
    ]
    const whole = suggestClients(h.inbox.suggestionContacts(owner), dir, 'northfield.example').filter((s) =>
      named.includes(s.contactId),
    )
    const some = suggestClients(h.inbox.suggestionContacts(owner, named), dir, 'northfield.example')
    // The domain rule: Person 0 has the Client and writes from acme.example, so the others of that domain are suggested it.
    expect(whole.length).toBeGreaterThan(0)
    expect(some).toEqual(whole)
    const facts = h.inbox.suggestionContacts(owner, named)
    expect(facts.length).toBeLessThan(h.inbox.suggestionContacts(owner).length)
    // Nothing named, the Clients' own people only.
    expect(h.inbox.suggestionContacts(owner, []).every((c) => c.clientId !== null)).toBe(true)
  })
})

describe("the suggestions for the Client page are the ones the whole store's facts give, read by address and domain", () => {
  const listed = (id: number, name: string, matchAddress: string | null): ListedClient => ({
    id,
    name,
    legalEntity: null,
    matchAddress,
    extra: {},
    adminUrl: null,
    archived: false,
  })
  const OWN = 'northfield.example'

  test('every scope gives the answer the whole list gives, with a domain of one Client, a domain of two, and an address match off any Client domain', async () => {
    const h = await worldOf(120)
    const id = (address: string) =>
      (h.db.query(`SELECT contact_id FROM identity WHERE address = ?`).get(address) as { contact_id: string })
        .contact_id
    // Client 1 holds p0 (acme.example); Client 3 has p9@town9.example's address as its match; Client 2 holds p11 of town11, so town11 is a domain of one Client with another person of it (p61) unlinked.
    h.inbox.assignClient(id('p11@town11.example'), 2, OWNER.email)
    h.inbox.listQueueFacts()
    const dir = [
      listed(1, 'Acme Legal', 'p3@acme.example'),
      listed(2, 'Eleven', null),
      listed(3, 'Nine', 'p9@town9.example'),
    ]
    const owner = h.inbox.mailScope(OWNER.email)
    const scopes: [string, MailScope][] = [
      ['the owner on every mailbox', owner],
      ['everything', ALL_MAIL],
      ['the owner on none', { mailboxIds: [], unfiled: true }],
      ['a teammate on none', { mailboxIds: [], unfiled: false }],
      // Not the whole of what the store holds (no unfiled mail), though it is on the one mailbox there is: the read cuts by what the scope sees and agrees with the one that cuts every contact.
      ['a teammate on the mailbox', { mailboxIds: owner.mailboxIds ?? [], unfiled: false }],
    ]
    const everyone = (h.db.query(`SELECT id FROM contact`).all() as { id: string }[]).map((r) => r.id)
    for (const [, scope] of scopes) {
      const all = (h.inbox as unknown as { visibleContactIds: (s: MailScope) => Set<string> | null }).visibleContactIds(
        scope,
      )
      const among = (h.inbox as unknown as { visibleAmong: (s: MailScope, ids: string[]) => Set<string> }).visibleAmong(
        scope,
        everyone,
      )
      expect([...among].sort()).toEqual((all === null ? everyone : [...all]).sort())
    }
    for (const [, scope] of scopes) {
      const whole = suggestClients(h.inbox.suggestionContacts(scope), dir, OWN)
      // (a scope that sees no mailbox sees no contact, so there is nothing to suggest: the read agrees with that)
      if (scope.mailboxIds === null || scope.mailboxIds.length > 0) expect(whole.length).toBeGreaterThan(0)
      for (const only of [undefined, 1, 2, 3]) {
        const read = h.inbox.suggestionContacts(scope, [], suggestionMatching(dir, OWN, only))
        const got = suggestClients(read, dir, OWN)
        const want = only === undefined ? whole : whole.filter((x) => x.clientId === only)
        expect(only === undefined ? got : got.filter((x) => x.clientId === only)).toEqual(want)
      }
    }
    // Whole, the owner's answer holds the domain suggestions (acme's, town11's) and the address one (town9's).
    const reasons = new Set(
      suggestClients(h.inbox.suggestionContacts(owner), dir, OWN).map((x) => `${x.clientId}:${x.reason}`),
    )
    expect(reasons).toEqual(new Set(['1:domain', '1:address', '2:domain', '3:address']))
  })

  test('a domain two Clients write from suggests nothing, and the read says so with the same answer', async () => {
    const h = await worldOf(60)
    const id = (address: string) =>
      (h.db.query(`SELECT contact_id FROM identity WHERE address = ?`).get(address) as { contact_id: string })
        .contact_id
    h.inbox.assignClient(id('p2@acme.example'), 2, OWNER.email)
    h.inbox.listQueueFacts()
    const dir = [listed(1, 'Acme Legal', null), listed(2, 'Two', null)]
    const owner = h.inbox.mailScope(OWNER.email)
    expect(suggestClients(h.inbox.suggestionContacts(owner), dir, OWN)).toEqual([])
    expect(suggestClients(h.inbox.suggestionContacts(owner, [], suggestionMatching(dir, OWN)), dir, OWN)).toEqual([])
  })

  test('the read finds its contacts by the domain index and the address index and scans no table, and reads the same rows for ten times the people', async () => {
    const ran = async (people: number) => {
      const h = await worldOf(people)
      const owner = h.inbox.mailScope(OWNER.email)
      const dir = [listed(1, 'Acme Legal', 'p3@acme.example')]
      h.inbox.suggestionContacts(owner, [], suggestionMatching(dir, OWN, 1))
      const t = tap(h)
      const facts = h.inbox.suggestionContacts(owner, [], suggestionMatching(dir, OWN, 1))
      t.stop()
      const plans = t.ran
        .filter((r) => /identity_domain|DOMAIN|substr/i.test(r.query) || /lower\(substr/.test(r.query))
        .map((r) =>
          (h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[])
            .map((p) => p.detail)
            .join(' | '),
        )
      return { scans: scansOf(h, t.ran), rows: t.rows.n, plans, facts: facts.length }
    }
    const small = await ran(60)
    const large = await ran(600)
    expect(small.plans.length).toBe(1)
    expect(small.plans[0]).toContain('identity_domain_idx')
    expect(small.scans).toEqual([])
    expect(large.scans).toEqual([])
    expect(large.facts).toBe(small.facts)
    expect(large.rows).toBe(small.rows)
  })
})
