// Meet's search over messages, at the workspace's HTTP seam: what a person may find (only conversations they are in), that the same LIKE decides what the trigram index names, that an edit or a deletion
// follows, that messages from before the index are filled in a batch a sweep and the search says it is still indexing meanwhile, and the refusals in a person's words.
import { beforeEach, describe, expect, test } from 'bun:test'
import { SEARCH_BATCH } from '../src/search'
import { ANA, BEN, type Harness, OWNER, harness } from './helpers'
import { type Actors, actors } from './workspace.helpers'

let h: Harness & Awaited<ReturnType<typeof harness>>
let a: Actors

beforeEach(async () => {
  h = (await harness({ devBypass: false })) as typeof h
  a = actors(h)
})

const idOf = async (email: string): Promise<string> => (await a.tm(email, 'GET', '/bootstrap')).json.me.id
async function channel(as: string, name: string, privacy: 'open' | 'private' = 'private', members: string[] = []): Promise<number> {
  const r = await a.tm(as, 'POST', '/channels', { name, privacy })
  expect(r.status).toBe(201)
  for (const m of members) expect((await a.tm(as, 'POST', `/channels/${r.json.conversation.id}/members`, { person: await idOf(m) })).status).toBe(200)
  return r.json.conversation.id
}
const say = async (as: string, conv: number, text: string) => (await a.tm(as, 'POST', `/conversations/${conv}/messages`, { text })).json.message as { id: number }
const find = async (as: string, q: string, extra = '') => a.tm(as, 'GET', `/search?q=${encodeURIComponent(q)}${extra}`)
const ids = (r: { json: { hits: Array<{ id: number }> } }) => r.json.hits.map((m) => m.id)

describe('what a search finds', () => {
  test('messages holding every word, newest first, in the conversations the asker is in, and only those', async () => {
    const shared = await channel(OWNER, 'ops', 'private', [ANA])
    const secret = await channel(OWNER, 'secret')
    const open = await channel(OWNER, 'lobby', 'open')
    const m1 = await say(OWNER, shared, 'The harbour lights are green')
    const m2 = await say(ANA, shared, 'green lights again at the harbour')
    await say(OWNER, shared, 'nothing to see')
    await say(OWNER, secret, 'harbour lights in a channel Ana is not in')
    await say(OWNER, open, 'harbour lights in an open channel she has not joined')
    const r = await find(ANA, 'harbour LIGHTS')
    expect(r.status).toBe(200)
    expect(ids(r)).toEqual([m2.id, m1.id])
    expect(r.json).toMatchObject({ more: false, indexing: false })
    // Her search cut to one conversation, and to one she is not in.
    expect(ids(await find(ANA, 'harbour', `&conversation=${shared}`))).toEqual([m2.id, m1.id])
    expect((await find(ANA, 'harbour', `&conversation=${secret}`)).status).toBe(404)
    // Ben is in none of them.
    expect(ids(await find(BEN, 'harbour'))).toEqual([])
  })

  test('the index only names candidates: the LIKE decides, so the pieces of a word far apart do not match and a percent sign is not a wildcard', async () => {
    const conv = await channel(OWNER, 'ops')
    await say(OWNER, conv, 'abc and bcd and cde apart')
    const hit = await say(OWNER, conv, 'the word abcde is here')
    await say(OWNER, conv, '100 percent sure')
    expect(ids(await find(OWNER, 'abcde'))).toEqual([hit.id])
    expect(ids(await find(OWNER, '100%'))).toEqual([])
    expect(ids(await find(OWNER, '%%%'))).toEqual([])
    expect(ids(await find(OWNER, 'PERCENT'))).toHaveLength(1)
  })

  test('an edit moves the hit to its new words, a deletion takes it away, and a deleted line that keeps replies finds nothing', async () => {
    const conv = await channel(OWNER, 'ops')
    const m = await say(OWNER, conv, 'the first draft of the plan')
    expect(ids(await find(OWNER, 'first draft'))).toEqual([m.id])
    expect((await a.tm(OWNER, 'PATCH', `/messages/${m.id}`, { text: 'the final version of the plan' })).status).toBe(200)
    expect(ids(await find(OWNER, 'first draft'))).toEqual([])
    expect(ids(await find(OWNER, 'final version'))).toEqual([m.id])
    await a.tm(OWNER, 'POST', `/conversations/${conv}/messages`, { text: 'a reply', replyTo: m.id })
    expect((await a.tm(OWNER, 'DELETE', `/messages/${m.id}`)).status).toBe(200)
    expect(ids(await find(OWNER, 'final version'))).toEqual([])
    expect(ids(await find(OWNER, 'a reply'))).toHaveLength(1)
  })

  test('a page at a time: twenty, and "more" with the id to go on from', async () => {
    const conv = await channel(OWNER, 'ops')
    const made: number[] = []
    const me = await idOf(OWNER)
    for (let i = 0; i < 23; i += 1) made.push(h.workspaceSql.all<{ id: number }>(`INSERT INTO messages (conv_id, person_id, text, at) VALUES (?, ?, ?, ?) RETURNING id`, conv, me, `needle number ${i}`, i + 1)[0]?.id as number)
    const first = await find(OWNER, 'needle')
    expect(first.json.hits).toHaveLength(20)
    expect(first.json.more).toBe(true)
    const last = first.json.hits[19].id
    const next = await find(OWNER, 'needle', `&before=${last}`)
    expect(ids(next)).toEqual(made.slice(0, 3).reverse())
    expect(next.json.more).toBe(false)
  })

  test('the Phone conversation is not searched', async () => {
    const conv = await channel(OWNER, 'ops')
    await say(OWNER, conv, 'voicemail from a caller')
    const phone = (await a.tm(OWNER, 'GET', '/bootstrap')).json.conversations.find((c: { kind: string }) => c.kind === 'phone')
    if (phone) h.workspaceSql.run(`INSERT INTO messages (conv_id, person_id, text, at) VALUES (?, 'phone', 'voicemail from a number', 1)`, phone.id)
    expect((await find(OWNER, 'voicemail')).json.hits).toHaveLength(1)
  })
})

describe('what a search refuses, in words', () => {
  test('under three letters, nothing, too many words, a word too long, and no word with a trigram', async () => {
    for (const [q, said] of [
      ['ab', 'at least 3'],
      ['   ', 'at least 3'],
      ['a b c d e f g', 'at most 6 words'],
      ['x'.repeat(31), 'at most 30 letters'],
      ['ab cd', 'at least one word of 3'],
    ] as const) {
      const r = await find(OWNER, q)
      expect([q, r.status]).toEqual([q, 400])
      expect(r.json.error ?? r.json.message ?? JSON.stringify(r.json)).toContain(said)
    }
    expect((await a.tm(OWNER, 'GET', '/search')).status).toBe(400)
    expect((await a.tm(OWNER, 'GET', '/search?q=harbour&before=x')).status).toBe(400)
  })
})

describe('messages from before the index', () => {
  test('are filled a batch a sweep, newest first, and the search says it is still indexing until it has reached the oldest', async () => {
    const conv = await channel(OWNER, 'ops')
    const old = await say(OWNER, conv, 'an old needle message')
    // Make this a store the index was added to later: the index holds none of what was written before, and the fill starts above it.
    for (let i = 0; i < SEARCH_BATCH + 20; i += 1) h.workspaceSql.run(`INSERT INTO messages (conv_id, person_id, text, at) VALUES (?, ?, 'filler words only', 1)`, conv, await idOf(OWNER))
    h.workspaceSql.run('DELETE FROM message_search')
    const top = h.workspaceSql.all<{ m: number }>('SELECT MAX(id) AS m FROM messages')[0]?.m as number
    h.workspaceSql.run(`UPDATE meta SET value = ? WHERE key IN ('search_from', 'search_floor')`, top + 1)
    const before = await find(OWNER, 'needle')
    expect(ids(before)).toEqual([])
    expect(before.json.indexing).toBe(true)
    h.workspaceCore.maintain(h.clock.now)
    expect((await find(OWNER, 'needle')).json.indexing).toBe(true)
    h.workspaceCore.maintain(h.clock.now)
    const done = await find(OWNER, 'needle')
    expect(ids(done)).toEqual([old.id])
    expect(done.json.indexing).toBe(false)
  })
})
