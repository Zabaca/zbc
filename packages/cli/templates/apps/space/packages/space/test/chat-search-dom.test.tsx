// Searching chat in the space, as a browser runs it in a stand-in DOM over the Worker's own functions and a stand-in meet: the box gains Chat as a source beside email (a group of its own, the conversation each hit is
// in, who wrote it, the line it matched in), a hit opens its conversation and its thread, Load more pages with `before`, the note while older messages are still indexed, meet's own words when it refuses, and a
// conversation's own search field. The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConversationsScreen } from '../src/client/Conversations'
import { type ChatSearchState, chatNamesOf } from '../src/client/ChatSearch'
import type { MeetMessage } from '@space/workspace'
import { NOW, ME, chatWorker, mount, realFetch, said } from './threads-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const history = () => ({
  21: [
    said(100, 'priya', 'Can someone check the footer links?'),
    said(101, 'sam', 'The footer links all work on my side.', { replyTo: 100 }),
    said(102, 'tessa', 'Nothing else to say here.'),
    ...Array.from({ length: 24 }, (_, i) => said(200 + i, 'sam', `Banner number ${i}`)),
  ],
  11: [said(300, 'priya', 'Did you see the footer on the phone?')],
})

async function container(scope: 'mail' | 'chat') {
  const w = chatWorker({ history: history() })
  const { Conversations } = await import('../src/client/Conversations')
  const went: string[] = []
  const m = await mount((h) => h(Conversations, { scope, me: ME, pathname: scope === 'mail' ? '/inbox' : '/meet', search: '', go: (p: string) => went.push(p) }))
  const search = async (words: string) => {
    await m.type(m.q('search'), words)
    // The box waits a moment after the typing stops.
    await m.tick(700)
  }
  return { ...w, m, went, search }
}

describe('the space’s box searches chat too', () => {
  test('in the Inbox, words of three letters or more bring a Chat group beside Email: each hit with its conversation, who wrote it, the line, and the words marked', async () => {
    const w = await container('mail')
    expect(w.m.q('search')?.getAttribute('aria-label')).toBe('Search email and chat')
    await w.search('footer')
    expect(w.meet.searched).toEqual([{ words: 'footer' }])
    expect(w.m.q('chat-results')?.querySelector('h2')?.textContent).toContain('Chat')
    // Newest first: the direct message (300), the reply (101), the first message (100).
    const hits = w.m.all('chat-hit')
    expect(hits.map((h) => h.getAttribute('data-id'))).toEqual(['300', '101', '100'])
    expect(w.m.all('chat-hit-where').map((el) => el.textContent)).toEqual(['Priya Natarajan', '# launch', '# launch'])
    expect(w.m.all('chat-hit-author').map((el) => el.textContent)).toEqual(['Priya', 'Sam, in a thread', 'Priya'])
    expect(hits[2]?.querySelector('mark')?.textContent?.toLowerCase()).toBe('footer')
    expect(hits[2]?.querySelector('.row-sub')?.textContent).toBe('Can someone check the footer links?')
    // The email group is the inbox's, and is there as it was.
    expect(w.m.q('results')?.textContent).toContain('Email')
    await w.m.unmount()
  })

  test('a hit opens its conversation, and the thread when it is a reply; the Inbox’s own search is asked as before', async () => {
    const w = await container('mail')
    await w.search('footer')
    expect(w.calls.some((c) => c.path === '/api/search?q=footer')).toBe(true)
    const hits = w.m.all('chat-hit')
    expect(hits.map((h) => h.getAttribute('href'))).toEqual(['/meet/priya%40northfield.example', '/meet/chat%3Achannel%3A21?thread=100', '/meet/chat%3Achannel%3A21'])
    await w.m.click(hits[1] ?? null)
    expect(w.went).toEqual(['/meet/chat%3Achannel%3A21?thread=100'])
    await w.m.unmount()
  })

  test('fewer than three letters are not sent to chat; the inbox’s search is asked as it was', async () => {
    const w = await container('mail')
    await w.search('fo')
    expect(w.meet.searched).toEqual([])
    expect(w.m.q('chat-results')).toBeNull()
    expect(w.calls.some((c) => c.path === '/api/search?q=fo')).toBe(true)
    await w.m.unmount()
  })

  test('Load more asks for the page before the oldest hit and adds it, once', async () => {
    const w = await container('mail')
    await w.search('banner')
    expect(w.m.all('chat-hit')).toHaveLength(20)
    expect(w.m.q('chat-results')?.querySelector('h2')?.textContent).toContain('20+ found')
    const oldest = w.m.all('chat-hit').at(-1)?.getAttribute('data-id')
    await w.m.click(w.m.q('chat-more'), 300)
    expect(w.meet.searched.at(-1)).toEqual({ words: 'banner', before: Number(oldest) })
    expect(w.m.all('chat-hit')).toHaveLength(24)
    expect(w.m.q('chat-more')).toBeNull()
    await w.m.unmount()
  })

  test('where meet refuses the words, its words are shown and no hit is', async () => {
    const w = await container('mail')
    w.meet.search = async () => ({ ok: false, kind: 'refused', reason: 'bad-request', message: 'Search for at least three letters.' })
    await w.search('footer')
    expect(w.m.q('chat-say')?.textContent).toBe('Search for at least three letters.')
    expect(w.m.all('chat-hit')).toHaveLength(0)
    await w.m.unmount()
  })

  test('while older messages are still being indexed the results say so, beside what was found', async () => {
    const w = await container('mail')
    const asked = w.meet.search
    w.meet.search = async (...args) => {
      const got = await asked.apply(w.meet, args)
      return got.ok ? { ok: true, value: { ...got.value, indexing: true } } : got
    }
    await w.search('footer')
    expect(w.m.q('chat-indexing')?.textContent).toBe('Still indexing older messages; newer ones are here.')
    expect(w.m.all('chat-hit')).toHaveLength(3)
    await w.m.unmount()
  })

  test('no match is said, with the words searched for', async () => {
    const w = await container('mail')
    await w.search('zebra')
    expect(w.m.q('chat-none')?.textContent).toBe('No messages match “zebra”.')
    await w.m.unmount()
  })

  test('in Meet the box is for chat alone: the same group, none of the inbox’s, and a word on what is too short', async () => {
    const w = await container('chat')
    expect(w.m.q('search')?.getAttribute('aria-label')).toBe('Search chat')
    await w.search('fo')
    expect(w.m.q('search-note')?.textContent).toBe('Type at least 3 letters to search chat.')
    await w.search('footer')
    expect(w.m.q('search-note')).toBeNull()
    expect(w.m.all('chat-hit')).toHaveLength(3)
    // Meet's list holds the conversations, so nothing more is read to name them, and no email is searched.
    expect(w.m.all('chat-hit-where').map((el) => el.textContent)).toEqual(['Priya Natarajan', '# launch', '# launch'])
    expect(w.calls.some((c) => c.path.startsWith('/api/search'))).toBe(false)
    await w.m.unmount()
  })
})

describe('a conversation’s own search', () => {
  async function opened(key: string) {
    const w = chatWorker({ history: history() })
    const { ConversationPane } = await import('../src/client/Conversation')
    const m = await mount((h) => h(ConversationPane, { me: ME, scope: 'chat', convKey: key, fromClosed: false, refreshes: 0, onChanged: () => undefined, go: () => undefined }))
    return { ...w, m }
  }

  test('asks meet for that conversation alone, and draws the same rows without naming the conversation', async () => {
    const w = await opened('chat:channel:21')
    expect(w.m.q('convo-search')).toBeNull()
    await w.m.click(w.m.q('convo-search-open'))
    await w.m.type(w.m.q('convo-search-input'), 'footer')
    await w.m.tick(700)
    expect(w.meet.searched).toEqual([{ words: 'footer', conversationId: 21 }])
    const hits = w.m.all('chat-hit')
    expect(hits.map((h) => h.getAttribute('data-id'))).toEqual(['101', '100'])
    expect(w.m.q('convo-search')?.querySelector('[data-testid="chat-hit-author"]')).toBeNull()
    expect(w.m.all('chat-hit-where').map((el) => el.textContent)).toEqual(['Sam', 'Priya'])
    await w.m.unmount()
  })

  test('a hit in a reply opens its thread out and closes the search; Escape closes it too', async () => {
    const w = await opened('chat:channel:21')
    await w.m.click(w.m.q('convo-search-open'))
    await w.m.type(w.m.q('convo-search-input'), 'footer')
    await w.m.tick(700)
    const reply = w.m.all('chat-hit').find((h) => h.getAttribute('data-reply') === '100')
    await w.m.click(reply ?? null, 400)
    expect(w.m.q('convo-search')).toBeNull()
    expect(w.calls.some((c) => c.path === '/api/meet/thread?conversation=21&message=100')).toBe(true)
    await w.m.click(w.m.q('convo-search-open'))
    expect(w.m.q('convo-search')).not.toBeNull()
    await w.m.click(w.m.q('convo-search-close'))
    expect(w.m.q('convo-search')).toBeNull()
    await w.m.unmount()
  })

  test('a direct message has it too, and under three letters nothing is asked', async () => {
    const w = await opened('priya@northfield.example')
    await w.m.click(w.m.q('convo-search-open'))
    await w.m.type(w.m.q('convo-search-input'), 'fo')
    await w.m.tick(500)
    expect(w.meet.searched).toEqual([])
    expect(w.m.q('convo-search-note')?.textContent).toBe('Type at least 3 letters to search.')
    await w.m.unmount()
  })
})

describe('the Chat group on the page, drawn from literal state', () => {
  const hit = (id: number, over: Partial<MeetMessage> = {}): MeetMessage => ({ id, conversationId: 21, authorId: 'p-priya', authorName: 'Priya', text: 'Staging is up, please click through the booking form.', at: NOW, editedAt: null, mine: false, ...over })
  const state = (over: Partial<ChatSearchState> = {}): ChatSearchState => ({ query: 'booking', hits: [hit(5)], more: false, indexing: false, searching: false, loadingMore: false, say: null, ...over })
  const names = chatNamesOf([{ type: 'channel', key: 'chat:channel:21', conversationId: 21, name: 'launch', privacy: 'open', memberCount: 4, at: NOW, came: 'chat', text: '', unread: 0, lastBy: 'them' }])
  const screen = (chat: ChatSearchState | null) =>
    renderToStaticMarkup(
      <ConversationsScreen me={ME} scope="chat" now={NOW} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="booking" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} chatSearch={{ state: chat, names, onMore: () => undefined }} />,
    )

  test('the group, a hit’s conversation, and the line with the words marked', () => {
    const html = screen(state())
    expect(html).toContain('data-testid="chat-results"')
    expect(html).toContain('# launch')
    expect(html).toContain('<mark>booking</mark>')
    expect(html).toContain('href="/meet/chat%3Achannel%3A21"')
    expect(html).not.toContain('chat-indexing')
    expect(html).not.toContain('chat-more')
  })

  test('the indexing note, Load more and a refusal each only when they are so; the plain list is back when nothing is searched', () => {
    expect(screen(state({ indexing: true }))).toContain('Still indexing older messages; newer ones are here.')
    expect(screen(state({ more: true }))).toContain('data-testid="chat-more"')
    const refused = screen(state({ hits: [], say: 'Search for at least three letters.' }))
    expect(refused).toContain('Search for at least three letters.')
    expect(refused).not.toContain('chat-hit"')
    expect(screen(null)).not.toContain('chat-results')
    expect(screen(null)).toContain('data-testid="rows"')
  })
})
