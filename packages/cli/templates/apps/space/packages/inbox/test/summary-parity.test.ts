import { describe, expect, test } from 'bun:test'
import type { MailScope } from '../src/queue'
import { asker, BRIDGE, harness, ownerDraft, TEXTS_BRIDGE } from '../test-support/harness'
import { pauseSettling } from '../test-support/sql-over-sqlite'
import { type H, rows, T, world } from '../test-support/summary-world'
import * as telegram from '../test-support/telegram'
import * as texts from '../test-support/texts'

/**
 * THE KEPT SUMMARY AND THE KEPT TOTALS ANSWER WHAT THE FOLD OF EVERY MESSAGE ANSWERED, over random sequences of every write path (migration 24, src/store/summary.ts).
 *
 * After each step of a random sequence of writes (a draft, a read, a close, mail arriving, a label change at Gmail, a Telegram group message, a text, a contact renamed, given a Client or moved to another person, a
 * conversation called spam, a message deleted, the team changed) every read the space makes is answered both ways, from the kept summary and from the fold of the messages (`readsSummary` false: the way back, the
 * code that answered before the migration), and the two must be equal: the lists of every filter, a person's page, a scoped viewer's list, the menu's counts for the owner and for a viewer of one mailbox, with a
 * teammate known by two contacts joined, the queue's facts, and what each mailbox holds. Then the kept rows themselves are compared with what the messages and the people say (`checkSummary`, which recomputes every
 * conversation, part, reference and total), so a count that drifted and happens to read right today is found too.
 */

const EVERYONE = { mailboxIds: null, unfiled: true } as MailScope
const NAMES = ['Dana Reyes', 'Priya Nair', 'Ana Ruiz', 'Eli Park', 'Shop News', 'Alerts']

/** A small deterministic generator: the same seed is the same sequence. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

const switchTo = (h: H, reads: boolean): void => {
  ;(h.inbox as unknown as { ports: { readsSummary?: boolean } }).ports.readsSummary = reads
}

/** Every read the space makes, as it answers now. */
function readsOf(h: H, team: string[][]): Record<string, unknown> {
  const flat = team.flat()
  const gmail = rows<{ id: string }>(h, `SELECT id FROM mailbox WHERE kind = 'gmail' LIMIT 1`)[0]?.id as string
  const viewer = { mailboxIds: [gmail], unfiled: false } as MailScope
  const contacts = rows<{ id: string }>(h, `SELECT id FROM contact ORDER BY rowid LIMIT 3`).map((r) => r.id)
  const out: Record<string, unknown> = {}
  const scopes: Record<string, Record<string, unknown>> = {
    inbox: {},
    unread: { unread: true },
    closed: { closed: true },
    bulk: { bulk: true },
    'bulk and closed': { bulk: true, closed: true },
    drafts: { drafts: true },
    mailbox: { mailbox: gmail },
    'mailbox unread': { mailbox: gmail, unread: true },
    client: { client: 3 },
    'a person': { contactIds: contacts, all: true },
    'a person page': { contactIds: contacts },
    everything: { all: true },
  }
  for (const [name, scope] of Object.entries(scopes)) {
    out[`list ${name}`] = h.inbox.spaceConversations({ mail: EVERYONE, ...scope, team: flat } as never)
    out[`list ${name} as a viewer of one mailbox`] = h.inbox.spaceConversations({
      mail: viewer,
      ...scope,
      team: flat,
    } as never)
  }
  out.counts = h.inbox.spaceRowCounts(team, EVERYONE)
  out['counts of a viewer'] = h.inbox.spaceRowCounts(team, viewer)
  out['counts of a viewer of no mailbox, and the unfiled'] = h.inbox.spaceRowCounts(team, {
    mailboxIds: [],
    unfiled: true,
  })
  out['no team'] = h.inbox.spaceRowCounts([], EVERYONE)
  out['Clients used'] = h.inbox.clientUsage(EVERYONE)
  out['Clients used by a viewer'] = h.inbox.clientUsage(viewer)
  out.facts = h.inbox.listQueueFacts()
  out.mailboxes = {
    gmail: h.inbox.mailboxStatuses(),
    cloudflare: h.inbox.cloudflareMailboxes(),
    telegram: h.inbox.telegramMailboxes(),
    texts: h.inbox.textsMailboxes(),
  }
  out['the queue list'] = h.inbox.listConversations(
    h.inbox
      .listQueueFacts()
      .slice(0, 40)
      .map((f) => f.id),
    40,
  )
  return out
}

/** The reads answered from the kept summary and from the fold, and equal. */
function sameBothWays(h: H, team: string[][], what: string): void {
  switchTo(h, true)
  const kept = readsOf(h, team)
  switchTo(h, false)
  let folded: Record<string, unknown>
  try {
    folded = readsOf(h, team)
  } finally {
    switchTo(h, true)
  }
  for (const key of Object.keys(kept)) expect(kept[key], `${what}: ${key}`).toEqual(folded[key])
  expect(h.inbox.checkSummary({ repair: false }), what).toMatchObject({
    missing: 0,
    stale: 0,
    extra: 0,
    totals: 0,
    holds: 0,
    facts: 0,
    menu: 0,
  })
}

type Step = (h: H, next: () => number, pick: <A>(list: readonly A[]) => A) => Promise<unknown> | unknown

const STEPS: Record<string, Step> = {
  'a draft on a new person': async (h, next) => {
    expect(
      (await ownerDraft(h, { address: `626-555-${1000 + Math.floor(next() * 8000)}`, name: 'Dana', body: 'one' }))
        .status,
    ).toBe(201)
  },
  'a draft on a conversation': async (h, _n, pick) => {
    const id = pick(rows<{ id: string }>(h, `SELECT id FROM conversation WHERE mailbox_id IS NOT NULL`)).id
    await ownerDraft(h, { conversationId: id, body: 'reply' })
  },
  'a read': async (h, _n, pick) => {
    const id = pick(rows<{ id: string }>(h, `SELECT id FROM conversation`)).id
    const c = h.inbox.getConversation(id)
    await h.space().markRead(asker(), [{ conversationId: id, through: c.ok ? c.value.through : 0 }])
  },
  'a close': async (h, _n, pick) => {
    const id = pick(rows<{ id: string }>(h, `SELECT id FROM conversation`)).id
    const c = h.inbox.getConversation(id)
    await h.space().closeConversations(asker(), [{ conversationId: id, through: c.ok ? c.value.through : 0 }])
  },
  'mail arriving': async (h, next) => {
    const n = Math.floor(next() * 1e6)
    h.google.mailbox.add({
      id: `late${n}`,
      threadId: `t${Math.floor(next() * 18)}`,
      from: `${NAMES[Math.floor(next() * NAMES.length)]} <p${Math.floor(next() * 4)}@harbor.example>`,
      subject: 'Thread',
      labels: ['INBOX', 'UNREAD'],
      at: T + n,
    })
    expect((await h.push()).status).toBe(204)
    await h.drain()
  },
  'a label change at Gmail': async (h, next) => {
    h.google.mailbox.labelThread(`t${Math.floor(next() * 18)}`, { remove: ['UNREAD'] })
    expect((await h.push()).status).toBe(204)
    await h.drain()
  },
  'a Telegram group message': async (h, next) => {
    const ANA = telegram.member('3001', 'Ana Ruiz')
    await h.bridge(
      BRIDGE,
      '/api/push',
      telegram.push(
        [telegram.group()],
        [
          telegram.groupMessage({
            id: 20 + Math.floor(next() * 1e5),
            at: '2026-11-05T11:00:00Z',
            sender: ANA,
            mentionsMe: next() > 0.5,
          } as never),
        ],
      ),
    )
  },
  'a text': async (h, next) => {
    await h.texts(
      TEXTS_BRIDGE,
      '/api/push',
      texts.push([texts.person()], [texts.message({ id: `x${Math.floor(next() * 1e6)}` })]),
    )
  },
  'a contact renamed': (h, next, pick) => {
    h.db.run(`UPDATE contact SET name = ?2 WHERE id = ?1`, [
      pick(rows<{ id: string }>(h, `SELECT id FROM contact`)).id,
      `${NAMES[Math.floor(next() * NAMES.length)]} ${Math.floor(next() * 9)}`,
    ])
  },
  'a contact given a Client, or taken off one': (h, next, pick) => {
    const client = pick([null, 3, 9, 3])
    h.db.run(`UPDATE contact SET client_id = ?2 WHERE id = ?1`, [
      pick(rows<{ id: string }>(h, `SELECT id FROM contact`)).id,
      client,
    ])
    void next
  },
  'an address moved to another contact': (h, _n, pick) => {
    const [a, b] = [
      pick(rows<{ id: string }>(h, `SELECT id FROM contact`)).id,
      pick(rows<{ id: string }>(h, `SELECT id FROM contact`)).id,
    ]
    h.db.run(
      `UPDATE identity SET contact_id = ?2 WHERE id = (SELECT id FROM identity WHERE contact_id = ?1 AND kind = 'email' LIMIT 1)`,
      [a, b],
    )
  },
  'a conversation called spam, or taken out of it': (h, next, pick) => {
    const id = pick(
      rows<{ id: string }>(
        h,
        `SELECT c.id FROM conversation c JOIN mailbox m ON m.id = c.mailbox_id WHERE m.kind IN ('gmail', 'cloudflare')`,
      ),
    ).id
    if (next() > 0.4)
      h.db.run(`UPDATE conversation SET sort = 'spam', sort_by = 'tessa@northfield.example' WHERE id = ?1`, [id])
    else h.db.run(`UPDATE conversation SET sort = 'customer', sort_by = 'tessa@northfield.example' WHERE id = ?1`, [id])
  },
  'a message deleted': (h, _n, pick) => {
    const id = pick(
      rows<{ id: string }>(
        h,
        `SELECT id FROM message WHERE conversation_id IS NOT NULL AND status NOT IN ('draft', 'sending')`,
      ),
    ).id
    h.db.run(`DELETE FROM message WHERE id = ?1`, [id])
  },
  'a participant added': (h, _n, pick) => {
    const conversation = pick(rows<{ id: string }>(h, `SELECT id FROM conversation`)).id
    const identity = pick(rows<{ id: string }>(h, `SELECT id FROM identity`)).id
    h.db.run(`INSERT OR IGNORE INTO participant (conversation_id, identity_id) VALUES (?1, ?2)`, [
      conversation,
      identity,
    ])
  },
  'a new contact': (h, next) => {
    const n = Math.floor(next() * 1e9)
    h.db.run(
      `INSERT INTO contact (id, name, created_at, created_by) VALUES ('k${n}', 'Contact ${n}', '2026-11-01T00:00:00.000Z', 'test')`,
    )
  },
}

describe('the lists, the counts, the menu and the statuses are the same from the kept summary as from the fold, step after step', () => {
  for (const seed of [1, 2, 3]) {
    test(`a random sequence of writes (seed ${seed})`, async () => {
      const h = await world()
      const next = random(seed)
      const pick = <A>(list: readonly A[]): A => list[Math.floor(next() * list.length)] as A
      // The teammate known by two contacts: one address of the company and one of the sign-in, each on a contact of the world.
      const team = [
        ['dana@harbor.example', 'priya@example.org'],
        ['tessa@northfield.example', 'tessa.m@gmail.example'],
      ]
      sameBothWays(h, team, 'as built')
      const names = Object.keys(STEPS)
      for (let n = 0; n < 24; n++) {
        const name = pick(names)
        h.tick()
        try {
          await (STEPS[name] as Step)(h, next, pick)
        } catch (error) {
          throw new Error(`step ${n} (${name}) failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        // The team is given differently from time to time: a teammate added is a change of who is inside.
        const who = n % 9 === 8 ? [...team, ['eli.park@example.com', 'eli@northfield.example']] : team
        sameBothWays(h, who, `after step ${n} (${name})`)
      }
    })
  }

  test('every step on its own, from the same world', async () => {
    for (const [name, step] of Object.entries(STEPS)) {
      const h = await world()
      const next = random(7)
      const pick = <A>(list: readonly A[]): A => list[Math.floor(next() * list.length)] as A
      h.tick()
      await step(h, next, pick)
      sameBothWays(h, [['dana@harbor.example', 'priya@example.org']], name)
    }
  })
})

describe('a teammate known by two contacts is one row, and a Client is counted by its people', () => {
  test('the totals join a teammate of two contacts as the menu does, with the unread of the whole person', async () => {
    const h = await world()
    const team = [['dana@harbor.example', 'priya@example.org']]
    h.db.run(
      `UPDATE contact SET client_id = 5 WHERE id IN (SELECT contact_id FROM identity WHERE address IN ('dana@harbor.example', 'priya@example.org'))`,
    )
    sameBothWays(h, team, 'two contacts of one teammate, both a Client’s')
    h.db.run(
      `UPDATE contact SET client_id = NULL WHERE id = (SELECT contact_id FROM identity WHERE address = 'priya@example.org')`,
    )
    sameBothWays(h, team, 'one of them a Client’s and one not')
    const counts = h.inbox.spaceRowCounts(team, EVERYONE)
    // One row for the teammate in the Client's count, not two.
    expect(counts.clients[5]?.count).toBe(1)
  })
})

describe('the way back: the same answers with the switch flipped, on a store the triggers kept marking', () => {
  test('a store read the old way, written to, and read the kept way again says what the fold says', async () => {
    const h = await world()
    const team = [['dana@harbor.example', 'priya@example.org']]
    switchTo(h, false)
    // Written to while reads are the old way: the triggers go on marking and the object goes on settling, so flipping back loses nothing.
    for (const step of [
      'a draft on a new person',
      'mail arriving',
      'a close',
      'a contact given a Client, or taken off one',
    ] as const) {
      h.tick()
      const next = random(5)
      await (STEPS[step] as Step)(h, next, <A>(list: readonly A[]): A => list[Math.floor(next() * list.length)] as A)
      h.inbox.listQueueFacts()
    }
    switchTo(h, true)
    sameBothWays(h, team, 'after the switch back and forth')
  })
})

describe('what a write costs in rows written', () => {
  type Ran = { query: string; written: number }
  function tapWrites(h: H): Ran[] {
    const ports = (
      h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => { rowsWritten: number } } } }
    ).ports
    const real = ports.sql
    const ran: Ran[] = []
    ports.sql = {
      exec: (query: string, ...bindings: unknown[]) => {
        const cursor = real.exec(query, ...bindings)
        if (!/^\s*select\b/i.test(query))
          ran.push({ query: query.replace(/\s+/g, ' ').trim(), written: cursor.rowsWritten })
        return cursor
      },
    }
    return ran
  }
  const writtenTo = (ran: Ran[], table: string): number =>
    ran
      .filter((r) => new RegExp(`(INSERT( OR \\w+)? INTO|UPDATE|DELETE FROM) "?${table}"?\\b`, 'i').test(r.query))
      .reduce((n, r) => n + r.written, 0)

  /** A group of `members` people who each wrote. */
  async function groupOf(members: number) {
    const h = harness({}, { ai: null, readsSummary: true })
    const senders = Array.from({ length: members }, (_, n) => telegram.member(`${4000 + n}`, `Member ${n}`))
    await h.bridge(
      BRIDGE,
      '/api/push',
      telegram.push(
        [telegram.group()],
        senders.map((sender, n) =>
          telegram.groupMessage({
            id: n + 1,
            at: `2026-11-05T10:${String(n % 60).padStart(2, '0')}:00Z`,
            sender,
          } as never),
        ),
      ),
    )
    await h.drain()
    h.inbox.listQueueFacts()
    return { h, senders }
  }

  test('a new message in a group writes one party row however many people have written in it', async () => {
    const resume = pauseSettling()
    const small = await groupOf(3)
    const large = await groupOf(40)
    const cost = async ({ h, senders }: Awaited<ReturnType<typeof groupOf>>): Promise<number> => {
      h.tick()
      const ran = tapWrites(h)
      await h.bridge(
        BRIDGE,
        '/api/push',
        telegram.push(
          [telegram.group()],
          [telegram.groupMessage({ id: 900, at: '2026-11-06T10:00:00Z', sender: senders[1] } as never)],
        ),
      )
      h.inbox.listQueueFacts()
      return writtenTo(ran, 'conversation_party')
    }
    const a = await cost(small)
    const b = await cost(large)
    expect(a).toBeGreaterThan(0)
    // One identity's times moved: one row, the same for a group of three and a group of forty.
    expect(b).toBe(a)
    expect(b).toBeLessThanOrEqual(2)
    resume()
  })

  test('a person renamed, or given a Client, writes no party row and reads no message', async () => {
    const resume = pauseSettling()
    const { h } = await groupOf(30)
    h.tick()
    const contact = rows<{ id: string }>(h, `SELECT id FROM contact ORDER BY rowid LIMIT 1 OFFSET 3`)[0]?.id as string
    const ran = tapWrites(h)
    h.db.run(`UPDATE contact SET name = 'Renamed', client_id = 4 WHERE id = ?1`, [contact])
    const reads: string[] = []
    const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
    const real = ports.sql
    ports.sql = {
      exec: (query: string, ...bindings: unknown[]) => {
        if (/FROM message m\b/.test(query) || /FROM message\b/.test(query))
          reads.push(query.replace(/\s+/g, ' ').slice(0, 60))
        return real.exec(query, ...bindings)
      },
    }
    h.inbox.listQueueFacts()
    expect(writtenTo(ran, 'conversation_party')).toBe(0)
    // A people-level change is settled from the kept stage one: no message is read for it.
    expect(reads).toEqual([])
    resume()
  })
})
