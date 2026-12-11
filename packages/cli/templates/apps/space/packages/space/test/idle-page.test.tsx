// A page left open, as the browser runs it: the shell (`LiveProvider` and `Space`) on the Calendar tab, with the page's real socket code over a fake WebSocket and a clock that moves by the test's hand. What is
// counted is the requests the page makes to the Worker. An idle page whose socket is healthy asks for nothing; a change told over the socket is read at once; a socket that dropped or went silent is caught up ONCE
// when it is back; a page brought back to the foreground reads what it was told while it was away, and reads again only if it was away long enough that nothing could vouch for the socket.
//
// The clock moves only the timers set for a second or more (the pings, the net, the retry): the short waits React and the screens use (a 300 ms burst, a sleep to let a read land) run for real, so a test is
// not a simulation of the page's other code. The DOM is registered for this file only (as live-screens.test.tsx does).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { LivePart, MeetCall, MeetLiveCall } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import { meOf } from '../src/app'
import { standInForms, standInInbox, standInMeet } from '../src/stand-ins'
import { today } from '../src/today'
import { OWNER_SIGNED_IN } from './signed-in'

const ME = meOf({ address: 'tessa@northfield.example', name: 'Tessa' }, northfield())
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const MIN = 60_000

const real = {
  fetch: globalThis.fetch,
  WebSocket: (globalThis as { WebSocket?: unknown }).WebSocket,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  now: Date.now,
}

// ── a clock that moves by hand, for the long waits only ──────────────────────────────────────────────────────────────

interface Pending {
  at: number
  fn: () => void
  every: number | null
}
const pending = new Map<number, Pending>()
let elapsed = 0
let ids = 0
/** The moment the page's clock reads when the test begins: a fixed morning unless a test says (`open`'s `at`). */
let base = 0

function installClock(): void {
  elapsed = 0
  base = real.now()
  pending.clear()
  Date.now = () => base + elapsed
  const set = (every: boolean) => (fn: () => void, ms = 0, ...args: unknown[]) => {
    if (ms < 1000) return (every ? real.setInterval : real.setTimeout)(fn as never, ms, ...args)
    const id = -++ids
    pending.set(id, { at: elapsed + ms, fn: () => fn(), every: every ? ms : null })
    return id as never
  }
  const clear = (realClear: (t: never) => void) => (id: unknown) => {
    if (typeof id === 'number' && id < 0) pending.delete(id)
    else realClear(id as never)
  }
  globalThis.setTimeout = set(false) as never
  globalThis.setInterval = set(true) as never
  globalThis.clearTimeout = clear(real.clearTimeout as never) as never
  globalThis.clearInterval = clear(real.clearInterval as never) as never
}

function removeClock(): void {
  Date.now = real.now
  globalThis.setTimeout = real.setTimeout
  globalThis.clearTimeout = real.clearTimeout
  globalThis.setInterval = real.setInterval
  globalThis.clearInterval = real.clearInterval
  pending.clear()
}

// ── a socket the test drives ─────────────────────────────────────────────────────────────────────────────────────────

class FakeSocket {
  static all: FakeSocket[] = []
  /** Whether the object answers a ping (the runtime's auto response). A test turns it off to make a socket that is silent and not closed. */
  static answers = true
  static opens = true
  readyState = 0
  sent: string[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  constructor(public url: string) {
    FakeSocket.all.push(this)
    real.setTimeout(() => {
      if (this.readyState !== 0) return
      // Nothing there to answer (no live object, a restart): the browser says so with a close that never opened.
      if (!FakeSocket.opens) return this.close(1006)
      this.readyState = 1
      this.onopen?.({})
    }, 0)
  }
  send(data: string): void {
    this.sent.push(data)
    if (data === 'ping' && FakeSocket.answers) real.setTimeout(() => this.onmessage?.({ data: 'pong' }), 0)
  }
  close(code = 1000): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code })
  }
  /** The runtime or the network ends it. */
  drop(code = 1006): void {
    this.close(code)
  }
  say(part: LivePart, conversation?: string): void {
    this.onmessage?.({ data: JSON.stringify({ t: 'changed', part, ...(conversation !== undefined && { conversation }) }) })
  }
}
const sockets = () => FakeSocket.all.filter((s) => s.readyState === 1)

// ── the page ─────────────────────────────────────────────────────────────────────────────────────────────────────────

let visible = true
let reads: string[] = []
let unmount: (() => Promise<void>) | null = null
let act: typeof import('react').act

beforeAll(() => {
  GlobalRegistrator.register({ url: 'https://space.northfield.example/' })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (visible ? 'visible' : 'hidden') })
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = real.fetch
})
beforeEach(() => {
  visible = true
  reads = []
  FakeSocket.all = []
  FakeSocket.answers = true
  FakeSocket.opens = true
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  installClock()
})
afterEach(async () => {
  await unmount?.()
  unmount = null
  removeClock()
  globalThis.fetch = real.fetch
  ;(globalThis as { WebSocket?: unknown }).WebSocket = real.WebSocket
})

/**
 * The shell on `pathname`, every read it makes answered with a refusal (what each screen does with the answer is its own test) and counted by path. `at` is the moment the page's clock starts at; `todays` is what the Worker
 * answers `/api/today` with (the real `today()` over stand-ins: see `todayOf`), where a test is about Today.
 */
async function open(pathname = '/calendar', o: { at?: number; todays?: () => Promise<unknown> } = {}) {
  // The page re-reads at midnight in the company's zone, so a test that advances the clock past it counts one more read than it says: every test starts at a fixed morning unless it says otherwise, and none depends on the time of day.
  base = o.at ?? Date.parse('2026-12-10T09:00:00-08:00')
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://space.northfield.example')
    reads.push(url.pathname)
    if (url.pathname === '/api/today' && o.todays) {
      const answer = await o.todays()
      return answer === null ? Response.json({ error: 'down' }, { status: 503 }) : Response.json(answer)
    }
    return Response.json({ error: 'not here' }, { status: 503 })
  }) as typeof fetch
  const react = await import('react')
  act = react.act
  const { createRoot } = await import('react-dom/client')
  const { LiveProvider } = await import('../src/client/liveHub')
  const { Space } = await import('../src/client/App')
  const { useChatUnread } = await import('../src/client/unread')
  // The tab title's unread count is read by the page itself (App.tsx), beside the shell.
  const Title = () => (useChatUnread(), null)
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.getElementById('root') as HTMLElement)
  unmount = () => act(async () => root.unmount())
  await act(async () => {
    root.render(react.createElement(LiveProvider, null, react.createElement(Title), react.createElement(Space, { me: ME, pathname, search: '', go: () => undefined })))
    await sleep(80)
  })
  // The effects have run by now: the reads are out and the socket is opening.
  await act(async () => {
    await sleep(80)
  })
  return page()
}

function page() {
  /** Every read since `mark`, by path. */
  const since = (mark: number) => reads.slice(mark)
  const tally = (list: readonly string[]) => {
    const counts: Record<string, number> = {}
    for (const p of list) counts[p] = (counts[p] ?? 0) + 1
    return counts
  }
  /** Move the clock by `ms` in steps of the timers that fall due, letting the page and its reads settle between them. */
  const advance = async (ms: number) => {
    const target = elapsed + ms
    for (;;) {
      let next: [number, Pending] | null = null
      for (const entry of pending) if (entry[1].at <= target && (next === null || entry[1].at < next[1].at)) next = entry
      if (next === null) break
      const [id, timer] = next
      elapsed = Math.max(elapsed, timer.at)
      if (timer.every === null) pending.delete(id)
      else timer.at += timer.every
      await act(async () => {
        timer.fn()
        await sleep(2)
      })
    }
    elapsed = target
    await act(async () => {
      await sleep(400)
    })
  }
  const settle = () =>
    act(async () => {
      await sleep(400)
    })
  const hide = async () => {
    visible = false
    await act(async () => {
      document.dispatchEvent(new window.Event('visibilitychange'))
      await sleep(10)
    })
  }
  const show = async () => {
    visible = true
    await act(async () => {
      document.dispatchEvent(new window.Event('visibilitychange'))
      await sleep(400)
    })
  }
  return { since, tally, advance, settle, hide, show }
}

describe('a page left open', () => {
  test('draws what it opens with, and holds one socket', async () => {
    const p = await open()
    const opening = p.tally(reads)
    // The shell's own reads and the Calendar's: the menu, the calendar's accounts, the tab's unread count and the agenda.
    expect(opening['/api/inbox/navigation']).toBe(1)
    expect(opening['/api/calendar/accounts']).toBe(1)
    expect(opening['/api/meet/unread']).toBe(1)
    expect(opening['/api/calendar/agenda']).toBe(1)
    expect(sockets()).toHaveLength(1)
  })

  test('asks for nothing in half an hour while its socket is healthy (it was ten-minute reads on each of its screens: twice in that half hour)', async () => {
    const p = await open()
    const mark = reads.length
    await p.advance(30 * MIN)
    expect(p.tally(p.since(mark))).toEqual({})
    // It was kept up all that time: the pings went and were answered, and no second socket was needed.
    expect(FakeSocket.all).toHaveLength(1)
    expect(sockets()[0]?.sent.filter((s) => s === 'ping').length).toBeGreaterThanOrEqual(59)
  })

  test('still reads at once, the screens that draw it, when the socket says a part moved, and not the others', async () => {
    const p = await open()
    const mark = reads.length
    sockets()[0]?.say('calendar')
    await p.settle()
    expect(p.tally(p.since(mark))).toEqual({ '/api/calendar/accounts': 1, '/api/calendar/agenda': 1 })
    const chat = reads.length
    sockets()[0]?.say('chat')
    await p.settle()
    expect(p.tally(p.since(chat))).toEqual({ '/api/meet/unread': 1, '/api/calendar/agenda': 1 })
  })

  test('is not left stale for good by a message the object lost: an hour of a healthy socket is one catch-up, not six', async () => {
    const p = await open()
    const mark = reads.length
    await p.advance(59 * MIN)
    expect(p.since(mark)).toEqual([])
    await p.advance(2 * MIN)
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/accounts']).toBe(1)
    expect(caught['/api/meet/unread']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    // And then quiet again.
    const after = reads.length
    await p.advance(30 * MIN)
    expect(p.since(after)).toEqual([])
  })
})

describe('a socket that was lost', () => {
  test('dropped: reconnects after a second and the page catches up once, by reading what it shows, and then is quiet', async () => {
    const p = await open()
    const mark = reads.length
    sockets()[0]?.drop()
    await p.advance(2000)
    expect(sockets()).toHaveLength(1)
    expect(FakeSocket.all).toHaveLength(2)
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/accounts']).toBe(1)
    expect(caught['/api/meet/unread']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    const after = reads.length
    await p.advance(30 * MIN)
    expect(p.since(after)).toEqual([])
  })

  test('down for a while (the object restarting): it keeps trying on the backoff, reads nothing meanwhile, and catches up once when it is back', async () => {
    const p = await open()
    const mark = reads.length
    FakeSocket.opens = false
    sockets()[0]?.drop()
    await p.advance(10_000)
    expect(p.since(mark)).toEqual([])
    FakeSocket.opens = true
    await p.advance(40_000)
    expect(sockets()).toHaveLength(1)
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
  })

  test('silent, not closed (a phone that slept, a network that changed): found by the ping that is not answered, and caught up once', async () => {
    const p = await open()
    const mark = reads.length
    FakeSocket.answers = false
    await p.advance(30_000 + 5_000)
    // The ping went and nothing answered it yet.
    expect(p.since(mark)).toEqual([])
    FakeSocket.answers = true
    await p.advance(20_000)
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2)
    expect(sockets()).toHaveLength(1)
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/accounts']).toBe(1)
    expect(caught['/api/meet/unread']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    const after = reads.length
    await p.advance(20 * MIN)
    expect(p.since(after)).toEqual([])
  })

  test('where the live object never answers (the dev server): the page reads on the old ten-minute net', async () => {
    FakeSocket.opens = false
    const p = await open()
    const mark = reads.length
    await p.advance(9 * MIN)
    expect(p.since(mark)).toEqual([])
    await p.advance(2 * MIN)
    expect(p.tally(p.since(mark))['/api/calendar/agenda']).toBe(1)
    expect(p.tally(p.since(mark))['/api/inbox/navigation']).toBe(1)
  })
})

describe('a page brought back to the foreground', () => {
  test('away a minute with nothing said: no read at all, the socket answers a ping and nothing could have been missed', async () => {
    const p = await open()
    await p.hide()
    await p.advance(MIN)
    const mark = reads.length
    await p.show()
    expect(p.since(mark)).toEqual([])
  })

  test('told while it was away: each screen that draws the part reads once, when it is shown, and not before', async () => {
    const p = await open()
    await p.hide()
    const mark = reads.length
    sockets()[0]?.say('calendar')
    sockets()[0]?.say('calendar')
    await p.advance(MIN)
    expect(p.since(mark)).toEqual([])
    await p.show()
    expect(p.tally(p.since(mark))).toEqual({ '/api/calendar/accounts': 1, '/api/calendar/agenda': 1 })
  })

  test('away for ten minutes: one catch-up of what it shows, whatever the socket says, and no read while it was away', async () => {
    const p = await open()
    await p.hide()
    const mark = reads.length
    await p.advance(10 * MIN)
    expect(p.since(mark)).toEqual([])
    await p.show()
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/accounts']).toBe(1)
    expect(caught['/api/meet/unread']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    // The focus coming with it, as a browser also says it, is not a second one.
    await act(async () => {
      window.dispatchEvent(new window.Event('focus'))
      await sleep(400)
    })
    expect(p.tally(p.since(mark))).toEqual(caught)
  })

  test('its socket died while it was away: the one catch-up is the reconnect’s, not that and the return', async () => {
    const p = await open()
    await p.hide()
    sockets()[0]?.drop()
    const mark = reads.length
    await p.advance(MIN)
    expect(p.since(mark)).toEqual([])
    await p.show()
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    expect(sockets()).toHaveLength(1)
  })

  test('the socket silently dead when it comes back: the return’s ping is not answered and the page catches up once on a new one', async () => {
    const p = await open()
    await p.hide()
    await p.advance(MIN)
    FakeSocket.answers = false
    const mark = reads.length
    await p.show()
    expect(p.since(mark)).toEqual([])
    FakeSocket.answers = true
    await p.advance(15_000)
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    expect(sockets()).toHaveLength(1)
  })
})

// ── what Today says by the clock ─────────────────────────────────────────────────────────────────────────────────────

const meeting = (title: string, startsAt: number): MeetCall => ({
  name: title.replace(/\W/g, '').toLowerCase().padEnd(20, '0').slice(0, 20),
  link: `https://space.northfield.example/r/${title.replace(/\W/g, '').toLowerCase().padEnd(20, '0').slice(0, 20)}`,
  kind: 'meeting',
  title,
  madeBy: { name: 'Tessa', mine: true },
  madeAt: startsAt - 24 * 60 * MIN,
  conversationId: null,
  home: 'corin@client.example',
  startsAt,
  invitees: [{ name: 'Corin Pike', address: 'corin@client.example' }],
  present: 0,
  people: 0,
  messages: 0,
  endedAt: null,
  openedAt: null,
})

/** What the Worker answers `/api/today` with at the page's own clock: the real `today()` over stand-in apps, as production-shaped as the answer gets. `calls` are the live calls it draws "made 18 minutes ago" for. */
const todayOf = (meetings: MeetCall[], calls: (now: number) => MeetLiveCall[] = () => []) => async () =>
  today({
    apps: { inbox: standInInbox([], []), forms: standInForms([]), meet: standInMeet({ direct: [], channels: [] }, { callsHeld: meetings, calls: calls(Date.now()), now: () => Date.now() }) },
    install: northfield(),
    signedIn: OWNER_SIGNED_IN,
    self: ['tessa@northfield.example'],
    answerWithinMs: 50,
  now: () => Date.now(),
  })

// 2 November 2026 in Los Angeles, on standard time (UTC-8): 13:30 is 21:30 UTC.
const LA = (h: number, m = 0, day = 2) => Date.UTC(2026, 10, day, h + 8, m, 0)
const mine = (path: string) => reads.filter((r) => r === path).length
const text = () => document.body.textContent ?? ''

describe('Today, which the clock changes and nothing tells the page', () => {
  test('the 14:00 case: a meeting at 14:00 is under Later today at 13:30, the page reads nothing for the half hour before it, and reads once just after, when it is no longer there', async () => {
    const p = await open('/today', { at: LA(13, 30), todays: todayOf([meeting('Kickoff with Corin', LA(14)), meeting('Review at four', LA(16))]) })
    expect(mine('/api/today')).toBe(1)
    expect(text()).toContain('Kickoff with Corin')
    await p.advance(29 * MIN)
    expect(mine('/api/today')).toBe(1)
    await p.advance(2 * MIN)
    expect(mine('/api/today')).toBe(2)
    expect(text()).not.toContain('Kickoff with Corin')
    expect(text()).toContain('Review at four')
    // The next one is at 16:00: nothing more is asked before the hourly net (14:30) falls due.
    await p.advance(20 * MIN)
    expect(mine('/api/today')).toBe(2)
  })

  test('midnight: a meeting tomorrow is drawn as today’s once the company’s day turns, by one read just after it', async () => {
    const p = await open('/today', { at: LA(23, 50), todays: todayOf([meeting('Early breakfast', LA(9, 0, 3))]) })
    expect(mine('/api/today')).toBe(1)
    await p.advance(9 * MIN)
    expect(mine('/api/today')).toBe(1)
    await p.advance(2 * MIN)
    expect(mine('/api/today')).toBe(2)
    // Read at 00:01 on the 3rd, it is later today: it is in the later-today group, not the tomorrow one.
    const html = document.querySelector('[data-testid="today"]')?.innerHTML ?? ''
    expect(html).toContain('Early breakfast')
    expect(html.indexOf('Later today')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('Later today')).toBeLessThan(html.indexOf('Early breakfast'))
    expect(html.indexOf('Tomorrow') === -1 || html.indexOf('Tomorrow') > html.indexOf('Early breakfast') || !html.includes('Tomorrow')).toBe(true)
  })

  test('a tab out of sight reads nothing for a boundary, and one read when it is shown again past it, not a second for the same return', async () => {
    const p = await open('/today', { at: LA(13, 59, 2), todays: todayOf([meeting('Kickoff with Corin', LA(14))]) })
    const mark = reads.length
    await p.hide()
    // A minute only: the shell does not catch up for so short an absence, and the boundary falls inside it.
    await p.advance(2 * MIN)
    expect(p.since(mark)).toEqual([])
    await p.show()
    await p.settle()
    expect(p.tally(p.since(mark))['/api/today']).toBe(1)
    expect(text()).not.toContain('Kickoff with Corin')
  })

  test('away long enough that the shell catches up: the shell’s read is the only one', async () => {
    const p = await open('/today', { at: LA(13, 30), todays: todayOf([meeting('Kickoff with Corin', LA(14))]) })
    const mark = reads.length
    await p.hide()
    await p.advance(40 * MIN)
    expect(p.since(mark)).toEqual([])
    await p.show()
    await p.settle()
    await p.settle()
    expect(p.tally(p.since(mark))['/api/today']).toBe(1)
    expect(text()).not.toContain('Kickoff with Corin')
  })

  test('a tab shown again before any boundary reads nothing', async () => {
    const p = await open('/today', { at: LA(13, 30), todays: todayOf([meeting('Review at four', LA(16))]) })
    const mark = reads.length
    await p.hide()
    await p.advance(2 * MIN)
    await p.show()
    await p.settle()
    expect(p.since(mark)).toEqual([])
  })

  test('half an hour idle with no boundary in it: nothing is read, and the words that count from the answer move on by themselves', async () => {
    const p = await open('/today', {
      at: LA(13, 0),
      todays: todayOf([meeting('Review at four', LA(16))], (now) => [{ name: 'k7m2qx9frtn4w6hbc8jd', startedAt: now - 18 * MIN, present: 2, why: 'started' }]),
    })
    expect(text()).toContain('made 18 minutes ago')
    const mark = reads.length
    await p.advance(30 * MIN)
    expect(p.since(mark)).toEqual([])
    expect(text()).toContain('made 48 minutes ago')
  })

  test('a read for a boundary that fails is tried again by the ten-minute net, not in a loop', async () => {
    let up = true
    const answer = todayOf([meeting('Kickoff with Corin', LA(14))])
    const p = await open('/today', { at: LA(13, 59), todays: async () => (up ? answer() : null) })
    up = false
    await p.advance(2 * MIN)
    expect(mine('/api/today')).toBe(2)
    await p.advance(9 * MIN)
    expect(mine('/api/today')).toBe(2)
    await p.advance(2 * MIN)
    expect(mine('/api/today')).toBe(3)
  })

  test('the foot of the menu draws its "last push" words again each minute from the time it holds, with no read, and not while the tab is out of sight', async () => {
    const react = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { SettingsFoot } = await import('../src/client/nav')
    const nav = { kind: 'value', value: { gmailAccounts: [{ id: 'gm-northfield', name: 'northfield', address: 'tessa@northfield.example', count: 3, unread: 0, connected: true, state: 'live', lastPushAt: Date.now() - 3 * MIN, reason: null }], mailboxes: [] } } as never
    document.body.innerHTML = '<div id="root"></div>'
    const root = createRoot(document.getElementById('root') as HTMLElement)
    unmount = () => act(async () => root.unmount())
    act = react.act
    reads = []
    await act(async () => {
      root.render(react.createElement(SettingsFoot, { nav, active: false, go: () => undefined }))
      await sleep(20)
    })
    expect(text()).toContain('last push 3 min ago')
    const p = page()
    await p.advance(5 * MIN)
    expect(text()).toContain('last push 8 min ago')
    expect(reads).toEqual([])
    await p.hide()
    await p.advance(10 * MIN)
    expect(text()).toContain('last push 8 min ago')
    await p.show()
    expect(text()).toContain('last push 18 min ago')
    expect(reads).toEqual([])
  })
})

describe('the net, when it fell due while the tab was out of sight', () => {
  test('a return of any length makes the catch-up the net owed: here after three minutes away, where nothing else would', async () => {
    const p = await open()
    await p.advance(58 * MIN)
    await p.hide()
    await p.advance(3 * MIN)
    const mark = reads.length
    expect(p.since(mark)).toEqual([])
    await p.show()
    const caught = p.tally(p.since(mark))
    expect(caught['/api/inbox/navigation']).toBe(1)
    expect(caught['/api/calendar/agenda']).toBe(1)
    // Once: another return with nothing missed is not another.
    const after = reads.length
    await p.hide()
    await p.advance(MIN)
    await p.show()
    expect(p.since(after)).toEqual([])
  })
})
