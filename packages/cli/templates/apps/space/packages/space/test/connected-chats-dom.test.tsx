// Settings, Connected chats, as a browser runs it in a stand-in DOM, over the Worker's own functions and a stand-in meet: a card per chat with a first-letter tile, one sentence for its state (amber where it needs a look),
// what is held, and a Pause switch only where meet says the person may press it (pressing is one write and says what it stopped). The menu lists the section only where the install's switch is on. The DOM is registered for
// this file only. The router, the sign-in and the POST guard are test/connected-chats.test.ts's.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MeetConnectedChat } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import { chats, parseChatPause, pauseChat } from '../src/connected-chats'
import { chatWords, heldWords } from '../src/client/connected-chats'
import { ConnectedChatCard, ConnectedChatsSection } from '../src/client/ConnectedChatsSettings'
import { sectionHeld, SECTIONS, settingsSection } from '../src/client/route'
import { standInChatCard, standInInbox, standInMeet } from '../src/stand-ins'
import { NORTHFIELD_ME, inNorthfield } from './northfield-shell'
import { ago, channel, dm, person } from './world'
import { OWNER_SIGNED_IN } from './signed-in'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const realFetch = globalThis.fetch
const ORIGIN = 'https://space.northfield.example'
const priya = person('p-priya', 'Priya Natarajan', 'priya@northfield.example', 'teammate')

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const NOW = Date.UTC(2026, 11, 10, 18, 0, 0)
const card = (over: Partial<MeetConnectedChat> = {}): MeetConnectedChat => ({ ...standInChatCard(NOW), ...over })

function setup(cards: MeetConnectedChat[] = [standInChatCard(Date.now())]) {
  const meet = standInMeet({ direct: [dm(11, priya, ago(5), 0, 'Hi')], channels: [channel(21, 'launch', ago(60), 0)] }, { connectedChats: cards })
  const inbox = standInInbox([], [])
  const ask = { apps: { inbox, meet }, install: northfield(), signedIn: OWNER_SIGNED_IN, self: ['tessa@northfield.example'], answerWithinMs: 200, writeWithinMs: 500 }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), ORIGIN)
    if (url.pathname === '/api/meet/chats') return json(await chats(ask))
    if (url.pathname === '/api/meet/chat-pause') {
      const p = parseChatPause(JSON.parse(String(init?.body)))
      return p.ok ? json(await pauseChat(ask, p.value)) : json({ error: p.message }, 400)
    }
    return json({ error: 'Not found' }, 404)
  }) as typeof fetch
  return { meet }
}

async function mount(node: (h: typeof import('react').createElement) => React.ReactElement) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.getElementById('root') as HTMLElement)
  await act(async () => {
    root.render(inNorthfield(node(createElement)))
    await sleep(120)
  })
  const q = <T extends Element = HTMLElement>(testid: string) => document.querySelector(`[data-testid="${testid}"]`) as T | null
  const all = (testid: string) => [...document.querySelectorAll(`[data-testid="${testid}"]`)] as HTMLElement[]
  const click = async (el: Element | null) => {
    if (!el) throw new Error('nothing to click')
    await act(async () => {
      ;(el as HTMLElement).click()
      await sleep(150)
    })
  }
  return { q, all, click, text: () => document.body.textContent ?? '', unmount: () => act(async () => root.unmount()) }
}

describe('the words for a state', () => {
  test('one sentence per state, amber only where the person needs to look', () => {
    const words = (state: MeetConnectedChat['state'], since: number | null = null) => chatWords({ state, since, name: 'Harbor Chat' }, NOW, 'UTC')
    expect(words('live')).toEqual({ text: 'Live', amber: false })
    expect(words('catching-up')).toEqual({ text: 'Catching up', amber: false })
    expect(words('paused')).toEqual({ text: 'Paused', amber: false })
    expect(words('waiting')).toEqual({ text: 'Waiting for its bridge', amber: false })
    expect(words('signed-out')).toMatchObject({ amber: true })
    expect(words('service-unreachable', NOW - 3_600_000)).toEqual({ text: 'The service is unreachable since 5:00 PM', amber: true })
    expect(words('silent', NOW - 86_400_000)).toEqual({ text: 'Silent since Dec 9, 6:00 PM', amber: true })
    expect(words('silent')).toEqual({ text: 'Silent', amber: true })
  })

  test('what is held reads as a count of rooms and of messages, singular where it is one', () => {
    expect(heldWords({ rooms: 12, messages: 1340 })).toBe('12 rooms and 1,340 messages held.')
    expect(heldWords({ rooms: 1, messages: 1 })).toBe('1 room and 1 message held.')
    expect(heldWords({ rooms: 0, messages: 0 })).toBe('0 rooms and 0 messages held.')
  })
})

describe('a card', () => {
  const html = (c: MeetConnectedChat) => renderToStaticMarkup(<ConnectedChatCard chat={c} now={NOW} zone="UTC" busy={false} onPause={() => undefined} />)
  const dom = (c: MeetConnectedChat) => document.createRange().createContextualFragment(html(c))

  test('has the first letter of its name as its tile, who it listens as, what it holds, and a Pause switch for the person it listens as', () => {
    const f = dom(card())
    expect(f.querySelector('[data-testid="connected-chat-tile"]')?.textContent).toBe('H')
    expect(f.textContent).toContain('Listens as Tessa')
    expect(f.querySelector('[data-testid="connected-chat-held"]')?.textContent).toBe('12 rooms and 340 messages held.')
    expect(f.querySelector('[data-testid="connected-chat-words"]')?.textContent).toBe('Live')
    expect(f.querySelector('[data-testid="connected-chat-pause"]')?.getAttribute('aria-checked')).toBe('false')
    expect(f.querySelector('[data-testid="connected-chat-pause-words"]')?.textContent).toContain('stops everything in and out')
    expect(f.querySelector('section')?.className).not.toContain('amber')
  })

  test('has no Pause switch where meet says the person may not press it', () => {
    expect(dom(card({ mayPause: false })).querySelector('[data-testid="connected-chat-pause"]')).toBeNull()
  })

  test('is amber with its reason where the chat is silent, and its switch is on where it is paused', () => {
    const silent = dom(card({ state: 'silent', since: NOW - 3_600_000, reason: 'Nothing has arrived for an hour.' }))
    expect(silent.querySelector('section')?.className).toContain('amber')
    expect(silent.textContent).toContain('Nothing has arrived for an hour.')
    expect(dom(card({ state: 'paused', paused: true })).querySelector('[data-testid="connected-chat-pause"]')?.getAttribute('aria-checked')).toBe('true')
  })
})

describe('the menu', () => {
  test('lists Connected chats only where the install’s switch is on, and its address is found only then', () => {
    expect(SECTIONS.some((s) => s.id === 'connected-chats')).toBe(true)
    expect(sectionHeld('connected-chats', { connectedChats: true }, [])).toBe(true)
    expect(sectionHeld('connected-chats', { connectedChats: false }, [])).toBe(false)
    expect(sectionHeld('connected-chats', {}, [])).toBe(false)
    expect(settingsSection('/settings/connected-chats')).toBe('connected-chats')
    expect(NORTHFIELD_ME.switches.connectedChats).toBe(true)
  })
})

describe('Settings, Connected chats, over the real Worker', () => {
  test('draws a card per chat meet answers, and a person with none is told so', async () => {
    setup([standInChatCard(Date.now()), card({ id: 'dock-chat', name: 'Dock Chat', state: 'silent', since: Date.now() - 3_600_000 })])
    const m = await mount((h) => h(ConnectedChatsSection, {}))
    expect(m.all('connected-chat').map((e) => [e.getAttribute('data-chat'), e.getAttribute('data-state')])).toEqual([
      ['harbor-chat', 'live'],
      ['dock-chat', 'silent'],
    ])
    await m.unmount()
    setup([])
    const none = await mount((h) => h(ConnectedChatsSection, {}))
    expect(none.q('connected-chats-none')?.textContent).toBe('No chat is connected to you.')
    await none.unmount()
  })

  test('pressing Pause is one write to meet, the card then says Paused, and pressing again resumes it', async () => {
    const s = setup()
    const m = await mount((h) => h(ConnectedChatsSection, {}))
    await m.click(m.q('connected-chat-pause'))
    expect(s.meet.chatAsked.pauses).toEqual([{ chat: 'harbor-chat', paused: true }])
    expect(m.q('connected-chat')?.getAttribute('data-state')).toBe('paused')
    expect(m.q('done')?.textContent).toContain('Paused')
    await m.click(m.q('connected-chat-pause'))
    expect(s.meet.chatAsked.pauses).toEqual([
      { chat: 'harbor-chat', paused: true },
      { chat: 'harbor-chat', paused: false },
    ])
    expect(m.q('connected-chat')?.getAttribute('data-state')).toBe('live')
    await m.unmount()
  })

  test('a press meet refuses is shown in meet’s words and changes nothing', async () => {
    const s = setup()
    const m = await mount((h) => h(ConnectedChatsSection, {}))
    s.meet.script.write.push('limit')
    await m.click(m.q('connected-chat-pause'))
    expect(m.q('say')?.textContent).toContain('You are sending messages too fast.')
    expect(m.q('connected-chat')?.getAttribute('data-state')).toBe('live')
    await m.unmount()
  })
})
