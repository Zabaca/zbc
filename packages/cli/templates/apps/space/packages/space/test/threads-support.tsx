// What the DOM tests of threads, search and the Private/Open switch share: the Worker's own functions over a stand-in meet, as the page's `fetch` reaches them, and a way to mount a component in a stand-in DOM and
// press things. The DOM itself is registered by each test file (beforeAll), so React is imported after it, here and there. The router, the sign-in and the POST guard are test/chat.test.ts's and test/channels.test.ts's.
import { northfield, T0 } from '../../workspace/test/helpers'
import { browse, changeChannel, channelOf, connectedOf, parseChange, parseChannelQuery } from '../src/channels'
import { changeDraft, chatDraftsOf, deleteMessage, discardDraft, editMessage, parseDelete, parseDraftChange, parseDraftDiscard, parseDraftSend, parseDraftsQuery, parseEdit, parseSearchQuery, parseSettle, parseThreadQuery, searchOf, sendDraft, settleSend, threadOf } from '../src/chat'
import { MAIN } from '../src/conversations'
import { markRead, openConversation, parseChat, parseRead, postChat } from '../src/conversation'
import { conversations, search } from '../src/list'
import { type StandInChatMessage, standInInbox, standInMeet } from '../src/stand-ins'
import { NORTHFIELD_ME, inNorthfield } from './northfield-shell'
import { OWNER_SIGNED_IN } from './signed-in'
import { ago, channel, dm, person } from './world'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const realFetch = globalThis.fetch
export const ME = NORTHFIELD_ME
export const COMPANY = NORTHFIELD_ME.company.name

export const priya = person('p-priya', 'Priya Natarajan', 'priya@northfield.example', 'teammate')

/** A message of the stand-in's history; `by` is who wrote it. */
export const said = (id: number, by: 'tessa' | 'priya' | 'sam', text: string, over: Partial<StandInChatMessage> = {}): StandInChatMessage => ({
  id,
  at: ago(1000 - id),
  authorId: `p-${by}`,
  authorName: by === 'tessa' ? 'Tessa' : by === 'priya' ? 'Priya' : 'Sam',
  text,
  mine: by === 'tessa',
  ...over,
})

export interface Called {
  method: string
  path: string
  body: unknown
}

/** The Worker's functions for chat, threads, search and channels over a stand-in meet that holds `history`; every call the page makes is kept. */
export function chatWorker(o: { history: Record<number, StandInChatMessage[]>; owner?: boolean; rooms?: Record<number, { createdByMe: boolean; members: string[] }>; private?: number[]; connected?: Parameters<typeof standInMeet>[0]['connected'] }) {
  const meet = standInMeet(
    {
      direct: [dm(11, priya, ago(5), 0, 'Hello')],
      channels: [
        { ...channel(21, 'launch', ago(60), 0), memberCount: 4, ...(o.private?.includes(21) ? { privacy: 'private' as const } : {}) },
        { ...channel(22, 'ops', ago(90), 0), memberCount: 2, privacy: 'private' as const },
      ],
      ...(o.connected && { connected: o.connected }),
    },
    {
      history: o.history,
      channels: {
        owner: o.owner ?? true,
        people: [{ ...priya, direct: true }, { id: 'p-ben', name: 'Ben Walker', kind: 'teammate', address: 'ben@northfield.example' }],
        rooms: o.rooms ?? { 21: { createdByMe: true, members: ['p-priya'] }, 22: { createdByMe: true, members: ['p-priya'] } },
        open: [],
      },
    },
  )
  const inbox = standInInbox([], [])
  const ask = { apps: { inbox, meet }, install: northfield(), signedIn: OWNER_SIGNED_IN, self: ['tessa@northfield.example'], answerWithinMs: 200, writeWithinMs: 500 }
  const calls: Called[] = []
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://space.northfield.example')
    const method = init?.method ?? 'GET'
    const body = method === 'POST' ? JSON.parse(String(init?.body)) : undefined
    calls.push({ method, path: url.pathname + url.search, body })
    const bad = (m: string) => json({ error: m }, 400)
    switch (url.pathname) {
      case '/api/conversation': {
        const opened = await openConversation(ask, url.searchParams.get('key') ?? '', url.searchParams.get('scope') === 'mail' ? 'mail' : 'chat')
        return opened.ok ? json(opened.value) : json({ error: opened.message }, opened.status)
      }
      case '/api/conversations':
        return json(await conversations(ask, MAIN, url.searchParams.get('scope') === 'mail' ? 'mail' : 'chat'))
      case '/api/search':
        return json(await search(ask, url.searchParams.get('q') ?? ''))
      case '/api/read': {
        const p = parseRead(body)
        return p.ok ? json(await markRead(ask, p.value)) : bad(p.message)
      }
      case '/api/chat': {
        const p = parseChat(body)
        return p.ok ? json(await postChat(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/thread': {
        const q = parseThreadQuery(url.searchParams)
        return q.ok ? json(await threadOf(ask, q.value.conversationId, q.value.messageId)) : bad(q.message)
      }
      case '/api/meet/search': {
        const q = parseSearchQuery(url.searchParams)
        return q.ok ? json(await searchOf(ask, q.value)) : bad(q.message)
      }
      case '/api/meet/channel': {
        const q = parseChannelQuery(url.searchParams)
        return q.ok ? json(await channelOf(ask, q.value)) : bad(q.message)
      }
      case '/api/meet/connected': {
        const q = parseChannelQuery(url.searchParams)
        return q.ok ? json(await connectedOf(ask, q.value)) : bad(q.message)
      }
      case '/api/meet/channel-change': {
        const p = parseChange(body)
        return p.ok ? json(await changeChannel(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/browse':
        return json(await browse(ask))
      case '/api/meet/message-edit': {
        const p = parseEdit(body)
        return p.ok ? json(await editMessage(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/send-settle': {
        const p = parseSettle(body)
        return p.ok ? json(await settleSend(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/chat-drafts': {
        const q = parseDraftsQuery(url.searchParams)
        return q.ok ? json(await chatDraftsOf(ask, q.value)) : bad(q.message)
      }
      case '/api/meet/draft-change': {
        const p = parseDraftChange(body)
        return p.ok ? json(await changeDraft(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/draft-discard': {
        const p = parseDraftDiscard(body)
        return p.ok ? json(await discardDraft(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/draft-send': {
        const p = parseDraftSend(body)
        return p.ok ? json(await sendDraft(ask, p.value)) : bad(p.message)
      }
      case '/api/meet/message-delete': {
        const p = parseDelete(body)
        return p.ok ? json(await deleteMessage(ask, p.value)) : bad(p.message)
      }
    }
    return json({ error: 'Not found' }, 404)
  }) as typeof fetch
  return { meet, ask, calls }
}

/** Mount a component in Northfield's shell and press things in it. `render` draws another tree into the same root (a later read, a new prop). */
export async function mount(node: (h: typeof import('react').createElement) => React.ReactElement) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.getElementById('root') as HTMLElement)
  const render = async (next: (h: typeof createElement) => React.ReactElement, wait = 150) => {
    await act(async () => {
      root.render(inNorthfield(next(createElement)))
      await sleep(wait)
    })
  }
  await render(node, 250)
  const q = <T extends Element = HTMLElement>(testid: string) => document.querySelector(`[data-testid="${testid}"]`) as T | null
  const all = (testid: string) => [...document.querySelectorAll(`[data-testid="${testid}"]`)] as HTMLElement[]
  const click = async (el: Element | null, wait = 150) => {
    if (!el) throw new Error('nothing to click')
    await act(async () => {
      ;(el as HTMLElement).click()
      await sleep(wait)
    })
  }
  const type = async (el: Element | null, value: string, wait = 10) => {
    if (!el) throw new Error('nothing to type in')
    await act(async () => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(wait)
    })
  }
  const submit = async (el: Element | null) => {
    await act(async () => {
      el?.closest('form')?.requestSubmit()
      await sleep(200)
    })
  }
  const tick = (ms: number) =>
    act(async () => {
      await sleep(ms)
    })
  return { q, all, click, type, submit, tick, render, text: () => document.body.textContent ?? '', unmount: () => act(async () => root.unmount()) }
}

/** The ids of the messages drawn in the conversation's own line (not under another message), then of those hung under each first message. */
export function drawn() {
  const line = [...document.querySelectorAll('[data-testid="entry"]')].filter((el) => el.closest('[data-testid="thread"]') === null).map((el) => Number(el.getAttribute('data-id')))
  const threads = new Map<number, number[]>()
  for (const t of document.querySelectorAll('[data-testid="thread"]')) {
    threads.set(
      Number(t.getAttribute('data-root')),
      [...t.querySelectorAll('[data-testid="entry"]')].map((el) => Number(el.getAttribute('data-id'))),
    )
  }
  return { line, threads }
}

export const NOW = T0
