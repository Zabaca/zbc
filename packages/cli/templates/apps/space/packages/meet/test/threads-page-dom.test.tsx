// Threads on the guests' page, as a browser runs it in a stand-in DOM: the whole page (Workspace) over a fake guests' door (answering as the server's threads do, test/threads.test.ts) and a fake socket the test pushes
// changes down. A reply is drawn one level in under the message it answers with a "Reply" control; the newest two show and "N more replies" reads the thread; the composer in reply mode sends `replyTo` and never
// `alsoInRoom`; a live reply raises the count; a first message deleted while it holds replies reads "Message deleted"; a reply whose first message is older than the history hangs under a stub that reads the thread.
// The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Change, WMessage } from '../src/workspace-model'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const realFetch = globalThis.fetch
const realSocket = globalThis.WebSocket
const ORIGIN = 'https://space.northfield.example'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
  globalThis.WebSocket = realSocket
})

const NAMES = { dana: 'Dana Reyes', tessa: 'Tessa Brooks', priya: 'Priya Natarajan' }
const AT = Date.UTC(2026, 11, 9, 15, 0, 0)
/** A message of the Acme channel, as the server sends it. */
const m = (id: number, who: keyof typeof NAMES, text: string, extra: Partial<WMessage> = {}): WMessage => ({ id, conv: 1, person: who, name: NAMES[who], text, at: AT + id * 60_000, editedAt: null, ...extra })

/** The server's count: a first message carries how many replies it holds. */
const withCounts = (all: WMessage[]): WMessage[] =>
  all.map((x) => {
    const n = x.replyTo === undefined ? all.filter((y) => y.replyTo === x.id).length : 0
    return n > 0 ? { ...x, replyCount: n } : x
  })

/** A first message with five replies, and a message nobody has answered. */
const kickoff = (): WMessage[] => [
  m(1, 'tessa', 'Kickoff is Tuesday at ten.'),
  m(2, 'priya', 'I can bring the site plans.', { replyTo: 1 }),
  m(3, 'tessa', 'Please do.', { replyTo: 1 }),
  m(4, 'priya', 'Do we need the permit list?', { replyTo: 1 }),
  m(5, 'tessa', 'Yes, the permit list too.', { replyTo: 1 }),
  m(6, 'priya', 'Printing both now.', { replyTo: 1 }),
  m(7, 'tessa', 'Anything else before Tuesday?'),
]

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  static instances: FakeSocket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
    queueMicrotask(() => {
      this.readyState = 1
      this.onopen?.()
    })
  }
  send() {}
  close() {
    this.readyState = 3
  }
}

async function mount(stored: WMessage[], o: { lastRead?: number; unread?: number; after?: number } = {}) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { default: Workspace } = await import('../src/web/workspace/Workspace')
  /** What the server holds of the conversation (change it to change what the page's next read answers), and every request the page made. */
  const world = { stored, asked: [] as Array<{ method: string; path: string; body: Record<string, unknown> | null }> }
  const newest = Math.max(...stored.map((x) => x.id))
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), ORIGIN)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    world.asked.push({ method, path: url.pathname, body })
    const path = url.pathname.replace('/w/api', '')
    if (path === '/bootstrap')
      return json({
        me: { id: 'dana', name: NAMES.dana, email: 'dana@harbor.example', kind: 'guest', owner: false, nudgesOff: false, privacyAcked: true },
        people: Object.entries(NAMES).map(([id, name]) => ({ id, name, kind: id === 'dana' ? 'guest' : 'teammate', status: 'active', invited: false })),
        conversations: [{ id: 1, kind: 'channel', name: 'Acme', privacy: 'private', createdBy: 'tessa', members: ['dana', 'tessa', 'priya'], unread: o.unread ?? 0, lastRead: o.lastRead ?? newest, last: { id: newest, at: AT + newest * 60_000 } }],
        browse: [],
        seq: 10,
        site: { company: 'Northfield Works', owner: { name: 'Tessa Brooks', address: 'tessa@northfield.example' } },
      })
    if (path === '/ticket') return json({ ticket: 'ticket' })
    // The history is a page: only what is newer than `after`, with the counts of the whole conversation.
    if (path === '/conversations/1/messages' && method === 'GET') return json({ messages: withCounts(world.stored).filter((x) => x.id > (o.after ?? 0)), more: (o.after ?? 0) > 0 })
    if (path === '/conversations/1/messages' && method === 'POST') {
      const to = world.stored.find((x) => x.id === body?.replyTo)
      if (body?.replyTo !== undefined && !to) return json({ error: 'There is no such message.' }, 404)
      const made = m(Math.max(...world.stored.map((x) => x.id)) + 1, 'dana', String(body?.text), to ? { replyTo: to.replyTo ?? to.id } : {})
      world.stored.push(made)
      return json({ message: made }, 201)
    }
    const thread = /^\/conversations\/1\/thread\/(\d+)$/.exec(path)
    if (thread && method === 'GET') {
      const at = world.stored.find((x) => x.id === Number(thread[1]))
      if (!at) return json({ error: 'There is no such message.' }, 404)
      const root = at.replyTo ?? at.id
      return json({ messages: withCounts(world.stored).filter((x) => x.id === root || x.replyTo === root) })
    }
    const one = /^\/messages\/(\d+)$/.exec(path)
    if (one && method === 'DELETE') {
      const id = Number(one[1])
      const holds = world.stored.some((x) => x.replyTo === id)
      world.stored = holds ? world.stored.map((x) => (x.id === id ? { ...x, text: '', deleted: true as const } : x)) : world.stored.filter((x) => x.id !== id)
      return json({ ok: true })
    }
    if (path.endsWith('/read')) return json({ ok: true })
    return json({ error: 'Not found' }, 404)
  }) as typeof fetch
  FakeSocket.instances = []
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  ;(window as unknown as { WebSocket: unknown }).WebSocket = FakeSocket

  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.getElementById('root') as HTMLElement)
  await act(async () => {
    root.render(createElement(Workspace))
    await sleep(250)
  })
  let seq = 10
  /** A change arriving over the socket, numbered after the last. */
  const push = async <K extends Change['kind']>(kind: K, data: Extract<Change, { kind: K }>['data']) => {
    const change = { seq: ++seq, at: AT, kind, data } as Change
    await act(async () => {
      FakeSocket.instances.at(-1)?.onmessage?.({ data: JSON.stringify({ t: 'change', change }) })
      await sleep(30)
    })
  }

  const q = <T extends Element = HTMLElement>(testid: string) => document.querySelector(`[data-testid="${testid}"]`) as T | null
  const all = (testid: string) => [...document.querySelectorAll(`[data-testid="${testid}"]`)] as HTMLElement[]
  const click = async (el: Element | null | undefined) => {
    if (!el) throw new Error('nothing to click')
    await act(async () => {
      ;(el as HTMLElement).click()
      await sleep(120)
    })
  }
  const type = async (el: Element | null, value: string) => {
    if (!el) throw new Error('nothing to type in')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(10)
    })
  }
  const words = (el: Element | null | undefined) => el?.querySelector('.msg-text')?.textContent ?? null
  /** The top-level lines, in order: the words of each. */
  const lines = () => all('ws-row').flatMap((li) => [...li.children].filter((c) => c.getAttribute('data-testid') === 'ws-message').map((c) => words(c)))
  /** The replies drawn under the first message `root`, in order. */
  const replies = (rootId: number) => [...(document.querySelector(`[data-testid="thread"][data-root="${rootId}"]`)?.querySelectorAll('[data-testid="ws-reply"]') ?? [])].map((r) => words(r))
  const messageEl = (id: number) => document.querySelector(`[data-testid="ws-message"][data-id="${id}"]`) as HTMLElement | null
  const replyButtonOf = (id: number) => messageEl(id)?.querySelector('[data-testid="msg-reply"]') as HTMLElement | null
  const posted = () => world.asked.filter((a) => a.method === 'POST' && a.path.endsWith('/conversations/1/messages')).map((a) => a.body)
  const threadCalls = () => world.asked.filter((a) => a.path.includes('/thread/')).map((a) => `${a.method} ${a.path}`)
  return { world, push, q, all, click, type, words, lines, replies, messageEl, replyButtonOf, posted, threadCalls, send: () => click(q('ws-send')), unmount: () => act(async () => root.unmount()) }
}

describe('a reply is drawn under the message it answers', () => {
  test('the replies are not lines of their own, the newest two show under their first message, and every message offers Reply', async () => {
    const page = await mount(kickoff())
    expect(page.lines()).toEqual(['Kickoff is Tuesday at ten.', 'Anything else before Tuesday?'])
    expect(page.replies(1)).toEqual(['Yes, the permit list too.', 'Printing both now.'])
    // Only the answered message has a thread under it; both lines and the replies carry "Reply".
    expect(page.all('thread')).toHaveLength(1)
    for (const id of [1, 5, 6, 7]) expect(page.replyButtonOf(id)?.textContent).toBe('Reply')
    await page.unmount()
  })

  test('"N more replies" counts the replies not shown, reads the thread with the thread call and then shows every reply in place', async () => {
    const page = await mount(kickoff())
    expect(page.q('more-replies')?.textContent).toBe('3 more replies')
    expect(page.threadCalls()).toEqual([])
    await page.click(page.q('more-replies'))
    expect(page.threadCalls()).toEqual(['GET /w/api/conversations/1/thread/1'])
    expect(page.replies(1)).toEqual(['I can bring the site plans.', 'Please do.', 'Do we need the permit list?', 'Yes, the permit list too.', 'Printing both now.'])
    expect(page.q('more-replies')).toBeNull()
    // Folded again on request.
    await page.click(page.q('fewer-replies'))
    expect(page.replies(1)).toEqual(['Yes, the permit list too.', 'Printing both now.'])
    expect(page.q('more-replies')?.textContent).toBe('3 more replies')
    await page.unmount()
  })

  test('one reply not shown reads "1 more reply"', async () => {
    const page = await mount([m(1, 'tessa', 'First'), m(2, 'priya', 'a', { replyTo: 1 }), m(3, 'priya', 'b', { replyTo: 1 }), m(4, 'priya', 'c', { replyTo: 1 })])
    expect(page.q('more-replies')?.textContent).toBe('1 more reply')
    await page.unmount()
  })

  test('a reply also sent to the channel is a line of its own, marked, as well as a reply in its thread', async () => {
    const page = await mount([m(1, 'tessa', 'Delivery is Friday.'), m(2, 'priya', 'Friday morning, to the side gate.', { replyTo: 1, alsoInRoom: true }), m(3, 'tessa', 'Thanks.')])
    expect(page.lines()).toEqual(['Delivery is Friday.', 'Friday morning, to the side gate.', 'Thanks.'])
    expect(page.replies(1)).toEqual(['Friday morning, to the side gate.'])
    expect(page.all('also-in-room').map((x) => x.textContent)).toEqual(['also sent to the channel'])
    await page.unmount()
  })
})

describe('replying', () => {
  test('Reply puts the composer in reply mode, names who is answered, and sends replyTo with no alsoInRoom; the reply shows under its message at once', async () => {
    const page = await mount(kickoff())
    await page.click(page.replyButtonOf(7))
    expect(page.q('replying')?.textContent).toBe('Replying to Tessa BrooksCancel')
    expect(page.q<HTMLTextAreaElement>('ws-input')?.placeholder).toBe('Reply to Tessa Brooks')
    await page.type(page.q('ws-input'), 'Just the keys.')
    await page.send()
    expect(page.posted()).toEqual([{ text: 'Just the keys.', replyTo: 7 }])
    expect(page.replies(7)).toEqual(['Just the keys.'])
    // Not a line of its own, and reply mode is over.
    expect(page.lines()).toEqual(['Kickoff is Tuesday at ten.', 'Anything else before Tuesday?'])
    expect(page.q('replying')).toBeNull()
    expect(page.q<HTMLTextAreaElement>('ws-input')?.placeholder).toBe('Message #Acme')
    await page.unmount()
  })

  test('a reply to a reply goes to the first message of the thread, and Cancel leaves reply mode so the next send is an ordinary message', async () => {
    const page = await mount(kickoff())
    await page.click(page.replyButtonOf(6))
    expect(page.q('replying')?.textContent).toContain('Replying to Priya Natarajan')
    await page.type(page.q('ws-input'), 'Thanks both.')
    await page.send()
    await page.click(page.replyButtonOf(7))
    await page.click(page.q('reply-cancel'))
    expect(page.q('replying')).toBeNull()
    await page.type(page.q('ws-input'), 'Hello all.')
    await page.send()
    expect(page.posted()).toEqual([{ text: 'Thanks both.', replyTo: 1 }, { text: 'Hello all.' }])
    expect(page.lines().at(-1)).toBe('Hello all.')
    // The count went up with the reply: five replies and now six, two shown.
    expect(page.q('more-replies')?.textContent).toBe('4 more replies')
    await page.unmount()
  })

  test('a refused reply keeps the words and the reply mode, and says the server’s words', async () => {
    const page = await mount(kickoff())
    await page.click(page.replyButtonOf(7))
    page.world.stored = page.world.stored.filter((x) => x.id !== 7)
    await page.type(page.q('ws-input'), 'Too late.')
    await page.send()
    expect(page.q('ws-error')?.textContent).toBe('There is no such message.')
    expect(page.q<HTMLTextAreaElement>('ws-input')?.value).toBe('Too late.')
    expect(page.q('replying')).not.toBeNull()
    await page.unmount()
  })
})

describe('a reply arriving live', () => {
  test('raises the count on the first message it answers, once, and shows under it', async () => {
    const page = await mount(kickoff())
    expect(page.q('more-replies')?.textContent).toBe('3 more replies')
    const reply = m(8, 'priya', 'Also bring tape.', { replyTo: 1 })
    await page.push('message', { conv: 1, message: reply })
    expect(page.q('more-replies')?.textContent).toBe('4 more replies')
    expect(page.replies(1)).toEqual(['Printing both now.', 'Also bring tape.'])
    // The same message again (a catch-up after the push) adds nothing.
    await page.push('message', { conv: 1, message: reply })
    expect(page.q('more-replies')?.textContent).toBe('4 more replies')
    // A message nobody had answered gets its first reply, and its thread appears; the reply is no line of its own.
    await page.push('message', { conv: 1, message: m(9, 'priya', 'Nothing else.', { replyTo: 7 }) })
    expect(page.replies(7)).toEqual(['Nothing else.'])
    expect(page.lines()).toEqual(['Kickoff is Tuesday at ten.', 'Anything else before Tuesday?'])
    await page.unmount()
  })

  test('a reply that was unread when the conversation opened has the "New" line before it, inside its thread', async () => {
    const page = await mount([m(1, 'tessa', 'Kickoff is Tuesday at ten.'), m(2, 'priya', 'On it.', { replyTo: 1 }), m(3, 'tessa', 'Great.', { replyTo: 1 })], { lastRead: 2, unread: 1 })
    expect(page.all('new-line')).toHaveLength(1)
    expect(page.q('new-line')?.closest('[data-testid="ws-reply"]')?.getAttribute('data-id')).toBe('3')
    await page.unmount()
  })

  test('a reply deleted live leaves its first message one reply short', async () => {
    const page = await mount(kickoff())
    await page.push('delete', { conv: 1, id: 6, author: 'priya' })
    expect(page.q('more-replies')?.textContent).toBe('2 more replies')
    expect(page.replies(1)).toEqual(['Do we need the permit list?', 'Yes, the permit list too.'])
    await page.unmount()
  })
})

describe('a first message deleted while it holds replies', () => {
  test('reads "Message deleted" in muted style with no name, words, Edit, Delete or Reply, and its replies still show under it', async () => {
    const page = await mount([m(1, 'tessa', '', { deleted: true }), m(2, 'priya', 'Understood, thanks.', { replyTo: 1 }), m(3, 'tessa', 'Next topic.')])
    const gone = page.messageEl(1)
    expect(gone?.textContent).toBe('Message deleted')
    expect(gone?.className).toContain('ws-msg-deleted')
    for (const id of ['msg-edit', 'msg-delete', 'msg-reply']) expect(gone?.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(gone?.querySelector('.msg-name')).toBeNull()
    expect(page.replies(1)).toEqual(['Understood, thanks.'])
    await page.unmount()
  })

  test('a live edit marked deleted blanks the words and keeps the line; with no reply left it is not drawn at all', async () => {
    const page = await mount([m(1, 'tessa', 'Kickoff is Tuesday at ten.'), m(2, 'priya', 'On it.', { replyTo: 1 }), m(3, 'tessa', 'Next topic.')])
    await page.push('edit', { conv: 1, id: 1, text: '', editedAt: AT, deleted: true })
    expect(page.messageEl(1)?.textContent).toBe('Message deleted')
    expect(page.replies(1)).toEqual(['On it.'])
    await page.push('delete', { conv: 1, id: 2, author: 'priya' })
    expect(page.messageEl(1)).toBeNull()
    expect(page.lines()).toEqual(['Next topic.'])
    await page.unmount()
  })

  test('a guest deleting their own first message that holds replies keeps its line as "Message deleted"; one with none goes', async () => {
    const page = await mount([m(1, 'dana', 'Can someone send the permit list?'), m(2, 'tessa', 'Sending it now.', { replyTo: 1 }), m(3, 'dana', 'Thanks!')])
    await page.click(page.messageEl(1)?.querySelector('[data-testid="msg-delete"]'))
    await page.click(page.q('msg-delete-yes'))
    expect(page.messageEl(1)?.textContent).toBe('Message deleted')
    expect(page.replies(1)).toEqual(['Sending it now.'])
    await page.click(page.messageEl(3)?.querySelector('[data-testid="msg-delete"]'))
    await page.click(page.q('msg-delete-yes'))
    expect(page.messageEl(3)).toBeNull()
    await page.unmount()
  })
})

describe('a reply whose first message is older than the history held', () => {
  // The history page holds only what is newer than message 5: the first message and its early reply are on the server.
  const conversation = () => [m(1, 'tessa', 'The very first plan.'), m(2, 'priya', 'Early reply.', { replyTo: 1 }), m(10, 'tessa', 'Later topic.'), m(11, 'priya', 'Back to the plan: it needs a second look.', { replyTo: 1 }), m(12, 'tessa', 'Agreed.')]

  test('hangs under a one-line stub; opening it reads the thread and shows the first message above its replies, not among the history', async () => {
    const page = await mount(conversation(), { after: 5 })
    expect(page.lines()).toEqual(['Later topic.', 'Agreed.'])
    expect(page.q('earlier-message')?.textContent).toBe('In reply to an earlier message')
    expect(page.q('earlier-message')?.tagName).toBe('BUTTON')
    expect(page.replies(1)).toEqual(['Back to the plan: it needs a second look.'])
    expect(page.messageEl(1)).toBeNull()
    await page.click(page.q('earlier-message'))
    expect(page.threadCalls()).toEqual(['GET /w/api/conversations/1/thread/1'])
    expect(page.words(page.messageEl(1))).toBe('The very first plan.')
    expect(page.replies(1)).toEqual(['Early reply.', 'Back to the plan: it needs a second look.'])
    // The stub is a label now, and the first message is not one of the history's lines.
    expect(page.q('earlier-message')?.tagName).toBe('SPAN')
    expect(page.lines()).toEqual(['Later topic.', 'Agreed.'])
    await page.unmount()
  })

  test('a live reply to such a message hangs under the same stub', async () => {
    const page = await mount(conversation(), { after: 5 })
    await page.push('message', { conv: 1, message: m(13, 'priya', 'One more thing on the plan.', { replyTo: 1 }) })
    expect(page.all('earlier-message')).toHaveLength(1)
    expect(page.replies(1)).toEqual(['Back to the plan: it needs a second look.', 'One more thing on the plan.'])
    await page.unmount()
  })
})
