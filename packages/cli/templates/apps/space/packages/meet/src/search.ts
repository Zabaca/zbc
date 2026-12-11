// Meet's search over messages: a text index that names candidates, and the same `LIKE` that decides (the inbox's way, packages/inbox/src/store/search-index.ts).
//
// An FTS5 table with the trigram tokenizer holds every message's words (contentless, no positions: the text is not kept a second time). A word of three letters or more is looked for there as the AND of its trigrams, which
// is a superset of the rows that hold the word, so the index NEVER DECIDES a match: each candidate is asked the `LIKE` and its answer is the answer. What the index must never do is leave a row out, so triggers on `messages`
// keep it (a message is in it from the statement that inserts it, again from the one that changes its words, out when it is deleted) and a write path added later needs no call to remember.
//
// Messages that were there before the index was made are filled in a bounded batch at each sweep, newest first (`search_floor` is the lowest id the index holds from; `search_from` is where it began): until the floor
// has passed the oldest message a search answers what it holds and says it is still indexing.

import type { Sql } from './room'

/** The index and its triggers, run on every boot (each is IF NOT EXISTS). Each trigger body is a short list of plain statements (the update one is two: the old words out, the new in), which Cloudflare's SQLite takes. */
export const SEARCH_TABLES: string[] = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(body, content = '', contentless_delete = 1, detail = none, tokenize = 'trigram')`,
  `CREATE TRIGGER IF NOT EXISTS message_search_insert AFTER INSERT ON messages WHEN new.deleted_at IS NULL AND new.text != ''
   BEGIN INSERT INTO message_search (rowid, body) VALUES (new.id, new.text); END`,
  `CREATE TRIGGER IF NOT EXISTS message_search_update AFTER UPDATE OF text, deleted_at ON messages
   BEGIN
     DELETE FROM message_search WHERE rowid = old.id;
     INSERT INTO message_search (rowid, body) SELECT new.id, new.text WHERE new.deleted_at IS NULL AND new.text != '';
   END`,
  `CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON messages BEGIN DELETE FROM message_search WHERE rowid = old.id; END`,
]

/** The shortest a search may be, and the longest one word, in characters: the word is a LIKE pattern, which Cloudflare's SQLite keeps to 50 bytes with its percent signs. */
export const SEARCH_MIN = 3
export const SEARCH_WORD_MAX = 30
/** The most words of one search, the most trigrams asked of the index for one word, and the most hits a page answers. */
export const SEARCH_WORDS = 6
const TRIGRAMS_PER_WORD = 10
export const SEARCH_PAGE = 20
/** How many existing messages one sweep indexes. */
export const SEARCH_BATCH = 300

export interface SearchWords {
  /** What the index is asked (FTS5 MATCH). */
  match: string
  /** The words the `LIKE` confirms each hit holds, as patterns. */
  likes: string[]
}

const escapeLike = (w: string) => w.replace(/[\\%_]/g, (c) => `\\${c}`)

/** The words of a search as the index and the `LIKE` ask them, or the refusal in the words a person reads. */
export function searchWords(raw: unknown): { ok: true; value: SearchWords } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'Type something to search for.' }
  const words = [...new Set(raw.normalize('NFC').trim().split(/\s+/).filter((w) => w !== '' && !w.includes('\0')))]
  if (raw.trim().length < SEARCH_MIN || words.length === 0) return { ok: false, error: `Type at least ${SEARCH_MIN} letters to search.` }
  if (words.length > SEARCH_WORDS) return { ok: false, error: `Search for at most ${SEARCH_WORDS} words at a time.` }
  if (words.some((w) => [...w].length > SEARCH_WORD_MAX || new TextEncoder().encode(escapeLike(w)).length + 2 > 50)) return { ok: false, error: `A search word is at most ${SEARCH_WORD_MAX} letters long.` }
  const grams: string[] = []
  for (const w of words) {
    const letters = [...w]
    const mine = new Set<string>()
    for (let i = 0; i + 3 <= letters.length && mine.size < TRIGRAMS_PER_WORD; i += 1) mine.add(letters.slice(i, i + 3).join(''))
    grams.push(...mine)
  }
  if (grams.length === 0) return { ok: false, error: `Use at least one word of ${SEARCH_MIN} letters or more.` }
  return { ok: true, value: { match: [...new Set(grams)].map((g) => `"${g.replace(/"/g, '""')}"`).join(' AND '), likes: words.map((w) => `%${escapeLike(w)}%`) } }
}

/** Where the fill of the index stands: whether any message from before it began is not yet in it. */
export function indexing(sql: Sql): boolean {
  const floor = sql.all<{ value: number }>(`SELECT value FROM meta WHERE key = 'search_floor'`)[0]?.value ?? 0
  return floor > 0 && sql.all('SELECT 1 FROM messages WHERE id < ? LIMIT 1', floor).length > 0
}

/** Make the marks on the first boot that has the index: it holds every message from the next one on, and the fill walks down from there. */
export function startIndex(sql: Sql): void {
  const next = (sql.all<{ m: number | null }>('SELECT MAX(id) AS m FROM messages')[0]?.m ?? 0) + 1
  sql.run(`INSERT OR IGNORE INTO meta (key, value) VALUES ('search_from', ?)`, next)
  sql.run(`INSERT OR IGNORE INTO meta (key, value) VALUES ('search_floor', ?)`, next)
}

/** One bounded batch of the fill, newest first. Idempotent: a message the triggers indexed meanwhile is simply put in again. */
export function fillIndex(sql: Sql): void {
  const floor = sql.all<{ value: number }>(`SELECT value FROM meta WHERE key = 'search_floor'`)[0]?.value ?? 0
  if (floor <= 0) return
  const rows = sql.all<{ id: number; text: string; deleted_at: number | null }>('SELECT id, text, deleted_at FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?', floor, SEARCH_BATCH)
  for (const r of rows) {
    if (r.deleted_at !== null || r.text === '') continue
    sql.run('DELETE FROM message_search WHERE rowid = ?', r.id)
    sql.run('INSERT INTO message_search (rowid, body) VALUES (?, ?)', r.id, r.text)
  }
  const next = rows.length < SEARCH_BATCH ? 0 : (rows[rows.length - 1] as { id: number }).id
  sql.run(`UPDATE meta SET value = ? WHERE key = 'search_floor'`, next)
}
