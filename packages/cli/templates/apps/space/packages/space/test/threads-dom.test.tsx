// Threads in a conversation, as a browser runs them in a stand-in DOM, over the Worker's own functions and a stand-in meet: a reply drawn under the message it answers and not in the line, "N more replies" opening
// the whole thread out (read from meet), a reply also sent to the channel in both places, a first message deleted while it holds replies, a reply whose first message is not on the page, Reply opening the box in
// reply mode and what that posts, and a reply that arrives while the conversation is open. The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { layoutThreads, moreReplies, shownReplies, snippetOf } from '../src/client/threads'
import type { ChatMessage, Entry } from '../src/history'
import { type StandInChatMessage } from '../src/stand-ins'
import { ME, chatWorker, drawn, mount, priya, realFetch, said } from './threads-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

/** A first message (110) with five replies (111 to 115, the 113th also sent to the channel) and a plain message after them. */
const threaded = (): StandInChatMessage[] => [
  said(110, 'priya', 'Draft of the menu page is up. Thoughts?'),
  said(111, 'sam', 'The hero photo crops badly on a phone.', { replyTo: 110 }),
  said(112, 'priya', 'Good catch. Which phone?', { replyTo: 110 }),
  said(113, 'tessa', 'Fixed the crop; look again.', { replyTo: 110, alsoInChannel: true }),
  said(114, 'sam', 'Looks right now.', { replyTo: 110 }),
  said(115, 'priya', 'Thanks all.', { replyTo: 110 }),
  said(116, 'priya', 'Next: the booking form copy.'),
]

async function pane(o: { history?: StandInChatMessage[]; refreshes?: number; owner?: boolean } = {}) {
  const w = chatWorker({ history: { 21: o.history ?? threaded() }, ...(o.owner !== undefined && { owner: o.owner }) })
  const { ConversationPane } = await import('../src/client/Conversation')
  const changed: number[] = []
  const node = (refreshes: number) => (h: typeof import('react').createElement) =>
    h(ConversationPane, { me: ME, scope: 'chat', convKey: 'chat:channel:21', fromClosed: false, refreshes, onChanged: () => changed.push(1), go: () => undefined })
  const m = await mount(node(o.refreshes ?? 0))
  return { ...w, m, node, changed }
}

describe('replies under the message they answer', () => {
  test('a reply is drawn under its first message and not in the line; the newest two, and "N more replies" for the rest', async () => {
    const { m } = await pane()
    const seen = drawn()
    // The line holds the first message, the reply that was also sent to the channel, and the plain message; the other replies hang from the first.
    expect(seen.line).toEqual([110, 113, 116])
    expect(seen.threads.get(110)).toEqual([114, 115])
    expect(m.q('thread-more')?.textContent).toBe('3 more replies')
    await m.unmount()
  })

  test('every message offers Reply, under it', async () => {
    const { m } = await pane()
    const ids = m.all('msg-reply').length
    // 110, 113 (line), 116, and the two replies shown under 110: 114 and 115, plus 113's copy under it is not drawn (only the newest two are).
    expect(ids).toBe(m.all('entry').length)
    expect(m.q('msg-reply')?.textContent).toBe('Reply')
    await m.unmount()
  })

  test('"N more replies" reads the whole thread from meet and draws it in place; Show fewer puts the newest two back', async () => {
    const { m, calls } = await pane()
    expect(calls.some((c) => c.path.startsWith('/api/meet/thread'))).toBe(false)
    await m.click(m.q('thread-more'))
    expect(calls.filter((c) => c.path.startsWith('/api/meet/thread'))).toEqual([{ method: 'GET', path: '/api/meet/thread?conversation=21&message=110', body: undefined }])
    expect(drawn().threads.get(110)).toEqual([111, 112, 113, 114, 115])
    expect(m.q('thread-more')).toBeNull()
    await m.click(m.q('thread-fewer'))
    expect(drawn().threads.get(110)).toEqual([114, 115])
    expect(m.q('thread-more')?.textContent).toBe('3 more replies')
    await m.unmount()
  })

  test('a thread meet could not read says so under the message, and pressing "N more replies" asks again', async () => {
    const { m, meet } = await pane()
    const thread = meet.thread
    let down = true
    meet.thread = async (...args) => {
      if (down) throw new Error('stand-in meet lost the connection')
      return thread.apply(meet, args)
    }
    await m.click(m.q('thread-more'))
    expect(m.q('thread-error')?.textContent).toContain('Chat could not be reached')
    expect(drawn().threads.get(110)).toEqual([114, 115])
    down = false
    await m.click(m.q('thread-more'))
    expect(m.q('thread-error')).toBeNull()
    expect(drawn().threads.get(110)).toEqual([111, 112, 113, 114, 115])
    await m.unmount()
  })

  test('a reply also sent to the channel is drawn in both places, and the copy in the line says so', async () => {
    const { m } = await pane()
    await m.click(m.q('thread-more'))
    const copies = [...document.querySelectorAll('[data-testid="entry"][data-id="113"]')]
    expect(copies).toHaveLength(2)
    const marked = copies.filter((el) => el.querySelector('[data-testid="also-in-channel"]') !== null)
    // Only the copy in the line carries the mark.
    expect(marked).toHaveLength(1)
    expect(marked[0]?.closest('[data-testid="thread"]')).toBeNull()
    expect(marked[0]?.textContent).toContain('also sent to the channel')
    await m.unmount()
  })

  test('a first message deleted while it held replies draws "Message deleted" and nothing else of it; its replies still show', async () => {
    const history = [said(110, 'sam', '', { deleted: true }), said(111, 'priya', 'Never mind, I found it.', { replyTo: 110 }), said(112, 'tessa', 'Glad you did.', { replyTo: 110 })]
    const { m } = await pane({ history })
    const gone = m.q('deleted-line')
    expect(gone?.textContent).toBe('Message deleted')
    const line = gone?.closest('[data-testid="entry"]') as HTMLElement
    // The line is the words and the thread under it: no author, no time, no Edit, Delete or Reply of its own.
    expect([...(line.querySelector('.msg-body')?.children ?? [])].map((el) => el.getAttribute('data-testid'))).toEqual(['deleted-line', 'thread'])
    expect(drawn().threads.get(110)).toEqual([111, 112])
    await m.unmount()
  })
})

describe('a reply whose first message is not on the page', () => {
  /** 55 plain messages after a first message, and a reply to it: the newest page of 50 does not reach the first message. */
  const far = (): StandInChatMessage[] => [
    said(5, 'priya', 'The very first thing said here.'),
    ...Array.from({ length: 55 }, (_, i) => said(10 + i, i % 2 === 0 ? 'sam' : 'priya', `Filler ${i}`)),
    said(100, 'sam', 'Answering the first thing, much later.', { replyTo: 5 }),
    said(101, 'sam', 'And one more on it.', { replyTo: 5 }),
    said(102, 'priya', 'And a third.', { replyTo: 5 }),
  ]

  test('it is drawn once, under "In reply to an earlier message", and never out of context in the line', async () => {
    const { m } = await pane({ history: far() })
    expect(m.q('thread-stub')?.textContent).toBe('In reply to an earlier message')
    expect(document.querySelectorAll('[data-testid="thread-stub"]')).toHaveLength(1)
    // Its replies are in the thread under the stub (the newest two) and none of the three is a line of the conversation.
    expect(drawn().threads.get(5)).toEqual([101, 102])
    expect(drawn().line).not.toContain(100)
    expect(drawn().line).not.toContain(101)
    await m.unmount()
  })

  test('"Show the whole thread" reads it from meet and brings the first message with it', async () => {
    const { m, calls } = await pane({ history: far() })
    await m.click(m.q('thread-more'))
    expect(calls.filter((c) => c.path.startsWith('/api/meet/thread'))).toHaveLength(1)
    expect(m.q('thread-stub')).toBeNull()
    expect(drawn().threads.get(5)).toEqual([5, 100, 101, 102])
    expect(m.text()).toContain('The very first thing said here.')
    await m.unmount()
  })

  test('a search hit in a reply opens the conversation with its thread opened out (?thread=)', async () => {
    const w = chatWorker({ history: { 21: far() } })
    const { ConversationPane } = await import('../src/client/Conversation')
    const m = await mount((h) => h(ConversationPane, { me: ME, scope: 'chat', convKey: 'chat:channel:21', openThread: 5, fromClosed: false, refreshes: 0, onChanged: () => undefined, go: () => undefined }))
    expect(w.calls.some((c) => c.path === '/api/meet/thread?conversation=21&message=5')).toBe(true)
    expect(drawn().threads.get(5)).toEqual([5, 100, 101, 102])
    await m.unmount()
  })
})

describe('Reply', () => {
  test('pressing Reply opens the box in reply mode: who it answers, "Also send to the channel" in a channel, and Cancel', async () => {
    const { m } = await pane()
    expect(m.q('reply-bar')).toBeNull()
    await m.click(m.all('msg-reply')[0] ?? null)
    expect(m.q('reply-bar')?.textContent).toContain('Replying to Priya')
    expect(m.q<HTMLInputElement>('reply-also')?.checked).toBe(false)
    expect(m.q('reply-bar')?.textContent).toContain('Also send to the channel')
    expect(m.q<HTMLTextAreaElement>('compose-text')?.placeholder).toBe('Reply to Priya')
    await m.click(m.q('reply-cancel'))
    expect(m.q('reply-bar')).toBeNull()
    expect(m.q<HTMLTextAreaElement>('compose-text')?.placeholder).toBe('Message #launch')
    await m.unmount()
  })

  test('a reply posts the message it answers, and the channel checkbox with it; the box goes back to a plain one after', async () => {
    const { m, meet } = await pane()
    await m.click(m.all('msg-reply')[0] ?? null)
    await m.click(m.q('reply-also'))
    await m.type(m.q('compose-text'), 'Replying with a thought')
    await m.submit(m.q('compose-text'))
    expect(meet.posted).toHaveLength(1)
    expect(meet.posted[0]).toMatchObject({ target: { conversationId: 21 }, text: 'Replying with a thought', replyTo: 110, alsoInChannel: true })
    expect(m.q('reply-bar')).toBeNull()
    await m.unmount()
  })

  test('a reply without the checkbox is only in its thread; a plain box still posts no reply', async () => {
    const { m, meet } = await pane()
    await m.click(m.all('msg-reply')[0] ?? null)
    await m.type(m.q('compose-text'), 'Only in the thread')
    await m.submit(m.q('compose-text'))
    expect(meet.posted[0]?.replyTo).toBe(110)
    expect(meet.posted[0]?.alsoInChannel).toBeUndefined()
    await m.type(m.q('compose-text'), 'A plain post')
    await m.submit(m.q('compose-text'))
    expect(meet.posted).toHaveLength(2)
    expect(meet.posted[1]?.replyTo).toBeUndefined()
    expect(meet.posted[1]?.alsoInChannel).toBeUndefined()
    await m.unmount()
  })

  test('a reply meet refused keeps the words and the reply mode, and sends again with the same key: it posts once', async () => {
    const { m, meet } = await pane()
    await m.click(m.all('msg-reply')[0] ?? null)
    await m.type(m.q('compose-text'), 'Too fast')
    meet.script.post.push('limit')
    await m.submit(m.q('compose-text'))
    expect(meet.posted).toHaveLength(0)
    expect(m.q('reply-bar')).not.toBeNull()
    expect(m.q<HTMLTextAreaElement>('compose-text')?.value).toBe('Too fast')
    await m.submit(m.q('compose-text'))
    expect(meet.posted).toHaveLength(1)
    expect(meet.posted[0]?.replyTo).toBe(110)
    await m.unmount()
  })

  test('the reply that went is in its thread, and the first message counts it', async () => {
    const { m } = await pane()
    await m.click(m.all('msg-reply')[0] ?? null)
    await m.type(m.q('compose-text'), 'My own reply')
    await m.submit(m.q('compose-text'))
    await m.tick(300)
    expect(m.q('thread-more')?.textContent).toBe('4 more replies')
    expect(drawn().threads.get(110)?.at(-1)).toBeGreaterThan(116)
    await m.unmount()
  })
})

describe('a reply that arrives while the conversation is open', () => {
  test('raises the count of the first message it answers, and shows as the newest of its thread', async () => {
    const { m, meet, node } = await pane()
    expect(m.q('thread-more')?.textContent).toBe('3 more replies')
    // Someone else's reply arrives (here the stand-in's own post, as Tessa); the page is told, and reads the conversation again.
    await meet.post({ ...(await import('./signed-in')).OWNER_SIGNED_IN }, { key: 'k'.repeat(20), target: { conversationId: 21 }, text: 'A late reply', replyTo: 112 })
    await m.render(node(1), 400)
    expect(m.q('thread-more')?.textContent).toBe('4 more replies')
    expect(drawn().threads.get(110)?.at(-1)).toBeGreaterThan(116)
    expect(m.text()).toContain('A late reply')
    await m.unmount()
  })

  test('an open thread takes it in too, without being pressed again', async () => {
    const { m, meet, node } = await pane()
    await m.click(m.q('thread-more'))
    expect(drawn().threads.get(110)).toHaveLength(5)
    await meet.post((await import('./signed-in')).OWNER_SIGNED_IN, { key: 'j'.repeat(20), target: { conversationId: 21 }, text: 'Another one', replyTo: 111 })
    await m.render(node(1), 500)
    expect(drawn().threads.get(110)).toHaveLength(6)
    await m.unmount()
  })
})

describe('what a thread does to the rest of the conversation', () => {
  test('a direct message offers Reply with no channel checkbox', async () => {
    const history = { 11: [said(110, 'priya', 'Do you have a minute?'), said(111, 'tessa', 'Yes.', { replyTo: 110 })] }
    chatWorker({ history })
    const { ConversationPane } = await import('../src/client/Conversation')
    const m = await mount((h) => h(ConversationPane, { me: ME, scope: 'chat', convKey: 'priya@northfield.example', fromClosed: false, refreshes: 0, onChanged: () => undefined, go: () => undefined }))
    expect(drawn().threads.get(110)).toEqual([111])
    await m.click(m.q('msg-reply'))
    expect(m.q('reply-bar')?.textContent).toContain('Replying to Priya')
    expect(m.q('reply-also')).toBeNull()
    await m.unmount()
  })

  test('deleting a reply takes one off the count', async () => {
    const { m } = await pane()
    // 115 is the newest reply of 110; Priya wrote it and the person is the owner, so Delete is there.
    const reply = document.querySelector('[data-testid="entry"][data-id="115"]') as HTMLElement
    await m.click(reply.querySelector('[data-testid="msg-delete"]'))
    await m.click(reply.querySelector('[data-testid="ask-yes"]'), 300)
    expect(m.q('thread-more')?.textContent).toBe('2 more replies')
    expect(drawn().threads.get(110)).toEqual([113, 114])
    await m.unmount()
  })
})

describe('the rules, on literal messages', () => {
  const chat = (id: number, over: Partial<ChatMessage> = {}): Entry => ({ kind: 'chat', key: `chat:21:${id}`, at: id, message: { id, conversationId: 21, authorName: 'Priya', mine: false, at: id, text: `m${id}`, edited: false, ...over } })

  test('a reply is not a line of the conversation unless it was also sent there; a first message keeps the replies it has', () => {
    const entries = [chat(1), chat(2, { replyTo: 1 }), chat(3, { replyTo: 1, alsoInChannel: true }), chat(4)]
    const out = layoutThreads(entries)
    expect(out.entries.map((e) => e.message.id)).toEqual([1, 3, 4])
    expect(out.infos.get('chat:21:1')?.replies.map((r) => r.id)).toEqual([2, 3])
    expect(out.infos.get('chat:21:4')).toBeUndefined()
  })

  test('the count is at least what meet said and at least what the page holds', () => {
    const held = layoutThreads([chat(1, { replyCount: 7 }), chat(2, { replyTo: 1 })]).infos.get('chat:21:1')
    expect(held?.total).toBe(7)
    expect(held ? moreReplies(held.total - shownReplies(held).length) : '').toBe('6 more replies')
    const raised = layoutThreads([chat(1, { replyCount: 1 }), chat(2, { replyTo: 1 }), chat(3, { replyTo: 1 })]).infos.get('chat:21:1')
    expect(raised?.total).toBe(2)
    expect(moreReplies(1)).toBe('1 more reply')
  })

  test('replies of a first message that is not held are drawn once, as one stub, wherever the first of them is', () => {
    const out = layoutThreads([chat(10, { replyTo: 3 }), chat(11), chat(12, { replyTo: 3 }), chat(13, { replyTo: 4 })])
    expect(out.entries.map((e) => e.message.id)).toEqual([10, 11, 13])
    expect(out.infos.get('chat:21:10')?.orphan).toBe(true)
    expect(out.infos.get('chat:21:10')?.replies.map((r) => r.id)).toEqual([10, 12])
    expect(out.infos.get('chat:21:13')?.orphan).toBe(true)
  })

  test('a snippet is one line cut around the first word that matched, with every matching word marked', () => {
    const runs = snippetOf(`${'a '.repeat(80)}the Footer links are broken\nagain ${'b '.repeat(80)}`, 'footer links')
    const hits = runs.filter((r) => r.hit).map((r) => r.text.toLowerCase())
    expect(hits).toEqual(['footer', 'links'])
    const text = runs.map((r) => r.text).join('')
    expect(text.startsWith('…')).toBe(true)
    expect(text.includes('\n')).toBe(false)
    expect(text.length).toBeLessThan(140)
    expect(snippetOf('short', '').map((r) => r.text).join('')).toBe('short')
  })
})

void priya
