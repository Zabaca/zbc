/**
 * THE TEXT INDEX THAT SEARCH FINDS ITS CANDIDATES IN (ADR 0001 decision 50, migration 27).
 *
 * Search (`LeadStore.searchConversations`, src/store/store.ts) said a conversation matches a word when the word is in the name or address of a person on it, or in the subject or text of any message, and it said it with `LIKE`
 * over every conversation's people and every message's text: about twenty-four thousand rows a call on a store of two thousand conversations, growing with the mail. Now two tables of SQLite's own FTS5, with the trigram tokenizer, hold the same text,
 * and a word is looked for there first.
 *
 * ── IT ONLY NAMES CANDIDATES ─────────────────────────────────────────────
 * A trigram index finds every row that holds each three-letter piece of the word, which is a SUPERSET of the rows that hold the word (the pieces may be far apart in the row, and the index folds the case of every
 * letter where `LIKE` folds ASCII's only). So the index never decides a match: the same `LIKE` the scan used is asked of each candidate, and its answer is the answer. What the index adds is a smaller set to ask it of, and
 * what it must never do is leave a row out. That is the one invariant, and the triggers of migration 27 keep it: a row is in the index from the statement that inserts it, and again from the statement that changes its text,
 * so a write path added later needs no call to remember. A row left in the index after its message is gone is harmless: a candidate is looked up in its table and asked the `LIKE`.
 *
 * ── WHAT IS INDEXED ──────────────────────────────────────────────────────
 * `message_search`: one row for each message, its subject and its text, under the message's rowid. `person_search`: one row for each identity, the name of its contact and its address, under the identity's rowid. Both
 * are contentless (the text is not kept a second time: the index is about the size of the text it covers) and `detail=none` (no positions: a trigram is looked up on its own, so a word longer than three letters is asked as the
 * AND of its trigrams, `matchOf`, and the `LIKE` confirms the order). A word of fewer than three letters has no trigram: it is looked for the old way, by `LIKE`, as before.
 *
 * ── BUILT IN STEPS, WITH THE SWITCH BACK ─────────────────────────────────
 * The migration indexes nothing it did not insert itself: a store with anything in it is marked as to be built (`summary_meta` `search_build`), and `SearchIndex.step` indexes a bounded number of rows at a time from a cursor, the
 * object's start one bound and the alarm's turns the rest. Until it is done every search is the old scan, so no search is answered from an index that lacks a row. A step is idempotent (`INSERT OR REPLACE`), so a row the
 * triggers indexed meanwhile is indexed again, harmlessly. `READS_THE_SEARCH_INDEX` is the switch in code: false, and every search is the old scan, while the triggers go on indexing.
 *
 * Pure over the SQL it is given, so it runs under plain `bun` against the real migrations.
 */

import { text } from './rows'
import type { InboxSql } from './schema'

/**
 * THE SWITCH BACK TO THE SCAN. True: a search finds its candidates in the index. False: it scans every message and person with `LIKE`, as before migration 26 (the old code is kept beside the new, and the tests run both); the
 * triggers go on indexing, so flipping it either way loses nothing. A store option (`readsSearchIndex`) overrides it, for the tests that run both.
 */
export const READS_THE_SEARCH_INDEX = true

/** The most trigrams of one word that are asked of the index: enough to name few candidates, few enough to read few lists. The `LIKE` confirms the rest. */
const MOST_TRIGRAMS = 10

/**
 * THE MOST CANDIDATES A WORD MAY NAME FOR THE INDEX TO BE USED FOR IT (messages and people together). A word that is in more rows than this is a common one: the scan stops after the screen's worth of conversations that
 * have it, which costs about the same however many there are, while reading every candidate costs the candidates; so such a word is left to the scan (or, when the query has a rarer word, to the conversations that word names).
 * Judged by `SearchIndex.estimate`, which reads a few rows of the index's vocabulary and never a row of the tables.
 */
export const SEARCH_CANDIDATES = 1_500

/** A word is asked of the index along with the rarest even when it names more than four times as many candidates, if it names no more than this: a few dozen rows are cheaper to read than to ask the rarest's conversations about. */
export const SEARCH_ALONGSIDE = 64

/** How many words of a query are asked of the index at once: each is a set, and the sets are joined by INTERSECT, which Cloudflare's SQLite allows five terms of (a query has up to six words). The rarest are asked; the rest are confirmed by `LIKE` on what those name. */
export const SEARCH_ASKED_MOST = 5

/** How many rows of each table one step indexes, at most. */
export const SEARCH_STEP = 300

/**
 * The trigrams of a word the index is asked for, or null when the word has to be looked for by `LIKE` alone: fewer than three characters (it has no trigram), or a character the index cannot be asked for (a NUL, which ends
 * a string for `LIKE`). At most `MOST_TRIGRAMS`, the first distinct ones.
 */
export function trigramsOf(term: string): string[] | null {
  const letters = [...term]
  if (letters.length < 3 || term.includes('\0')) return null
  const grams = new Set<string>()
  for (let i = 0; i + 3 <= letters.length && grams.size < MOST_TRIGRAMS; i += 1)
    grams.add(letters.slice(i, i + 3).join(''))
  return [...grams]
}

/**
 * What to ask the index (FTS5's MATCH) for a word, or null when the word has to be looked for by `LIKE` alone (`trigramsOf`). Each trigram is a quoted phrase, ANDed: a phrase of more than one trigram needs positions,
 * which the index does not keep.
 */
export function matchOf(term: string): string | null {
  const grams = trigramsOf(term)
  return grams === null ? null : grams.map((g) => `"${g.replace(/"/g, '""')}"`).join(' AND ')
}

/** What the text index is doing, as the state call tells it. */
export interface SearchState {
  /** What a search finds its candidates in: the index, or the scan of every message and person (the way back, or a build under way). */
  reads: 'index' | 'scan'
  /** Why it scans, when it does. */
  because: 'building' | 'switched off' | null
  /** The build, when one is under way: the last rowid indexed of each table. */
  building: { messages: number; people: number } | null
  /** Whether the daily check of the index is running. */
  checking: boolean
}

/** Where a build stands: the last rowid indexed of each table. */
interface Build {
  messages: number
  people: number
}

const KEY = 'search_build'

export class SearchIndex {
  constructor(
    private readonly sql: InboxSql,
    private readonly transaction: <T>(fn: () => T) => T,
  ) {}

  private build(): Build | null {
    const r = this.sql.exec(`SELECT value FROM summary_meta WHERE key = ?1`, KEY).toArray()[0]
    return r === undefined ? null : (JSON.parse(text(r.value)) as Build)
  }

  /**
   * An upper bound on how many rows the index can name for this word, counted the way a search reads them: the messages (each is a row to confirm) and, for the people, the conversations they are on (a person on three hundred
   * conversations is three hundred rows to read, not one). For each table the fewest rows any one of the word's trigrams is in (a row that holds the word holds every trigram of it), read from the vocabulary of the index for a few
   * rows and not by walking the lists. The people's conversations are then counted only when the messages have left room under `cap`, and by reading at most `cap` of them, so the count itself costs no more than the cap says. A
   * trigram with a character beyond ASCII is left out of the vocabulary read, because the index folds such a character its own way and the vocabulary is read as typed; a word with no other trigram has no bound (Infinity) and is
   * looked for by the scan, as before. Cheap and never fewer than the truth.
   */
  estimate(term: string, cap: number = SEARCH_CANDIDATES): number {
    const match = matchOf(term)
    const grams = (trigramsOf(term) ?? []).filter((g) => /^[\x20-\x7e]+$/.test(g))
    if (match === null || grams.length === 0) return Number.POSITIVE_INFINITY
    const fewest = (table: string): number => {
      const have = new Map<string, number>()
      for (const r of this.sql
        .exec(`SELECT term, doc FROM ${table} WHERE term IN (SELECT value FROM json_each(?1))`, JSON.stringify(grams))
        .toArray())
        have.set(text(r.term), Number(r.doc))
      return Math.min(...grams.map((g) => have.get(g) ?? 0))
    }
    const messages = fewest('message_search_vocab')
    const people = fewest('person_search_vocab')
    if (people === 0 || messages + people > cap) return messages + people
    // The identities this word names are on some conversations each: count those, up to what is left under the cap.
    const room = Math.max(1, cap - messages)
    const conversations = Number(
      this.sql
        .exec(
          `SELECT count(*) AS n FROM (
             SELECT 1 FROM person_search
               CROSS JOIN identity i ON i.rowid = person_search.rowid
               JOIN participant p ON p.identity_id = i.id
              WHERE person_search MATCH ?1 LIMIT ${room + 1})`,
          match,
        )
        .one().n,
    )
    return messages + Math.max(people, conversations)
  }

  /** Where the index stands, for the state call (`SearchState`): the build's cursor while one is under way, and whether the daily check is running. */
  state(): { building: Build | null; checking: boolean } {
    return { building: this.build(), checking: this.checkOwed() && this.build() === null }
  }

  /** Whether some rows are yet to be indexed, so that a search is still the scan. */
  building(): boolean {
    return this.build() !== null
  }

  /**
   * Index up to `limit` more messages and as many identities, moving the cursor in the same transaction, and answer whether more remain. The messages first: they are the ones that make a search long.
   */
  step(limit: number): boolean {
    const state = this.build()
    if (state === null) return false
    let { messages, people } = state
    this.transaction(() => {
      const lastMessage = this.sql
        .exec(`SELECT rowid AS r FROM message WHERE rowid > ?1 ORDER BY rowid LIMIT ${Math.max(1, limit)}`, messages)
        .toArray()
        .map((r) => Number(r.r))
        .pop()
      if (lastMessage !== undefined) {
        this.sql.exec(
          `INSERT OR REPLACE INTO message_search (rowid, subject, body)
             SELECT rowid, subject, body FROM message WHERE rowid > ?1 AND rowid <= ?2`,
          messages,
          lastMessage,
        )
        messages = lastMessage
      }
      // The people only when the messages are done: a message is most of the work, and a store has far fewer people.
      if (lastMessage === undefined) {
        const lastPerson = this.sql
          .exec(`SELECT rowid AS r FROM identity WHERE rowid > ?1 ORDER BY rowid LIMIT ${Math.max(1, limit)}`, people)
          .toArray()
          .map((r) => Number(r.r))
          .pop()
        if (lastPerson !== undefined) {
          this.sql.exec(
            `INSERT OR REPLACE INTO person_search (rowid, name, address)
               SELECT i.rowid, ct.name, i.address FROM identity i JOIN contact ct ON ct.id = i.contact_id
                WHERE i.rowid > ?1 AND i.rowid <= ?2`,
            people,
            lastPerson,
          )
          people = lastPerson
        } else {
          this.sql.exec(`DELETE FROM summary_meta WHERE key = ?1`, KEY)
          console.log(`inbox: search index built ${JSON.stringify({ messages, people })}`)
          return
        }
      }
      this.sql.exec(
        `UPDATE summary_meta SET value = ?2 WHERE key = ?1`,
        KEY,
        JSON.stringify({ messages, people } satisfies Build),
      )
    })
    return this.build() !== null
  }

  // ── THE DAILY CHECK ────────────────────────────────────────────────────
  // The triggers keep the index, and what could still leave a row out is a fault no test has met: a later migration that renumbers rowids, a write that bypasses a trigger. So once a day (the daily pass, the alarm's turns) the
  // rowids of the messages and of the identities are compared, window by window, with the rowids the index holds (FTS5's own list of the rows it has, `%_docsize`: asking a row of the index by its words reads every row that holds them
  // and costs far more than the check is worth), a row the index lacks is put in and one it holds that is gone is taken out, and both are counted. Counts only. A run lives in memory: a restart ends it and the next daily pass begins it
  // again.

  private run: { phase: 'messages' | 'people'; after: number; out: SearchCheck } | null = null

  /** Whether a daily check has begun and is not done. */
  checkOwed(): boolean {
    return this.run !== null
  }

  /** Begin the daily check, to be run in steps (`checkStep`). Nothing happens when one is already under way. */
  startCheck(): void {
    this.run ??= { phase: 'messages', after: 0, out: { messages: 0, people: 0, missing: 0, extra: 0 } }
  }

  /** Give up the daily check under way, if any. */
  endCheck(): void {
    this.run = null
  }

  /**
   * One step of the daily check, at most `limit` rows of the kind it is at. Answers the counts when the run is done and null while it goes on, and while the index is being built (a build is the check, and finishes first).
   */
  checkStep(limit: number): SearchCheck | null {
    const run = this.run
    if (run === null || this.building()) return null
    const people = run.phase === 'people'
    const rows = people
      ? `SELECT i.rowid AS r FROM identity i JOIN contact ct ON ct.id = i.contact_id WHERE i.rowid > ?1 ORDER BY i.rowid LIMIT ${Math.max(1, limit)}`
      : `SELECT rowid AS r FROM message WHERE rowid > ?1 ORDER BY rowid LIMIT ${Math.max(1, limit)}`
    const held = people ? 'person_search_docsize' : 'message_search_docsize'
    const batch = this.sql
      .exec(rows, run.after)
      .toArray()
      .map((r) => Number(r.r))
    // The last window reaches past the last row: whatever the index holds beyond it is gone.
    const last = batch.length < limit ? Number.MAX_SAFE_INTEGER : (batch[batch.length - 1] as number)
    const indexed = new Set(
      this.sql
        .exec(`SELECT id FROM ${held} WHERE id > ?1 AND id <= ?2`, run.after, last)
        .toArray()
        .map((r) => Number(r.id)),
    )
    const wanted = new Set(batch)
    const missing = batch.filter((r) => !indexed.has(r))
    const extra = [...indexed].filter((r) => !wanted.has(r))
    this.transaction(() => {
      if (missing.length > 0)
        this.sql.exec(
          people
            ? `INSERT OR REPLACE INTO person_search (rowid, name, address)
                 SELECT i.rowid, ct.name, i.address FROM identity i JOIN contact ct ON ct.id = i.contact_id WHERE i.rowid IN (SELECT value FROM json_each(?1))`
            : `INSERT OR REPLACE INTO message_search (rowid, subject, body)
                 SELECT rowid, subject, body FROM message WHERE rowid IN (SELECT value FROM json_each(?1))`,
          JSON.stringify(missing),
        )
      if (extra.length > 0)
        this.sql.exec(
          `DELETE FROM ${people ? 'person_search' : 'message_search'} WHERE rowid IN (SELECT value FROM json_each(?1))`,
          JSON.stringify(extra),
        )
    })
    run.out[people ? 'people' : 'messages'] += batch.length
    run.out.missing += missing.length
    run.out.extra += extra.length
    if (batch.length >= limit) {
      run.after = batch[batch.length - 1] as number
      return null
    }
    if (!people) {
      run.phase = 'people'
      run.after = 0
      return null
    }
    this.run = null
    return run.out
  }
}

/** What the daily check counted: the rows it compared, and the ones the index lacked (now in it) and held that were gone (now out of it). A sound store says zero of both. */
export interface SearchCheck {
  messages: number
  people: number
  missing: number
  extra: number
}
