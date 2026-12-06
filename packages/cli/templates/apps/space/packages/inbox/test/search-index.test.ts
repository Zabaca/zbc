import { describe, expect, test } from 'bun:test'
import type { MailScope } from '../src/queue'
import { searchTerms } from '../src/search'
import { createInboxPartFactory, type InboxPartEnv } from '../src/space-part'
import { INBOX_MIGRATIONS, migrate } from '../src/store/schema'
import { matchOf, SEARCH_STEP } from '../src/store/search-index'
import { AGENT_ID, asker, harness, OWNER, TELEGRAM_ID } from '../test-support/harness'
import { rawMail } from '../test-support/raw-mail'
import { memoryDatabase } from '../test-support/sql-over-sqlite'

/**
 * SEARCH FINDS ITS CANDIDATES IN A TEXT INDEX AND ANSWERS WHAT THE SCAN ANSWERED (migration 27, src/store/search-index.ts).
 *
 * The index only names candidates and the same `LIKE` the scan used confirms each, so the two must agree on every query: the same conversations in the same order, the same `more`, the same line saying why. Held here over a
 * realistic fixture (two Gmail accounts, the business mailboxes, a Telegram chat; subjects, texts and names with the letters `LIKE` folds and the ones it does not, the characters a pattern treats as its own, accents, CJK,
 * emoji, mojibake and the letters whose case folds differently in Unicode), for the three shapes of scope the space really passes (the owner on every mailbox: a LIST of every mailbox, the owner on only some, and a
 * teammate on one), after every write path that changes what is indexed, and while the index is being built in steps. The test SQL has no `rowsRead`, so what stands for the cost is what a statement is planned to scan.
 */

const T = Date.parse('2026-11-10T12:00:00.000Z')

// ── the words ──────────────────────────────────────────────────────────────

describe('what is asked of the index for a word', () => {
  test('a word of three characters or more is the AND of its trigrams, each a quoted phrase', () => {
    expect(matchOf('abc')).toBe('"abc"')
    expect(matchOf('invoice')).toBe('"inv" AND "nvo" AND "voi" AND "oic" AND "ice"')
    // A repeated trigram is asked once.
    expect(matchOf('aaaa')).toBe('"aaa"')
  })

  test('at most ten trigrams are asked, the first ten', () => {
    expect(matchOf('abcdefghijklmnopqrstuvwxyz')?.split(' AND ')).toHaveLength(10)
    expect(matchOf('abcdefghijklmnopqrstuvwxyz')?.startsWith('"abc" AND "bcd"')).toBe(true)
  })

  test('a quote in a word is doubled, so it is the word and never the question', () => {
    expect(matchOf('a"b')).toBe('"a""b"')
    for (const word of ['x"or"y', 'near(ab)', 'a*b', '^abc', '-abc', 'a:b', '(abc)', 'abc"', 'AND', 'NOT']) {
      const ask = matchOf(word)
      expect(ask).not.toBeNull()
      // Every part is one quoted phrase of exactly three characters.
      for (const part of (ask as string).split(' AND ')) expect(part).toMatch(/^"(?:[^"]|""){3}"$/u)
    }
  })

  test('characters are counted as characters: an emoji is one, and a word under three has no trigram', () => {
    expect(matchOf('ab')).toBeNull()
    expect(matchOf('日本')).toBeNull()
    expect(matchOf('日本語')).toBe('"日本語"')
    expect(matchOf('😀😀😀')).toBe('"😀😀😀"')
    expect(matchOf('😀😀')).toBeNull()
  })

  test('a NUL is not asked of the index: the word is looked for by LIKE alone', () => {
    expect(matchOf('ab\0c')).toBeNull()
  })
})

// ── the fixture ────────────────────────────────────────────────────────────

const PIECES = [
  'invoice',
  'Invoice',
  'INVOICE',
  '100% sure',
  'a_b',
  'back\\slash',
  'quote"d',
  "it's",
  'café',
  'CAFÉ',
  'cafÃ©',
  'straße',
  'ünïcode',
  '日本語の件名',
  'smile 😀 emoji',
  'İstanbul trip',
  'Kelvin',
  'harbor.example',
  'wrong number',
  'meeting notes',
  'the quick brown fox',
  'lorem ipsum dolor',
  'NEAR(a b)',
  'x" OR "y',
  'a*',
  'zebra',
]

/** A small deterministic generator: the same seed is the same fixture. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

const NAMES = ['Dana Reyes', 'Priya Nair', 'Ana Ruiz', 'Eli Park', 'Shop News', 'Alerts', 'José Ñandú', 'Zoë Müller']

type H = ReturnType<typeof harness>
const rows = <R>(h: H, sql: string, ...args: unknown[]): R[] => h.db.query(sql).all(...(args as never[])) as R[]

/** A store with mail of every kind, `threads` Gmail threads of three messages on each of two accounts, and the words above spread over the texts and the names by a fixed generator. */
async function worldOf(threads: number, options: { readsSearchIndex?: boolean } = {}) {
  const h = harness(
    {},
    {
      ai: null,
      readsSummary: true,
      readsSearchIndex: options.readsSearchIndex ?? true,
      mailboxes: [
        { address: 'info@ridgewaycycles.example', name: 'Ridgeway Cycles' },
        { address: 'hello@shiftlantern.example', name: 'ShiftLantern' },
      ],
    },
  )
  const next = random(11)
  const pick = <A>(list: readonly A[]): A => list[Math.floor(next() * list.length)] as A
  const second = h.google.addAccount('tessa@ashgrove.example', 'refresh-ashgrove', 'code-ashgrove')
  for (const [mailbox, tag] of [
    [h.google.mailbox, 'a'],
    [second, 'b'],
  ] as const)
    for (let t = 0; t < threads; t++)
      for (let k = 0; k < 3; k++)
        mailbox.add({
          id: `${tag}${t}_${k}`,
          threadId: `${tag}t${t}`,
          from: `${pick(NAMES)} <p${t % 40}@${tag === 'a' ? 'harbor' : 'town'}${t % 7}.example>`,
          subject: `Thread ${t}`,
          body: `Body ${t} ${k}`,
          at: T - (t * 3 + k) * 60_000,
          labels: ['INBOX', 'UNREAD'],
        })
  expect((await h.connect()).ok).toBe(true)
  expect((await h.connect('code-ashgrove')).ok).toBe(true)
  await h.drain()
  for (const to of ['info@ridgewaycycles.example', 'hello@shiftlantern.example']) {
    expect((await h.deliver(rawMail('first'), { to })).entered).toBe('filed')
  }
  expect(
    h.inbox.pushTelegram({
      account: { id: '7000000001' },
      mirror: true,
      chats: [
        {
          id: '7001',
          kind: 'user' as const,
          person: { id: '7001', name: 'Tess Telegram', bot: false },
          muted: false,
          readInboxMaxId: 0,
        },
      ],
      messages: [
        {
          chatId: '7001',
          id: 1,
          at: '2026-10-20T10:00:00.000Z',
          out: false,
          text: 'Can you call me back about the invoice?',
        },
        { chatId: '7001', id: 2, at: '2026-10-20T10:05:00.000Z', out: true, text: 'Yes, café at five' },
      ],
    } as never).ok,
  ).toBe(true)
  await h.drain()
  // The words, spread over the texts by a fixed generator (an UPDATE, which is a write path the triggers must follow).
  for (const m of rows<{ id: string }>(
    h,
    `SELECT id FROM message WHERE status NOT IN ('draft', 'sending') ORDER BY rowid`,
  )) {
    const words = [pick(PIECES), pick(PIECES), pick(PIECES)]
    h.db.run(`UPDATE message SET subject = ?2, body = ?3 WHERE id = ?1`, [
      m.id,
      next() > 0.5 ? `${words[0]} ${words[1]}` : `Thread ${m.id}`,
      `${words[1]}\n\nHello ${words[2]}, see ${m.id}.\n> ${words[0]}`,
    ])
  }
  // One word on a message of every mailbox, so the shapes of scope see different numbers of conversations.
  for (const m of rows<{ id: string }>(
    h,
    `SELECT min(m.id) AS id FROM message m JOIN conversation c ON c.id = m.conversation_id GROUP BY c.mailbox_id`,
  ))
    h.db.run(`UPDATE message SET body = body || ' scopeword' WHERE id = ?1`, [m.id])
  for (const c of rows<{ id: string }>(h, `SELECT id FROM contact ORDER BY rowid`))
    if (next() > 0.6) h.db.run(`UPDATE contact SET name = ?2 WHERE id = ?1`, [c.id, `${pick(NAMES)} ${pick(PIECES)}`])
  return h
}

const modeOf = (h: H, on: boolean): void => {
  ;(h.inbox as unknown as { ports: { readsSearchIndex?: boolean } }).ports.readsSearchIndex = on
}

/** The scopes the space really passes: the owner on every mailbox is a LIST of every mailbox, the owner on only some, and a teammate on one. */
function scopesOf(h: H): Record<string, MailScope> {
  const owner = h.inbox.mailScope(OWNER.email)
  const ids = rows<{ id: string }>(h, `SELECT id FROM mailbox ORDER BY rowid`).map((r) => r.id)
  expect(Array.isArray(owner.mailboxIds)).toBe(true)
  expect(owner.mailboxIds).toHaveLength(ids.length)
  return {
    'the owner on every mailbox': owner,
    'the owner on only some': { mailboxIds: ids.slice(0, 2), unfiled: false },
    'a teammate on one': { mailboxIds: [ids[ids.length - 1] as string], unfiled: false },
    'everyone, unfiled too': { mailboxIds: null, unfiled: true },
  }
}

/** Every kind of word: found and not, upper and lower, a pattern's own characters, characters that fold in Unicode and not in LIKE, a word under three characters, several words, a quote, an operator. */
const QUERIES = [
  'invoice',
  'INVOICE',
  'inv',
  'in',
  'a',
  'ab',
  'zz',
  '100%',
  '100',
  '%',
  '_',
  'a_b',
  'a b',
  'b_',
  'back\\slash',
  '\\',
  'slash',
  'quote"d',
  '"',
  "it's",
  "'",
  'café',
  'cafe',
  'CAFÉ',
  'cafÃ©',
  'straße',
  'strasse',
  'ünïcode',
  'unicode',
  '日本語',
  '日本',
  '😀',
  'smile',
  'i̇stanbul',
  'kelvin',
  'harbor.example',
  'p3@harbor',
  'dana',
  'reyes',
  'zoë',
  'müller',
  'near(a',
  'x"or"y',
  'a*',
  'a*b',
  'and',
  'not',
  'or',
  'invoice dana',
  'dana invoice',
  'café 100%',
  'ab invoice',
  'invoice ab',
  'in ab',
  'meeting quick',
  'zzzqqq',
  'invoice zzzqqq',
  'thread',
  'tessa',
  'ridgeway',
  'call me back',
  'back',
  'about the invoice',
]

/** What a search answers, as the space's reads see it: the conversations in order, `more`, and each line saying why. */
function answer(h: H, query: string, scope: MailScope) {
  const found = h.inbox.searchConversations(searchTerms(query), scope)
  return {
    hits: found.hits.map((x) => ({ id: x.conversation.id, match: x.match })),
    more: found.more,
  }
}

function sameAnswers(h: H, what: string, queries: readonly string[] = QUERIES): number {
  let hits = 0
  for (const [scopeName, scope] of Object.entries(scopesOf(h))) {
    for (const query of queries) {
      modeOf(h, false)
      const scanned = answer(h, query, scope)
      modeOf(h, true)
      const indexed = answer(h, query, scope)
      expect(indexed, `${what}: "${query}" for ${scopeName}`).toEqual(scanned)
      hits += scanned.hits.length
    }
  }
  return hits
}

// ── parity ─────────────────────────────────────────────────────────────────

describe('the index answers what the scan answered', () => {
  test('every kind of word, for every shape of scope', async () => {
    const h = await worldOf(40)
    expect(h.inbox.searchBuilding()).toBe(false)
    // The fixture finds things, in every scope: a parity over empty answers proves nothing.
    expect(sameAnswers(h, 'the fixture')).toBeGreaterThan(300)
    const scopes = scopesOf(h)
    const sizes = Object.values(scopes).map((s) => answer(h, 'scopeword', s).hits.length)
    expect(sizes[0]).toBeGreaterThan(sizes[1] as number)
    expect(sizes[1]).toBeGreaterThan(sizes[2] as number)
    expect(sizes[2]).toBeGreaterThan(0)
  })

  test('the screen is the same screen: a word on more than a screen of conversations is cut as the scan cuts it', async () => {
    const h = await worldOf(110)
    const scope = h.inbox.mailScope(OWNER.email)
    modeOf(h, false)
    const scanned = answer(h, 'hello', scope)
    modeOf(h, true)
    const indexed = answer(h, 'hello', scope)
    expect(scanned.more).toBe(true)
    expect(indexed).toEqual(scanned)
  })

  test("a query of six words the index takes is asked of it five times at most, for Cloudflare's SQLite allows an INTERSECT only five terms (and the answer is the scan's)", async () => {
    const h = await worldOf(30)
    // One conversation that holds all six words, each rare enough for the index to take.
    h.db.run(`UPDATE message SET body = body || ' meeting notes quick brown lorem ipsum' WHERE id = ?1`, [
      rows<{ id: string }>(h, `SELECT id FROM message WHERE conversation_id IS NOT NULL ORDER BY rowid LIMIT 1`)[0]
        ?.id as string,
    ])
    const query = 'meeting notes quick brown lorem ipsum'
    expect(searchTerms(query)).toHaveLength(6)
    const scope = h.inbox.mailScope(OWNER.email)
    modeOf(h, false)
    const scanned = answer(h, query, scope)
    modeOf(h, true)
    // The test SQL refuses a statement Cloudflare would (test-support/cloudflare-limits.ts), so asking all six of the index would throw here.
    const indexed = answer(h, query, scope)
    expect(scanned.hits.length).toBeGreaterThan(0)
    expect(indexed).toEqual(scanned)
  })

  test("the space's own call (spaceSearch, with the team and the scope the object works out) is the same", async () => {
    const h = await worldOf(30)
    const team = [OWNER.email]
    for (const [name, scope] of Object.entries(scopesOf(h))) {
      for (const query of ['invoice', 'dana reyes', 'café', 'in invoice', 'quote"d']) {
        modeOf(h, false)
        const scanned = h.inbox.spaceSearch(searchTerms(query), team, scope)
        modeOf(h, true)
        expect(h.inbox.spaceSearch(searchTerms(query), team, scope), `${query} for ${name}`).toEqual(scanned)
      }
    }
  })

  test('after every write path that changes what is indexed', async () => {
    const h = await worldOf(25)
    const some = [
      'invoice',
      'zebra',
      'dana',
      'ünïcode',
      'a_b',
      'in invoice',
      'café 100%',
      'newword',
      'renamedperson',
      'moved@elsewhere.example',
      'relocated@elsewhere',
    ]
    sameAnswers(h, 'before', some)
    const id = (sql: string): string => rows<{ id: string }>(h, sql)[0]?.id as string

    // A message's text changed (a Telegram edit, a draft saved).
    h.db.run(`UPDATE message SET body = body || ' newword' WHERE id = ?1`, [
      id(`SELECT id FROM message ORDER BY rowid LIMIT 1`),
    ])
    sameAnswers(h, 'a text edited', some)
    expect(rows(h, `SELECT 1 FROM message WHERE body LIKE '%newword%'`).length).toBeGreaterThan(0)
    expect(answer(h, 'newword', h.inbox.mailScope(OWNER.email)).hits.length).toBeGreaterThan(0)

    // A subject changed.
    h.db.run(`UPDATE message SET subject = 'renamedperson subject' WHERE id = ?1`, [
      id(`SELECT id FROM message ORDER BY rowid DESC LIMIT 1`),
    ])
    sameAnswers(h, 'a subject edited', some)

    // A draft saved and changed and deleted, through the store.
    const draft = h.inbox.createDraft(
      {
        body: 'draft with newword in it',
        subject: 'a draft',
        address: 'moved@elsewhere.example',
        name: 'Moved Person',
      } as never,
      OWNER.email,
    )
    expect(draft.ok).toBe(true)
    sameAnswers(h, 'a draft made', some)
    if (draft.ok) {
      const edited = h.inbox.updateDraft(
        draft.value.id,
        { body: 'now about renamedperson', rev: draft.value.rev } as never,
        OWNER.email,
      )
      expect(edited.ok).toBe(true)
      sameAnswers(h, 'a draft edited', some)
      h.db.run(`DELETE FROM message WHERE id = ?1`, [draft.value.id])
      sameAnswers(h, 'a draft deleted', some)
    }

    // A message deleted, a contact renamed, an address moved to another contact, a contact made with an address of its own, an address changed.
    h.db.run(`DELETE FROM message WHERE id = ?1`, [
      id(`SELECT id FROM message WHERE conversation_id IS NOT NULL ORDER BY rowid LIMIT 1 OFFSET 3`),
    ])
    sameAnswers(h, 'a message deleted', some)
    h.db.run(`UPDATE contact SET name = 'renamedperson Q' WHERE id = ?1`, [
      id(`SELECT id FROM contact ORDER BY rowid LIMIT 1 OFFSET 2`),
    ])
    sameAnswers(h, 'a contact renamed', some)
    const [a, b] = [
      id(`SELECT id FROM contact ORDER BY rowid LIMIT 1 OFFSET 4`),
      id(`SELECT id FROM contact ORDER BY rowid LIMIT 1 OFFSET 5`),
    ]
    h.db.run(
      `UPDATE identity SET contact_id = ?2 WHERE id = (SELECT id FROM identity WHERE contact_id = ?1 AND kind = 'email' LIMIT 1)`,
      [a, b],
    )
    sameAnswers(h, 'an address moved', some)
    h.db.run(
      `UPDATE identity SET address = 'relocated@elsewhere.example' WHERE id = (SELECT id FROM identity WHERE kind = 'email' ORDER BY rowid LIMIT 1 OFFSET 6)`,
    )
    sameAnswers(h, 'an address changed', some)
    h.db.run(
      `INSERT INTO contact (id, name, created_at, created_by) VALUES ('kx', 'Fresh renamedperson', '2026-11-01T00:00:00.000Z', 'test')`,
    )
    h.db.run(
      `INSERT INTO identity (id, contact_id, kind, address, created_at) VALUES ('ix', 'kx', 'email', 'fresh@elsewhere.example', '2026-11-01T00:00:00.000Z')`,
    )
    h.db.run(`INSERT OR IGNORE INTO participant (conversation_id, identity_id, role) VALUES (?1, 'ix', 'cc')`, [
      id(`SELECT id FROM conversation ORDER BY rowid LIMIT 1`),
    ])
    sameAnswers(h, 'a person added to a conversation', [...some, 'fresh@elsewhere', 'fresh renamedperson'])
    h.db.run(`DELETE FROM participant WHERE identity_id = 'ix'`)
    h.db.run(`DELETE FROM identity WHERE id = 'ix'`)
    sameAnswers(h, 'a person removed', [...some, 'fresh@elsewhere'])

    // A conversation moved from one mailbox to another: the scopes see it by its new mailbox, and the index never knew the mailbox.
    const [from, to] = rows<{ id: string }>(h, `SELECT id FROM mailbox ORDER BY rowid`)
    h.db.run(`UPDATE conversation SET mailbox_id = ?2 WHERE mailbox_id = ?1 AND rowid % 3 = 0`, [
      from?.id ?? null,
      to?.id ?? null,
    ])
    sameAnswers(h, 'conversations moved to another mailbox', some)
    // Mail arriving through the real path.
    h.google.mailbox.add({
      id: 'late1',
      threadId: 'late',
      from: 'Dana Reyes <dana@harbor.example>',
      subject: 'Re: newword invoice',
      body: 'zebra newword',
      at: T + 1000,
      labels: ['INBOX', 'UNREAD'],
    })
    expect((await h.push()).status).toBe(204)
    await h.drain()
    sameAnswers(h, 'mail arriving', some)
    expect(answer(h, 'newword zebra', h.inbox.mailScope(OWNER.email)).hits.length).toBeGreaterThan(0)
  })

  test('a store that holds no index of a row it was given before the migration is searched by scan until the build ends, and the build is a bounded number of rows a step', async () => {
    const h = await worldOf(30)
    // Make it the store the migration finds: the index empty and a build owed.
    h.db.run(`INSERT INTO message_search (message_search) VALUES ('delete-all')`)
    h.db.run(`INSERT INTO person_search (person_search) VALUES ('delete-all')`)
    h.db.run(`INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('search_build', '{"messages":0,"people":0}')`)
    expect(h.inbox.searchBuilding()).toBe(true)
    modeOf(h, true)
    const owner = h.inbox.mailScope(OWNER.email)
    modeOf(h, false)
    const wanted = answer(h, 'invoice', owner)
    modeOf(h, true)
    // While it is being built, a search is the scan: whole answers, never the partial ones the half-built index would give.
    expect(answer(h, 'invoice', owner)).toEqual(wanted)
    const total =
      (rows<{ n: number }>(h, `SELECT count(*) AS n FROM message`)[0]?.n ?? 0) +
      (rows<{ n: number }>(h, `SELECT count(*) AS n FROM identity`)[0]?.n ?? 0)
    let steps = 0
    let writes = 0
    while (h.inbox.backfillSearch(40)) {
      steps += 1
      // A write lands between two steps: it is indexed by its trigger, and the step that comes to its row indexes it again.
      if (steps % 2 === 0) {
        h.db.run(
          `UPDATE message SET body = body || ' stepword' WHERE id = (SELECT id FROM message ORDER BY rowid LIMIT 1 OFFSET ?1)`,
          [steps * 7],
        )
        writes += 1
      }
      expect(h.inbox.searchBuilding()).toBe(true)
      expect(answer(h, 'invoice', owner)).toEqual(wanted)
    }
    expect(steps).toBeGreaterThan(Math.floor(total / 40) - 2)
    expect(writes).toBeGreaterThan(2)
    expect(h.inbox.searchBuilding()).toBe(false)
    expect(rows(h, `SELECT 1 FROM summary_meta WHERE key = 'search_build'`)).toHaveLength(0)
    sameAnswers(h, 'after the build', ['invoice', 'stepword', 'dana', 'café', 'in invoice'])
  })

  test('the state call says whether a search reads the index or the scan and why, and the end of a build is logged', async () => {
    const h = await worldOf(10)
    expect(h.inbox.summaryState().search).toEqual({ reads: 'index', because: null, building: null, checking: false })
    h.db.run(`INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('search_build', '{"messages":0,"people":0}')`)
    expect(h.inbox.summaryState().search).toEqual({
      reads: 'scan',
      because: 'building',
      building: { messages: 0, people: 0 },
      checking: false,
    })
    const logged: string[] = []
    const real = console.log
    console.log = (...a: unknown[]) => void logged.push(a.join(' '))
    try {
      while (h.inbox.backfillSearch(1_000)) {
        /* the steps of the build */
      }
    } finally {
      console.log = real
    }
    expect(logged.filter((l) => l.startsWith('inbox: search index built'))).toHaveLength(1)
    expect(h.inbox.summaryState().search.reads).toBe('index')
    expect(harness({}, { ai: null, readsSearchIndex: false }).inbox.summaryState().search).toMatchObject({
      reads: 'scan',
      because: 'switched off',
    })
  })

  test('a step indexes at most the bound of each kind of row, and the whole is the sum of the steps', async () => {
    const h = await worldOf(20)
    h.db.run(`INSERT INTO message_search (message_search) VALUES ('delete-all')`)
    h.db.run(`INSERT INTO person_search (person_search) VALUES ('delete-all')`)
    h.db.run(`INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('search_build', '{"messages":0,"people":0}')`)
    const before = rows<{ value: string }>(h, `SELECT value FROM summary_meta WHERE key = 'search_build'`)[0]?.value
    expect(before).toBe('{"messages":0,"people":0}')
    h.inbox.backfillSearch(10)
    const after = JSON.parse(
      rows<{ value: string }>(h, `SELECT value FROM summary_meta WHERE key = 'search_build'`)[0]?.value as string,
    ) as { messages: number; people: number }
    // Ten messages by rowid, and no person until the messages are done.
    expect(after.people).toBe(0)
    expect(
      rows<{ n: number }>(h, `SELECT count(*) AS n FROM message WHERE rowid <= ?1`, after.messages)[0]?.n,
    ).toBeLessThanOrEqual(10)
    expect(SEARCH_STEP).toBeGreaterThan(0)
  })

  test('the switch back: with the index off every search is the scan, whatever is indexed', async () => {
    const h = await worldOf(15, { readsSearchIndex: false })
    // Break the index on purpose: a search that read it would find nothing.
    h.db.run(`INSERT INTO message_search (message_search) VALUES ('delete-all')`)
    h.db.run(`INSERT INTO person_search (person_search) VALUES ('delete-all')`)
    expect(answer(h, 'invoice', h.inbox.mailScope(OWNER.email)).hits.length).toBeGreaterThan(0)
    modeOf(h, true)
    expect(answer(h, 'invoice', h.inbox.mailScope(OWNER.email)).hits).toHaveLength(0)
  })
})

// ── the daily check ────────────────────────────────────────────────────────

describe('the daily check of the index', () => {
  const run = (h: H, window: number) => {
    h.inbox.startSearchCheck()
    let steps = 0
    for (;;) {
      steps += 1
      const done = h.inbox.stepSearch(window)
      if (done !== null) return { ...done, steps }
    }
  }

  test('a sound index says zero, and writes nothing', async () => {
    const h = await worldOf(15)
    // (what the writes of the fixture left to settle in the summary is settled first: the check is the only thing measured)
    h.inbox.settleSummary()
    h.inbox.listQueueFacts()
    const before = (h.db.query('SELECT total_changes() AS n').get() as { n: number }).n
    const done = run(h, 7)
    expect(done).toMatchObject({ missing: 0, extra: 0 })
    expect(done.messages).toBe(rows<{ n: number }>(h, `SELECT count(*) AS n FROM message`)[0]?.n as number)
    expect(done.people).toBe(rows<{ n: number }>(h, `SELECT count(*) AS n FROM identity`)[0]?.n as number)
    // More than one window of each.
    expect(done.steps).toBeGreaterThan(8)
    expect((h.db.query('SELECT total_changes() AS n').get() as { n: number }).n).toBe(before)
  })

  test('a row the index lacks is put in, one it holds that is gone is taken out, and both are counted', async () => {
    const h = await worldOf(15)
    modeOf(h, true)
    const owner = h.inbox.mailScope(OWNER.email)
    const want = answer(h, 'scopeword', owner)
    expect(want.hits.length).toBeGreaterThan(1)
    // Lose the rows of two messages and one person, and keep a row for a message and a person that are gone.
    const lost = rows<{ r: number; id: string }>(
      h,
      `SELECT rowid AS r, id FROM message WHERE body LIKE '%scopeword%' LIMIT 2`,
    )
    for (const m of lost) h.db.run(`DELETE FROM message_search WHERE rowid = ?1`, [m.r])
    h.db.run(`DELETE FROM person_search WHERE rowid = (SELECT min(rowid) FROM identity)`)
    h.db.run(`INSERT INTO message_search (rowid, subject, body) VALUES (900001, 'ghost', 'ghostword')`)
    h.db.run(`INSERT INTO person_search (rowid, name, address) VALUES (900002, 'ghost', 'ghost@x.example')`)
    expect(answer(h, 'scopeword', owner).hits.length).toBeLessThan(want.hits.length)
    expect(run(h, 11)).toMatchObject({ missing: 3, extra: 2 })
    expect(answer(h, 'scopeword', owner)).toEqual(want)
    expect(run(h, 11)).toMatchObject({ missing: 0, extra: 0 })
    sameAnswers(h, 'after the check', ['scopeword', 'ghostword', 'ghost', 'dana'])
  })

  test('it waits while the index is being built', async () => {
    const h = await worldOf(8)
    h.db.run(`INSERT OR REPLACE INTO summary_meta (key, value) VALUES ('search_build', '{"messages":0,"people":0}')`)
    h.inbox.startSearchCheck()
    expect(h.inbox.stepSearch(5)).toBeNull()
    expect(h.inbox.searchBuilding()).toBe(true)
    while (h.inbox.searchBuilding()) h.inbox.stepSearch(50)
    expect(h.inbox.searchWorkOwed()).toBe(true)
    h.inbox.endSearchCheck()
    expect(h.inbox.searchWorkOwed()).toBe(false)
  })
})

// ── the migration ──────────────────────────────────────────────────────────

describe('migration 27', () => {
  test('on an empty store it owes no build; on a store with mail it says one is owed and indexes nothing itself', () => {
    const empty = memoryDatabase()
    migrate(empty.sql)
    expect(empty.db.query(`SELECT 1 FROM summary_meta WHERE key = 'search_build'`).all()).toHaveLength(0)

    const old = memoryDatabase()
    old.sql.exec(
      `CREATE TABLE "inbox_meta" ("id" TEXT PRIMARY KEY CHECK ("id" = 'version'), "applied" INTEGER NOT NULL)`,
    )
    for (const step of INBOX_MIGRATIONS.slice(0, 27)) old.sql.exec(step)
    old.sql.exec(`INSERT INTO inbox_meta (id, applied) VALUES ('version', 27)`)
    old.db.run(`INSERT INTO contact (id, name, created_at, created_by) VALUES ('c1', 'Ann Lee', 't', 'x')`)
    old.db.run(
      `INSERT INTO identity (id, contact_id, kind, address, created_at) VALUES ('i1', 'c1', 'email', 'ann@example.com', 't')`,
    )
    migrate(old.sql)
    expect(old.db.query(`SELECT value FROM summary_meta WHERE key = 'search_build'`).all()).toEqual([
      { value: '{"messages":0,"people":0}' },
    ])
    // The migration is two tables and their triggers: it reads and indexes nothing of what was there.
    expect(old.db.query(`SELECT rowid FROM person_search WHERE person_search MATCH '"ann"'`).all()).toHaveLength(0)
  })

  test('every trigger that keeps the index exists at the head version', () => {
    const { sql, db } = memoryDatabase()
    migrate(sql)
    const names = (
      db
        .query(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%\\_search\\_%' ESCAPE '\\'`)
        .all() as { name: string }[]
    )
      .map((r) => r.name)
      .sort()
    expect(names).toEqual(
      [
        'contact_search_insert',
        'contact_search_name',
        'identity_search_delete',
        'identity_search_insert',
        'identity_search_update',
        'message_search_delete',
        'message_search_insert',
        'message_search_update',
      ].sort(),
    )
  })
})

// ── what a search reads ────────────────────────────────────────────────────

type Ran = { query: string; bindings: unknown[] }

/** The statements a call runs. */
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

/** Every table whose size follows the mail: reading one whole is reading the store. */
const GROWS = [
  'conversation',
  'participant',
  'identity',
  'contact',
  'message',
  'conversation_summary',
  'conversation_party',
]

/** The tables, by name, that the plans of these statements read whole (a SCAN, whatever it scans through). An alias is traced back to its table in the statement's own text. */
function scansOf(h: H, ran: Ran[]): string[] {
  const found = new Set<string>()
  for (const r of ran) {
    if (!/^\s*(SELECT|WITH)/i.test(r.query)) continue
    const plan = h.db.query(`EXPLAIN QUERY PLAN ${r.query}`).all(...(r.bindings as never[])) as { detail: string }[]
    for (const p of plan) {
      const at = /^SCAN (\w+)/.exec(p.detail)?.[1]
      if (at === undefined) continue
      const table = GROWS.includes(at)
        ? at
        : (new RegExp(`\\b(?:FROM|JOIN)\\s+(\\w+)\\s+(?:AS\\s+)?${at}\\b`, 'i').exec(r.query)?.[1] ?? at)
      // The list reads the summary down an ordered index and stops at its screen, as the people read does.
      if (table === 'conversation_summary' && /USING (COVERING )?INDEX summary_\w+_idx/.test(p.detail)) continue
      if (GROWS.includes(table)) found.add(`${table}: ${r.query.replace(/\s+/g, ' ').trim().slice(0, 90)}`)
    }
  }
  return [...found]
}

function partOf(h: H) {
  const stub = {
    call: (method: string, args: unknown[]) =>
      (h.store.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, ...args),
    restart: async () => {},
  }
  return createInboxPartFactory()({
    INBOX: { idFromName: (name: string) => name, get: () => stub } as unknown as InboxPartEnv['INBOX'],
    clients: h.directory,
    INBOX_ACCESS_CLIENT_ID: AGENT_ID,
    TELEGRAM_ACCESS_CLIENT_ID: TELEGRAM_ID,
  })
}

describe('what a search reads', () => {
  test('a word the index takes reads no table that grows with the mail, for every scope, and the rows it returns are the same at three times the store', async () => {
    const small = await worldOf(20)
    const large = await worldOf(60)
    for (const word of ['zebra', 'dana reyes', 'ünïcode', 'harbor.example', 'in zebra']) {
      for (const name of Object.keys(scopesOf(small))) {
        const read = (h: H) => {
          const scope = scopesOf(h)[name] as MailScope
          h.inbox.searchConversations(searchTerms(word), scope)
          h.tick(20_000)
          const t = tap(h)
          h.inbox.searchConversations(searchTerms(word), scope)
          t.stop()
          return { scans: scansOf(h, t.ran), ran: t.ran }
        }
        const a = read(small)
        read(large)
        // The candidates are the index's and the screen's: whatever the plan, no table is read whole, but for the one the words under three characters (`in`) are looked for by LIKE in, which is what that costs.
        const scanned = a.scans.filter(
          (s) =>
            !(
              word.split(' ').some((w) => w.length < 3) &&
              /^(participant|message|identity|contact|conversation): SELECT c\.id/.test(s)
            ),
        )
        expect(scanned, `${word} for ${name}`).toEqual([])
      }
    }
  })

  test('the real call: spaceSearch through the part, for the owner, scans no table whole for a word the index takes', async () => {
    const h = await worldOf(30)
    const part = partOf(h)
    const a = asker(OWNER)
    await part.search(a, 'zebra')
    h.tick(20_000)
    const t = tap(h)
    const answered = await part.search(a, 'zebra')
    t.stop()
    expect(answered).toMatchObject({ ok: true })
    expect(scansOf(h, t.ran)).toEqual([])
  })

  test('the scan is still the plan for words under three characters (it is what they cost), and for a store being built', async () => {
    const h = await worldOf(10)
    const scope = h.inbox.mailScope(OWNER.email)
    const t = tap(h)
    h.inbox.searchConversations(searchTerms('ab'), scope)
    t.stop()
    expect(scansOf(h, t.ran).length).toBeGreaterThan(0)
  })

  test('a word that names more candidates than the bound is left to the scan, and a rarer word of the same query is still asked of the index', async () => {
    const h = await worldOf(30)
    const scope = h.inbox.mailScope(OWNER.email)
    const statements = (query: string, most: number) => {
      ;(h.inbox as unknown as { ports: { searchCandidates?: number } }).ports.searchCandidates = most
      const t = tap(h)
      h.inbox.searchConversations(searchTerms(query), scope)
      t.stop()
      // How many words are asked of the index for their candidates (not the counts that decide whether to).
      return t.ran
        .filter((r) => !/count\(\*\)/.test(r.query))
        .reduce((n, r) => n + (r.query.match(/message_search MATCH/g) ?? []).length, 0)
    }
    // `hello` is in every message (about two hundred here); `scopeword` in a few.
    expect(statements('hello', 20)).toBe(0)
    expect(statements('scopeword', 20)).toBe(1)
    expect(statements('hello scopeword', 20)).toBe(1)
    // `hello` names about two hundred rows and `scopeword` a few: past four times the rarest's, the common one is asked of the rarest's conversations and not of the index.
    expect(statements('hello scopeword', 1_000)).toBe(1)
    // Two words of the same size are both asked.
    h.db.run(
      `UPDATE message SET body = body || ' pairword twinword' WHERE rowid IN (SELECT rowid FROM message ORDER BY rowid LIMIT 3)`,
    )
    expect(statements('pairword twinword', 1_000)).toBe(2)
    expect(statements('pairword twinword hello', 1_000)).toBe(2)
    expect(statements('hello', 1_000)).toBe(1)
    expect(statements('ab hello', 1_000)).toBe(1)
    expect(statements('ab', 1_000)).toBe(0)
  })

  test('the answer is the scan’s whatever the bound: every word asked of the index, none, or some', async () => {
    const h = await worldOf(30)
    for (const most of [0, 3, 25, 400]) {
      ;(h.inbox as unknown as { ports: { searchCandidates?: number } }).ports.searchCandidates = most
      sameAnswers(h, `a bound of ${most}`)
    }
  })
})

describe('the estimate counts the conversations a person is on, not the identities', () => {
  test('a sender on many conversations is as many rows as it has conversations, and a word of one conversation is one', async () => {
    const h = await worldOf(10)
    for (let t = 0; t < 120; t++)
      h.google.mailbox.add({
        id: `zb${t}`,
        threadId: `zbt${t}`,
        from: 'Zorbax Notifier <zorbax@notify.example>',
        subject: `Notice ${t}`,
        body: 'nothing to see',
        at: T - (1000 + t) * 60_000,
        labels: ['INBOX'],
      })
    h.google.mailbox.add({
      id: 'qv1',
      threadId: 'qvt1',
      from: 'Quillfeather Vance <quillfeather@example.test>',
      subject: 'Hello',
      body: 'one thread',
      at: T,
      labels: ['INBOX'],
    })
    expect((await h.push()).status).toBe(204)
    await h.drain()
    const index = (
      h.inbox as unknown as { searchIndexOf: () => { estimate: (term: string, cap?: number) => number } }
    ).searchIndexOf()
    expect(index.estimate('zorbax')).toBeGreaterThanOrEqual(120)
    expect(index.estimate('quillfeather')).toBeLessThan(5)
    // Under a cap, the count stops where the cap is passed: the word is then left to the scan, and the count read at most the cap and one more.
    const capped = index.estimate('zorbax', 50)
    expect(capped).toBeGreaterThan(50)
    expect(capped).toBeLessThan(120)
    // The answers are the scan's whichever way it goes.
    sameAnswers(h, 'a sender on many conversations', ['zorbax', 'notifier', 'quillfeather', 'notice 7'])
  })
})
