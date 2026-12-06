import { describe, expect, test } from 'bun:test'
import { likePattern, searchTerms } from '../src/search'
import { harness, OWNER } from '../test-support/harness'
import * as tg from '../test-support/telegram'

/**
 * A SEARCH WORD TOO LONG FOR A `LIKE` PATTERN STILL FINDS WHAT THE `LIKE` FOUND (src/search.ts `holdsWord`).
 *
 * Cloudflare's SQLite refuses a `LIKE` pattern of more than 50 bytes ("LIKE or GLOB pattern too complex"), and `%word%` is 49 ASCII characters, or 17 of CJK, or fewer with a `%`, a `_` or a `\` in them. Bun's SQLite takes any
 * length, so no test saw a long word fail; the harness now counts a pattern's bytes (test-support/cloudflare-limits.ts in the workspace package), so asking one of `LIKE` fails here. The answer for such a word is checked against
 * the `LIKE` itself, which bun runs at any length: the same conversations, whichever way the search is asked (the index or the scan).
 */

const word = (n: number): string => 'long'.repeat(Math.ceil(n / 4)).slice(0, n)
const WORDS = {
  ascii48: word(48),
  ascii49: word(49),
  ascii60: word(60),
  ascii100: word(100),
  cjk16: '日本語の件名'.repeat(3).slice(0, 16),
  cjk17: '日本語の件名'.repeat(3).slice(0, 17),
  // 42 characters, 18 of them a `%`, a `_` or a `\` that the pattern escapes: a word under 48 bytes whose pattern is 62.
  escapes: 'a%b_c\\d'.repeat(6),
  accents: 'éclair'.repeat(10),
}

async function world(readsSearchIndex: boolean) {
  const h = harness({}, { ai: null, readsSummary: true, readsSearchIndex })
  const chats = Object.entries(WORDS).map(([name], i) => tg.chat({ id: String(3000 + i), name: `Person ${name}` }))
  const messages = Object.entries(WORDS).flatMap(([name, w], i) => [
    // The word as written, and in capitals (LIKE folds the letters of ASCII), and a near miss that is not the word.
    tg.message({ id: i * 10 + 1, chatId: String(3000 + i), text: `see ${w} here` }),
    tg.message({ id: i * 10 + 2, chatId: String(3000 + i), text: `SEE ${w.toUpperCase()} HERE` }),
    tg.message({ id: i * 10 + 3, chatId: String(3000 + i), text: `${w.slice(0, -1)} short of ${name}` }),
  ])
  expect(h.inbox.pushTelegram(tg.push(chats, messages, { mirror: true })).ok).toBe(true)
  await h.drain()
  return h
}

type H = Awaited<ReturnType<typeof world>>

/** What a `LIKE` of its own says, over the same places the search looks: every message's subject and text and every person's name and address. */
function viaLike(h: H, term: string): string[] {
  const pattern = likePattern(term)
  const rows = h.db
    .query(
      `SELECT c.id FROM conversation c
        WHERE EXISTS (SELECT 1 FROM participant p JOIN identity i ON i.id = p.identity_id JOIN contact ct ON ct.id = i.contact_id
                       WHERE p.conversation_id = c.id AND (ct.name LIKE ?1 ESCAPE '\\' OR i.address LIKE ?1 ESCAPE '\\'))
           OR EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = c.id AND (m.subject LIKE ?1 ESCAPE '\\' OR m.body LIKE ?1 ESCAPE '\\'))`,
    )
    .all(pattern) as { id: string }[]
  return rows.map((r) => r.id).sort()
}

const found = (h: H, query: string): string[] =>
  h.inbox
    .searchConversations(searchTerms(query), h.inbox.mailScope(OWNER.email))
    .hits.map((x) => x.conversation.id)
    .sort()

describe('a word whose pattern is over 50 bytes', () => {
  for (const readsSearchIndex of [true, false]) {
    test(`finds what a LIKE of its own finds, ${readsSearchIndex ? 'by the index' : 'by the scan'}`, async () => {
      const h = await world(readsSearchIndex)
      for (const [name, w] of Object.entries(WORDS)) {
        const term = searchTerms(w)[0] as string
        const expected = viaLike(h, term)
        // The fixture holds the word, so an empty answer would prove nothing; the near miss is in the same conversation, so the answer is the conversation and not its look-alikes.
        expect(expected.length, name).toBeGreaterThan(0)
        expect(found(h, w), name).toEqual(expected)
      }
    })
  }

  test('a capital letter finds the lower case and a capital accent does not, as the LIKE has it', async () => {
    const h = await world(true)
    const accents = WORDS.accents
    // The text holds the word in capitals: "ÉCLAIR..." folds only its ASCII letters, so the accent is not the word's.
    expect(found(h, accents.toUpperCase())).toEqual(viaLike(h, searchTerms(accents.toUpperCase())[0] as string))
    expect(found(h, WORDS.ascii60.toUpperCase())).toEqual(found(h, WORDS.ascii60))
  })

  test('two long words and a short one are all asked, each its own way', async () => {
    const h = await world(true)
    const query = `${WORDS.ascii49} ${WORDS.cjk17} see`
    const terms = searchTerms(query)
    expect(terms).toHaveLength(3)
    // A conversation holds the 49 and the 17 character words only if both are in it: none does here, and the answer is empty rather than an error.
    expect(found(h, query)).toEqual([])
    expect(found(h, `${WORDS.ascii49} see`)).toEqual(viaLike(h, WORDS.ascii49))
  })
})
