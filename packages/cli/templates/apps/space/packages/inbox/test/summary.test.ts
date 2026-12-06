import { describe, expect, test } from 'bun:test'
import { isBulk, type MailScope } from '../src/queue'
import { readPlace } from '../src/store/paging'
import { INBOX_VERSION, migrate } from '../src/store/schema'
import { PENDING } from '../src/store/store'
import { SUMMARY_CONVERSATION_COLUMNS, SUMMARY_MESSAGE_COLUMNS, SUMMARY_TRIGGERS } from '../src/store/summary'
import { asker, BRIDGE, harness, madeAgain } from '../test-support/harness'
import { leaveOutOfOracle, sqlOver } from '../test-support/sql-over-sqlite'
import { type H, rows, T, unwrap, world } from '../test-support/summary-world'
import * as telegram from '../test-support/telegram'

/** The version a store is at before migration 24, the kept summary: rewound to it, the next `migrate` makes the summary, its totals and what came after again. */
const BEFORE_SUMMARY = 24

/**
 * THE KEPT SUMMARY OF EVERY CONVERSATION (migration 24, src/store/summary.ts): what the lists, the counts and the menu read in place of the messages. Held here:
 *
 *  1. what it says is what the old way said, which read every message: the fold of every conversation (`foldEveryConversation`, kept as the oracle) and the SQL that `shape`, the list row and the placement ran
 *     before, over a world of every kind of mailbox and after each kind of write;
 *  2. it cannot drift: the triggers' column lists are the summary's constants, a write to a column the summary does not read marks nothing, `check` finds each way a summary can be wrong and puts it right, and a
 *     store migrated with mail in it is filled by the same path as any write;
 *  3. the list, the counts and the menu do not read the messages: no plan of a statement they run scans `message`, and what they read does not grow with the messages of a conversation.
 *
 * The whole suite is held to the same invariant besides: test-support/summary-oracle.ts compares every store of every test with its messages after the test.
 */

/** What the old fold says of every conversation, and what the kept summary says: the same facts, in the same order. */
function sameAsTheOldFold(h: H): void {
  const old = h.inbox.foldEveryConversation()
  const kept = h.inbox.listQueueFacts()
  expect(kept.length).toBeGreaterThan(0)
  expect(kept).toEqual(old.map((e) => e.fact))
}

/** The old SQL of `shape`, of the list row and of the placement, run over the messages, against the columns of the summary. */
function sameAsTheOldSql(h: H): void {
  h.inbox.listQueueFacts() // settles
  const ordered = (alias: string) =>
    `ORDER BY coalesce(${alias}.sent_at, ${alias}.created_at) DESC, ${alias}.rowid DESC`
  const old = rows<Record<string, unknown>>(
    h,
    `SELECT c.id AS id, c.rowid AS seq,
            (SELECT l.id FROM message l WHERE l.conversation_id = c.id ORDER BY (l.status IN ${PENDING}), coalesce(l.sent_at, l.created_at) DESC, l.rowid DESC LIMIT 1) AS newest_id,
            (SELECT d.id FROM message d WHERE d.conversation_id = c.id AND d.status IN ${PENDING} ORDER BY (d.status = 'sending') DESC, d.created_at DESC, d.rowid DESC LIMIT 1) AS draft_id,
            (SELECT count(*) FROM message d WHERE d.conversation_id = c.id AND d.status IN ${PENDING}) AS drafts,
            (SELECT l.direction FROM message l WHERE l.conversation_id = c.id AND l.status NOT IN ${PENDING} ${ordered('l')} LIMIT 1) AS direction,
            (SELECT coalesce(l.sent_at, l.created_at) FROM message l WHERE l.conversation_id = c.id AND l.status NOT IN ${PENDING} ${ordered('l')} LIMIT 1) AS at,
            (SELECT l.from_header FROM message l WHERE l.conversation_id = c.id AND l.status NOT IN ${PENDING} ${ordered('l')} LIMIT 1) AS newest_from,
            (SELECT coalesce(max(rowid), 0) FROM message WHERE conversation_id = c.id AND status NOT IN ${PENDING}) AS through,
            CASE WHEN c.text_kind = 'group' THEN 0 WHEN c.telegram_kind = 'group' THEN EXISTS (
              SELECT 1 FROM message a
               WHERE a.conversation_id = c.id AND a.direction = 'in' AND a.telegram_to_me = 1 AND a.deleted_at IS NULL AND a.status NOT IN ${PENDING}
                 AND coalesce(a.sent_at, a.created_at) > coalesce(
                   (SELECT max(coalesce(o.sent_at, o.created_at)) FROM message o
                     WHERE o.conversation_id = c.id AND o.direction = 'out' AND o.status NOT IN ${PENDING}), '')) END AS needs_reply
       FROM conversation c ORDER BY c.rowid`,
  )
  const kept = new Map(
    rows<Record<string, unknown>>(h, `SELECT * FROM conversation_summary`).map((r) => [r.conversation_id, r] as const),
  )
  expect(kept.size).toBe(old.length)
  for (const o of old) {
    const k = kept.get(o.id) as Record<string, unknown>
    expect(k, String(o.id)).toBeDefined()
    expect(
      {
        seq: k.seq,
        newest_id: k.newest_id,
        draft_id: k.draft_id,
        drafts: k.drafts,
        direction: k.latest_direction ?? 'out',
        at: k.latest_at,
        newest_from: k.latest_from,
        through: k.through,
        needs_reply: k.needs_reply,
      },
      String(o.id),
    ).toEqual({
      seq: o.seq,
      newest_id: o.newest_id,
      draft_id: o.draft_id,
      drafts: o.drafts,
      direction: o.direction === 'in' ? 'in' : 'out',
      at: o.at,
      newest_from: o.newest_from,
      through: o.through,
      needs_reply: o.needs_reply,
    })
  }
  // The placement's times: per conversation and per contact, as the grouped read of every message had them.
  const timesOld = rows<Record<string, unknown>>(
    h,
    `SELECT m.conversation_id AS conversation_id, i.contact_id AS contact_id,
            max(CASE WHEN m.direction = 'in' THEN coalesce(m.sent_at, m.created_at) END) AS wrote_at,
            max(coalesce(m.sent_at, m.created_at)) AS touched_at
       FROM message m JOIN identity i ON i.id = m.identity_id
      WHERE m.conversation_id IS NOT NULL AND m.status NOT IN ${PENDING}
      GROUP BY m.conversation_id, i.contact_id ORDER BY 1, 2`,
  )
  const timesKept = rows<Record<string, unknown>>(
    h,
    `SELECT q.conversation_id AS conversation_id, i.contact_id AS contact_id, max(q.wrote_at) AS wrote_at, max(q.touched_at) AS touched_at
       FROM conversation_party q JOIN identity i ON i.id = q.identity_id
      GROUP BY q.conversation_id, i.contact_id ORDER BY 1, 2`,
  )
  expect(timesKept).toEqual(timesOld)
}

describe('the kept summary says what the messages said, read the old way', () => {
  test('every conversation of a world of every kind of mailbox: the fold, the list row, the shape and the placement', async () => {
    const h = await world()
    sameAsTheOldFold(h)
    sameAsTheOldSql(h)
    // The world holds what it was made to: conversations of every kind, a group that owes a reply, drafts.
    expect(rows(h, `SELECT 1 FROM conversation_summary WHERE chat_kind = 'group'`).length).toBeGreaterThan(0)
    expect(rows(h, `SELECT 1 FROM conversation_summary WHERE chat_kind = 'channel'`).length).toBeGreaterThan(0)
    expect(rows(h, `SELECT 1 FROM conversation_summary WHERE needs_reply = 1`).length).toBeGreaterThan(0)
  })

  test('and after each kind of write: a draft, a send, a read, a close, mail arriving, a label change, a chat left out', async () => {
    const h = await world()
    const a = asker()
    const ids = h.inbox.listQueueFacts().map((f) => f.id)
    const steps: [string, () => Promise<unknown> | unknown][] = [
      [
        'a draft on a new person',
        async () => {
          const { ownerDraft } = await import('../test-support/harness')
          expect((await ownerDraft(h, { address: '626-555-0101', name: 'Dana', body: 'one' })).status).toBe(201)
        },
      ],
      [
        'a read',
        async () => {
          const id = ids[0] as string
          const c = h.inbox.getConversation(id)
          unwrap(await h.space().markRead(a, [{ conversationId: id, through: c.ok ? c.value.through : 0 }]))
        },
      ],
      [
        'a close',
        async () => {
          const id = ids[1] as string
          const c = h.inbox.getConversation(id)
          unwrap(await h.space().closeConversations(a, [{ conversationId: id, through: c.ok ? c.value.through : 0 }]))
        },
      ],
      [
        'mail arriving',
        async () => {
          h.google.mailbox.add({
            id: 'late',
            threadId: 't3',
            from: 'Dana Reyes <dana@harbor.example>',
            subject: 'Thread 3',
            labels: ['INBOX', 'UNREAD'],
            at: T + 60_000,
          })
          h.tick()
          expect((await h.push()).status).toBe(204)
          await h.drain()
        },
      ],
      [
        'a label change at Gmail',
        async () => {
          h.google.mailbox.labelThread('t4', { remove: ['UNREAD'] })
          h.tick()
          expect((await h.push()).status).toBe(204)
          await h.drain()
        },
      ],
      [
        'a text chat left out',
        async () => {
          const conversation = rows<{ id: string }>(h, `SELECT id FROM conversation WHERE text_chat_id = 'c-2001'`)[0]
          h.tick()
          unwrap(h.inbox.leaveOutTextChat((conversation as { id: string }).id, 'owner@northfield.example'))
        },
      ],
      [
        'a Telegram group message that owes a reply, then one that answers it',
        async () => {
          const ANA = telegram.member('3001', 'Ana Ruiz')
          await h.bridge(
            BRIDGE,
            '/api/push',
            telegram.push(
              [telegram.group()],
              [telegram.groupMessage({ id: 9, at: '2026-11-05T11:00:00Z', sender: ANA, mentionsMe: true } as never)],
            ),
          )
          sameAsTheOldFold(h)
          await h.bridge(
            BRIDGE,
            '/api/push',
            telegram.push(
              [telegram.group()],
              [telegram.groupMessage({ id: 10, at: '2026-11-05T11:05:00Z', out: true })],
            ),
          )
        },
      ],
    ]
    for (const [name, step] of steps) {
      h.tick()
      await step()
      try {
        sameAsTheOldFold(h)
        sameAsTheOldSql(h)
      } catch (error) {
        throw new Error(`after ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })
})

describe('the summary cannot drift', () => {
  const marked = (h: H): number => rows(h, `SELECT 1 FROM summary_dirty`).length

  test('the triggers name the columns the summary reads, and those are the constants the summary is made from', async () => {
    const h = harness({}, { readsSummary: true })
    const listed = (trigger: string): string[] => {
      const sql = (
        rows<{ sql: string }>(h, `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1`, trigger)[0] as {
          sql: string
        }
      ).sql
      const named = /UPDATE OF\s+([\s\S]*?)\s+ON\s/.exec(sql)?.[1] ?? ''
      return named.split(',').map((c) => c.trim().replace(/"/g, ''))
    }
    expect(listed('message_summary_update')).toEqual([...SUMMARY_MESSAGE_COLUMNS])
    expect(listed('conversation_summary_update')).toEqual([...SUMMARY_CONVERSATION_COLUMNS])
    // The summary's own queries read nothing of a message or a conversation that those lists leave out.
    const reads = new Set<string>()
    const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
    const real = ports.sql
    ports.sql = {
      exec: (query: string, ...args: unknown[]) => {
        if (/FROM (message|conversation) /.test(query))
          for (const c of query.match(/\b[mc]\.([a-z_]+)/g) ?? []) reads.add(c.slice(2))
        return real.exec(query, ...args)
      },
    }
    h.inbox.checkSummary({ repair: false })
    const watched = new Set<string>([
      ...SUMMARY_MESSAGE_COLUMNS,
      ...SUMMARY_CONVERSATION_COLUMNS,
      'id',
      'rowid',
      'conversation_id',
    ])
    expect(
      [...reads].filter((c) => !watched.has(c) && c !== 'sent_at' && c !== 'created_at' && c !== 'text_kind'),
    ).toEqual([])
  })

  test('a write to a column the summary reads marks the conversation; a write to one it does not read marks nothing', async () => {
    const h = await world()
    h.inbox.listQueueFacts()
    expect(marked(h)).toBe(0)
    const message = rows<{ id: string; conversation_id: string }>(
      h,
      `SELECT id, conversation_id FROM message WHERE conversation_id IS NOT NULL LIMIT 1`,
    )[0]
    // The text of a message is read for a list row at the time it is listed, never kept.
    h.db.run(`UPDATE message SET body = 'changed' WHERE id = ?1`, [(message as { id: string }).id])
    expect(marked(h)).toBe(0)
    // Whether it has been read is.
    h.db.run(`UPDATE message SET read_at = '2026-11-11T00:00:00.000Z', read_by = 'x' WHERE id = ?1`, [
      (message as { id: string }).id,
    ])
    expect(rows<{ conversation_id: string }>(h, `SELECT conversation_id FROM summary_dirty`)).toEqual([
      { conversation_id: (message as { conversation_id: string }).conversation_id },
    ])
    h.inbox.listQueueFacts()
    expect(marked(h)).toBe(0)
    // A conversation moved to another mailbox marks itself.
    h.db.run(`UPDATE conversation SET sort = 'spam' WHERE id = ?1`, [
      (message as { conversation_id: string }).conversation_id,
    ])
    expect(marked(h)).toBe(1)
  })

  test('a message that moves from one conversation to another marks both', async () => {
    const h = await world()
    h.inbox.listQueueFacts()
    const [one, two] = rows<{ id: string; conversation_id: string }>(
      h,
      `SELECT min(id) AS id, conversation_id FROM message WHERE conversation_id IS NOT NULL GROUP BY conversation_id LIMIT 2`,
    )
    h.db.run(`UPDATE message SET conversation_id = ?1 WHERE id = ?2`, [
      (two as { conversation_id: string }).conversation_id,
      (one as { id: string }).id,
    ])
    expect(
      rows<{ conversation_id: string }>(h, `SELECT conversation_id FROM summary_dirty ORDER BY 1`)
        .map((r) => r.conversation_id)
        .sort(),
    ).toEqual(
      [
        (one as { conversation_id: string }).conversation_id,
        (two as { conversation_id: string }).conversation_id,
      ].sort(),
    )
    sameAsTheOldFold(h)
  })

  test('`check` finds a summary that is wrong, one that is missing, one of a conversation that is gone, a party, a part, a reference, a total and a mailbox counter that are wrong, and puts each right', async () => {
    const h = await world()
    leaveOutOfOracle(h.db)
    h.inbox.listQueueFacts()
    h.inbox.spaceRowCounts([], { mailboxIds: null, unfiled: true })
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
    })
    const [a, b, c, d] = rows<{ conversation_id: string }>(
      h,
      `SELECT conversation_id FROM conversation_summary ORDER BY seq LIMIT 4`,
    ).map((r) => r.conversation_id)
    // Written behind the triggers' back (they mark by the tables they watch; these are the summary's own).
    h.db.run(`UPDATE conversation_summary SET unread = 1 - unread WHERE conversation_id = ?1`, [a as string])
    h.db.run(`DELETE FROM conversation_summary WHERE conversation_id = ?1`, [b as string])
    h.db.run(`CREATE TEMP TABLE copy AS SELECT * FROM conversation_summary WHERE conversation_id = '${a}'`)
    h.db.run(`UPDATE copy SET conversation_id = 'gone', seq = 99999`)
    h.db.run(`INSERT INTO conversation_summary SELECT * FROM copy`)
    h.db.run(`UPDATE conversation_party SET touched_at = 'x' WHERE conversation_id = ?1`, [c as string])
    h.db.run(`DELETE FROM menu_part WHERE conversation_id = ?1`, [d as string])
    expect(rows<{ n: number }>(h, `SELECT count(*) AS n FROM summary_dirty`)[0]?.n).toBe(0)
    const found = h.inbox.checkSummary({ repair: false })
    expect(found).toMatchObject({ missing: 1, extra: 1 })
    expect(found.stale).toBeGreaterThanOrEqual(3)
    expect(found.totals).toBeGreaterThan(0)
    // Looking changed nothing; repairing does.
    expect(h.inbox.checkSummary({ repair: false })).toEqual(found)
    h.inbox.checkSummary()
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
    })
    sameAsTheOldFold(h)
    sameAsTheOldSql(h)
    // The totals and the mailbox counters, wrong on their own, are found and put right.
    h.db.run(`UPDATE menu_total SET rows = rows + 1 WHERE dim = 'v:inbox'`)
    h.db.run(`UPDATE menu_ref SET n = n + 1 WHERE (row_key, dim) = (SELECT row_key, dim FROM menu_ref LIMIT 1)`)
    h.db.run(`UPDATE menu_total SET rows = rows + 5 WHERE dim LIKE 'msgs:%'`)
    const wrong = h.inbox.checkSummary({ repair: false })
    expect(wrong.totals).toBeGreaterThan(0)
    expect(wrong.holds).toBeGreaterThan(0)
    h.inbox.checkSummary()
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({ totals: 0, holds: 0 })
  })

  test('a repair that finds nothing writes nothing, and the daily check of a sound store is all zeros', async () => {
    const h = await world()
    h.inbox.listQueueFacts()
    const before = rows<{ n: number }>(h, `SELECT n FROM summary_clock`)[0]?.n
    expect(h.inbox.checkSummary()).toMatchObject({ missing: 0, stale: 0, extra: 0, totals: 0, holds: 0, facts: 0 })
    expect(rows<{ n: number }>(h, `SELECT n FROM summary_clock`)[0]?.n).toBe(before as number)
  })

  test('a store migrated with mail in it is built in steps: the migration makes nothing, the reads answer from the messages meanwhile, and the end is the summary the messages say', async () => {
    const h = await world()
    h.inbox.listQueueFacts()
    h.inbox.spaceRowCounts(TEAM, EVERYONE)
    const want = h.inbox.foldEveryConversation().map((e) => e.fact)
    const menu = h.inbox.spaceRowCounts(TEAM, EVERYONE)
    // Put the store back as it was before migration 24: none of what it made is there, and the store says it is one migration behind.
    for (const t of rows<{ name: string }>(h, `SELECT name FROM sqlite_master WHERE type = 'trigger'`))
      h.db.run(`DROP TRIGGER "${t.name}"`)
    // (migration 25's table and migrations 27's and 28's too: the store is put back to 24, and migrations 24 to 28 are made again)
    h.db.run(`DROP INDEX "identity_domain_idx"`)
    for (const table of [
      'lead_count',
      'message_search_vocab',
      'person_search_vocab',
      'message_search',
      'person_search',
      'mailbox_state',
      'conversation_summary',
      'conversation_party',
      'menu_part',
      'menu_ref',
      'menu_total',
      'summary_dirty',
      'summary_people_dirty',
      'summary_meta',
      'summary_clock',
    ])
      h.db.run(`DROP TABLE "${table}"`)
    h.db.run(`UPDATE inbox_meta SET applied = ${BEFORE_SUMMARY}`)
    expect(migrate(sqlOver(h.db))).toBe(INBOX_VERSION)
    madeAgain(h)
    // The migration made nothing: no mark, no summary, no count; one row says the build is to be done.
    expect(rows(h, `SELECT 1 FROM summary_dirty`)).toHaveLength(0)
    expect(rows(h, `SELECT 1 FROM conversation_summary`)).toHaveLength(0)
    expect(rows(h, `SELECT 1 FROM menu_total`)).toHaveLength(0)
    // (and the one that says the text index is to be built: migration 27 owes it for a store with mail)
    expect(rows<{ key: string }>(h, `SELECT key FROM summary_meta`)).toEqual([
      { key: 'backfill' },
      { key: 'search_build' },
    ])
    expect(h.inbox.summaryBuilding()).toBe(true)
    // Meanwhile every read answers from the messages, and equals the fold.
    expect(h.inbox.listQueueFacts()).toEqual(want)
    expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
    // A few conversations at a time: the build is under way after each step, reads stay equal to the fold, and a step never makes more than it was given.
    let steps = 0
    for (;;) {
      const before = rows(h, `SELECT 1 FROM conversation_summary`).length
      const more = h.inbox.backfillSummary(5)
      steps += 1
      expect(rows(h, `SELECT 1 FROM conversation_summary`).length - before).toBeLessThanOrEqual(5)
      expect(h.inbox.listQueueFacts()).toEqual(want)
      expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
      if (!more) break
      expect(h.inbox.summaryBuilding()).toBe(true)
    }
    expect(steps).toBeGreaterThan(2)
    expect(h.inbox.summaryBuilding()).toBe(false)
    expect(rows(h, `SELECT 1 FROM summary_dirty`)).toHaveLength(0)
    expect(h.inbox.listQueueFacts()).toEqual(want)
    expect(h.inbox.spaceRowCounts(TEAM, EVERYONE)).toEqual(menu)
    sameAsTheOldSql(h)
    expect(h.inbox.checkSummary({ repair: false })).toMatchObject({
      missing: 0,
      stale: 0,
      extra: 0,
      totals: 0,
      holds: 0,
      facts: 0,
      menu: 0,
    })
  })

  test('every trigger of the summary exists at the head version, so a later migration that makes a table again and drops them is found', async () => {
    const h = harness({}, { readsSummary: true })
    // (migration 27's triggers keep the text index, and migration 28's the lead counts, not the summary: test/search-index.test.ts and test/leads.test.ts hold them)
    const have = rows<{ name: string }>(h, `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)
      .map((r) => r.name)
      .filter((name) => !name.includes('_search_') && !name.startsWith('lead_count_'))
    // (and the three of migration 25, on `mailbox`: what `changedSince` tells of a Gmail account's state)
    expect(have).toEqual(
      [...HEAD_TRIGGERS, 'mailbox_state_insert', 'mailbox_state_update', 'mailbox_state_delete'].sort(),
    )
    // And each is on the table it is for: the one that marks a conversation when a message is stored, and the one that counts a mailbox's messages.
    const on = Object.fromEntries(
      rows<{ name: string; tbl_name: string }>(
        h,
        `SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'`,
      ).map((r) => [r.name, r.tbl_name]),
    )
    expect(on.message_summary_insert).toBe('message')
    expect(on.message_hold_insert).toBe('message')
    expect(on.participant_summary_delete).toBe('participant')
    expect(on.contact_count_delete).toBe('contact')
  })
})

const EVERYONE = { mailboxIds: null, unfiled: true } as MailScope
/** The team as the menu is given it: each teammate's company and sign-in address (the install's, Northfield's). */
const TEAM = [
  ['tessa@northfield.example', 'tessa.m@gmail.example'],
  ['sam@northfield.example', 'sam@northfield.example'],
]
const HEAD_TRIGGERS = SUMMARY_TRIGGERS.filter((t) => !t.startsWith('mailbox_state'))

/** The reference the list is held to: every conversation's fact, the filters of the scope, the order of the list, the cut. */
function reference(
  h: H,
  scope: { mail?: MailScope; unread?: boolean; closed?: boolean; bulk?: boolean; drafts?: boolean; mailbox?: string },
): string[] {
  const facts = h.inbox.foldEveryConversation().map((e) => e.fact)
  const kept = facts.filter((f) => {
    if (scope.mailbox !== undefined && f.mailbox?.id !== scope.mailbox) return false
    if (scope.unread === true && !f.unread) return false
    if (scope.drafts === true) return f.drafts > 0
    if (!f.open) return scope.closed === true
    return isBulk(f) ? scope.bulk === true : true
  })
  return kept.map((f) => f.id)
}

describe('the list streams from the summary and answers what the fold of every conversation did', () => {
  test('every filter, over more conversations than one block holds, to the end of the list and a screen at a time', async () => {
    const h = harness({}, { ai: null, readsSummary: true })
    const g = h.google.mailbox
    const COUNT = 560
    for (let i = 0; i < COUNT; i++)
      g.add({
        id: `g${i}`,
        threadId: `t${i}`,
        from: i % 7 === 0 ? 'Shop News <news@shop.example>' : `Person ${i} <p${i}@example.com>`,
        subject: `Matter ${i}`,
        at: T - i * 60_000,
        labels: i % 11 === 0 ? [] : ['INBOX', ...(i % 3 === 0 ? ['UNREAD'] : [])],
        headers: i % 7 === 0 ? { 'List-Unsubscribe': '<mailto:out@shop.example>' } : {},
      })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    const everyone = { mailboxIds: null, unfiled: true } as MailScope
    const gmail = rows<{ id: string }>(h, `SELECT id FROM mailbox WHERE kind = 'gmail'`)[0]?.id as string
    const scopes = [
      {},
      { unread: true },
      { closed: true },
      { bulk: true },
      { bulk: true, closed: true },
      { drafts: true },
      { mailbox: gmail },
      { mailbox: gmail, unread: true },
    ]
    for (const scope of scopes) {
      const want = reference(h, scope)
      // To the end of the list: read down screen after screen with the floor, each page whole and after the last no more.
      const got: string[] = []
      let floor: string | null = null
      for (let page = 0; page < 20; page++) {
        const reach = floor === null ? {} : { through: readPlace(floor), older: true }
        const answer = h.inbox.spaceConversations({ mail: everyone, ...scope, reach, team: [] } as never)
        // Read down with the floor, the answer holds everything from the top to one more screen below it.
        got.splice(0, got.length, ...answer.conversations.map((c) => c.id))
        floor = answer.floor
        if (!answer.more) break
      }
      expect({ scope, got: got.length }).toEqual({ scope, got: want.length })
      expect({ scope, ids: got }).toEqual({ scope, ids: want })
    }
  })
})

describe('the list, the counts and the menu do not read the messages', () => {
  type Ran = { query: string; bindings: unknown[] }
  const tap = (h: H) => {
    const ports = (h.inbox as unknown as { ports: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).ports
    const real = ports.sql
    const ran: Ran[] = []
    const rowsReturned = { n: 0 }
    ports.sql = {
      exec: (query: string, ...bindings: unknown[]) => {
        ran.push({ query, bindings })
        const cursor = real.exec(query, ...bindings) as { toArray: () => unknown[] }
        return {
          ...cursor,
          toArray: () => {
            const r = cursor.toArray()
            rowsReturned.n += r.length
            return r
          },
        }
      },
    }
    return { ran, rowsReturned }
  }
  const plans = (h: H, ran: Ran[]) =>
    ran
      .filter((r) => /^\s*(SELECT|WITH)/i.test(r.query))
      .flatMap((r) =>
        (h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]).map(
          (p) => `${r.query.replace(/\s+/g, ' ').trim().slice(0, 70)} => ${p.detail}`,
        ),
      )
  const scansOfMessages = (lines: string[]) =>
    lines.filter((l) => /\bSCAN (message|m|l|a|o|d)\b/.test(l.split(' => ')[1] ?? ''))

  /** `conversations` conversations of `perConversation` messages each, all the same person's, so only the number of messages differs between worlds. */
  async function worldOf(conversations: number, perConversation: number) {
    const h = harness({}, { ai: null, readsSummary: true })
    for (let i = 0; i < conversations; i++)
      for (let k = 0; k < perConversation; k++)
        h.google.mailbox.add({
          id: `g${i}-${k}`,
          threadId: `t${i}`,
          from: `Person ${i} <p${i}@example.com>`,
          subject: `Matter ${i}`,
          at: T - i * 60_000 + k * 1000,
          labels: ['INBOX', 'UNREAD'],
        })
    expect((await h.connect()).ok).toBe(true)
    await h.drain()
    h.inbox.listQueueFacts()
    return h
  }
  const everyone = { mailboxIds: null, unfiled: true } as MailScope

  test('no plan of the list, the counts or the fold scans `message`', async () => {
    const h = await world()
    for (const read of [
      () => h.inbox.spaceConversations({ mail: everyone, team: [] } as never),
      () => h.inbox.spaceConversations({ mail: everyone, unread: true, team: [] } as never),
      () => h.inbox.spaceRowCounts([], everyone),
      () => h.inbox.listQueueFacts(),
    ]) {
      // The first read after a write settles, which reads the messages of what changed; the reads that follow do not.
      h.inbox.listQueueFacts()
      h.tick(20_000)
      const { ran } = tap(h)
      read()
      expect(scansOfMessages(plans(h, ran))).toEqual([])
    }
  })

  test('the rows a list, the counts and the menu read do not grow with the messages of a conversation', async () => {
    const few = await worldOf(60, 1)
    const many = await worldOf(60, 6)
    const cost = (h: H, read: () => unknown): number => {
      h.tick(20_000)
      h.inbox.listQueueFacts()
      const { rowsReturned, ran } = tap(h)
      read()
      expect(ran.length).toBeGreaterThan(0)
      return rowsReturned.n
    }
    const reads: [string, (h: H) => () => unknown][] = [
      ['the list', (h) => () => h.inbox.spaceConversations({ mail: everyone, team: [] } as never)],
      ['the unread list', (h) => () => h.inbox.spaceConversations({ mail: everyone, unread: true, team: [] } as never)],
      ['the counts', (h) => () => h.inbox.spaceRowCounts([], everyone)],
    ]
    for (const [name, make] of reads) {
      const a = cost(few, make(few))
      const b = cost(many, make(many))
      // Six times the messages, the same rows: what a read costs is what it shows, and not what is stored behind it.
      expect({ name, rows: b }).toEqual({ name, rows: a })
    }
  })

  test('a list stops at the screen it shows: a store of many more conversations reads the same rows for its first screen', async () => {
    const small = await worldOf(260, 1)
    const large = await worldOf(900, 1)
    const cost = (h: H): number => {
      h.tick(20_000)
      h.inbox.listQueueFacts()
      const { rowsReturned } = tap(h)
      h.inbox.spaceConversations({ mail: everyone, team: [] } as never)
      return rowsReturned.n
    }
    // The first screen reads one block of the summary and what it shows, and not the conversations behind it.
    expect(cost(large)).toBe(cost(small))
  })
})
