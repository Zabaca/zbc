// Seam 2 for threads: the guests' page's pure logic. Literal changes in, the state and the drawn rows out.
import { describe, expect, test } from 'bun:test'
import type { Bootstrap, Change, ConversationView, WMessage } from '../src/workspace-model'
import { type WState, applyChanges, conversationRows, fromBootstrap, withOwnMessage, withRemoved, withThread } from '../src/web/workspace/store'

const ME = 'dana'
const msg = (id: number, person: string, o: Partial<WMessage> = {}): WMessage => ({ id, conv: 1, person, name: person, text: `m${id}`, at: id * 1000, editedAt: null, ...o })
const conv: ConversationView = { id: 1, kind: 'channel', name: 'Acme', privacy: 'private', createdBy: 'tessa', members: [ME, 'tessa'], unread: 0, lastRead: 0, last: null }
const boot = (): Bootstrap => ({
  me: { id: ME, name: 'Dana', email: 'dana@harbor.example', kind: 'guest', owner: false, nudgesOff: false, privacyAcked: true },
  people: [
    { id: ME, name: 'Dana', kind: 'guest', status: 'active', invited: false },
    { id: 'tessa', name: 'Tessa', kind: 'teammate', status: 'active', invited: false },
  ],
  conversations: [conv],
  browse: [],
  seq: 10,
  site: { company: 'Northfield Works', owner: { name: 'Tessa', address: 'tessa@northfield.example' } },
})
const change = <K extends Change['kind']>(seq: number, kind: K, data: Extract<Change, { kind: K }>['data']): Change => ({ seq, at: seq, kind, data }) as Change
const start = (): WState => fromBootstrap(boot())
const count = (s: WState, id: number) => s.messages[1]?.find((x) => x.id === id)?.replyCount

describe('reply counts', () => {
  test('a reply the page did not hold raises its first message’s count; the same reply again, or one the page already holds, does not', () => {
    let s = applyChanges(start(), [change(11, 'message', { conv: 1, message: msg(1, 'tessa') })])
    expect(count(s, 1)).toBeUndefined()
    s = applyChanges(s, [change(12, 'message', { conv: 1, message: msg(2, 'tessa', { replyTo: 1 }) })])
    expect(count(s, 1)).toBe(1)
    s = applyChanges(s, [change(12, 'message', { conv: 1, message: msg(2, 'tessa', { replyTo: 1 }) })])
    s = applyChanges(s, [change(13, 'message', { conv: 1, message: msg(2, 'tessa', { replyTo: 1 }) })])
    expect(count(s, 1)).toBe(1)
    // Your own reply, put in by the answer to your send, is counted once however the two arrive.
    s = withOwnMessage(s, msg(3, ME, { replyTo: 1 }))
    s = applyChanges(s, [change(14, 'message', { conv: 1, message: msg(3, ME, { replyTo: 1 }) })])
    expect(count(s, 1)).toBe(2)
    const first = applyChanges(start(), [change(11, 'message', { conv: 1, message: msg(1, 'tessa') }), change(12, 'message', { conv: 1, message: msg(3, ME, { replyTo: 1 }) })])
    expect(count(withOwnMessage(first, msg(3, ME, { replyTo: 1 })), 1)).toBe(1)
  })

  test('a reply deleted lowers it, and it does not go below none', () => {
    let s = applyChanges(start(), [change(11, 'message', { conv: 1, message: msg(1, 'tessa', { replyCount: 1 }) }), change(12, 'message', { conv: 1, message: msg(2, 'tessa', { replyTo: 1 }) })])
    expect(count(s, 1)).toBe(2)
    s = applyChanges(s, [change(13, 'delete', { conv: 1, id: 2, author: 'tessa' })])
    expect(count(s, 1)).toBe(1)
    s = applyChanges(s, [change(14, 'delete', { conv: 1, id: 2, author: 'tessa' })])
    expect(count(s, 1)).toBe(1)
  })

  test('a thread read whole replaces the counts the page held and keeps its messages apart from the history', () => {
    let s = applyChanges(start(), [change(11, 'message', { conv: 1, message: msg(5, 'tessa', { replyTo: 1 }) })])
    s = withThread(s, 1, [msg(1, 'tessa', { replyCount: 2 }), msg(2, 'tessa', { replyTo: 1 }), msg(5, 'tessa', { replyTo: 1 })])
    expect(s.messages[1]?.map((x) => x.id)).toEqual([5])
    expect(s.threads[1]?.map((x) => x.id)).toEqual([1, 2, 5])
    expect(s.threads[1]?.find((x) => x.id === 1)?.replyCount).toBe(2)
  })
})

describe('edits and deletes reach the threads read whole', () => {
  test('an edit marked deleted blanks a first message in the history and in a thread, and keeps the line', () => {
    let s = applyChanges(start(), [change(11, 'message', { conv: 1, message: msg(1, 'tessa', { replyCount: 1 }) })])
    s = withThread(s, 1, [msg(1, 'tessa', { replyCount: 1 }), msg(2, 'tessa', { replyTo: 1 })])
    s = applyChanges(s, [change(12, 'edit', { conv: 1, id: 1, text: '', editedAt: 99, deleted: true })])
    expect(s.messages[1]?.[0]).toMatchObject({ text: '', deleted: true })
    expect(s.threads[1]?.[0]).toMatchObject({ text: '', deleted: true })
  })

  test('an own delete keeps the line of a first message that holds replies and takes any other message away', () => {
    let s = applyChanges(start(), [
      change(11, 'message', { conv: 1, message: msg(1, ME) }),
      change(12, 'message', { conv: 1, message: msg(2, 'tessa', { replyTo: 1 }) }),
      change(13, 'message', { conv: 1, message: msg(3, ME) }),
    ])
    s = withRemoved(s, 1)
    s = withRemoved(s, 3)
    expect(s.messages[1]?.map((x) => [x.id, x.deleted === true])).toEqual([[1, true], [2, false]])
    s = withRemoved(s, 2)
    expect(s.messages[1]?.map((x) => x.id)).toEqual([1])
    expect(count(s, 1)).toBe(0)
  })
})

describe('the rows the page draws', () => {
  test('a reply is under its first message and not a line of its own, unless it was also sent to the channel', () => {
    const rows = conversationRows([msg(1, 'tessa', { replyCount: 2 }), msg(2, 'tessa', { replyTo: 1 }), msg(3, 'tessa', { replyTo: 1, alsoInRoom: true }), msg(4, 'tessa')])
    expect(rows.map((r) => [r.line?.id ?? null, r.also, r.thread?.replies.map((x) => x.id) ?? null])).toEqual([
      [1, false, [2, 3]],
      [3, true, null],
      [4, false, null],
    ])
  })

  test('replies whose first message is not in the history stand where their first reply was sent, as one row, with the first message when a thread read holds it', () => {
    const history = [msg(10, 'tessa'), msg(11, 'tessa', { replyTo: 1 }), msg(12, 'tessa'), msg(13, 'tessa', { replyTo: 1 })]
    const before = conversationRows(history)
    expect(before.map((r) => [r.key, r.line?.id ?? null, r.thread?.root?.id ?? null, r.thread?.replies.map((x) => x.id) ?? null])).toEqual([
      ['m10', 10, null, null],
      ['t1', null, null, [11, 13]],
      ['m12', 12, null, null],
    ])
    const after = conversationRows(history, [msg(1, 'tessa', { replyCount: 3 }), msg(5, 'tessa', { replyTo: 1 }), msg(11, 'tessa', { replyTo: 1 }), msg(13, 'tessa', { replyTo: 1 })])
    expect(after[1]?.thread?.root?.id).toBe(1)
    expect(after[1]?.thread?.replies.map((x) => x.id)).toEqual([5, 11, 13])
    expect(after[1]?.thread?.total).toBe(3)
  })

  test('a deleted first message is drawn only while it holds replies', () => {
    expect(conversationRows([msg(1, 'tessa', { deleted: true, text: '' }), msg(2, 'tessa')]).map((r) => r.line?.id)).toEqual([2])
    expect(conversationRows([msg(1, 'tessa', { deleted: true, text: '', replyCount: 1 }), msg(2, 'tessa', { replyTo: 1 })]).map((r) => r.line?.id)).toEqual([1])
  })
})
