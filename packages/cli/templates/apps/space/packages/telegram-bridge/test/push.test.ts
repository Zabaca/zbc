import { describe, expect, test } from 'bun:test'
import type { Clock } from '../src/bridge'
import { type AskReason, type SocketLike, socketUrl, startPush } from '../src/push'

/**
 * THE HELD CONNECTION TO THE SPACE. The bridge holds one WebSocket to its door; the space sends it one frame, "ask now", when it has stored work for it, and the bridge then
 * makes its ordinary work request. This file holds what the connection decides without a network: when the bridge asks (on a nudge, at once on every connection, once a minute while the socket is up, every few seconds while it
 * is down, a pause after an answer that held work), that a nudge is never lost to a bridge that was busy, the reconnect backoff (1 to 60 seconds), that a dead line is noticed by its ping, and that the socket is closed when the
 * bridge stops. The socket and the clock are fakes; the real socket through the space's door is the hand test.
 */

const START = Date.parse('2026-12-05T12:00:00.000Z')

/** A clock that moves only when a test moves it: `advance` runs every sleep that falls due, in order, and lets what each one wakes run before the next. */
function manualClock() {
  let t = START
  const sleepers: { at: number; resolve: () => void; seq: number }[] = []
  let seq = 0
  const flush = () => new Promise<void>((r) => setTimeout(r, 0))
  const clock: Clock & { advance(ms: number): Promise<void>; sleeping(): number } = {
    now: () => t,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        const entry = { at: t + ms, resolve, seq: seq++ }
        sleepers.push(entry)
        signal.addEventListener('abort', () => {
          const i = sleepers.indexOf(entry)
          if (i >= 0) sleepers.splice(i, 1)
          resolve()
        })
      }),
    timeout: async (work) => work,
    sleeping: () => sleepers.length,
    advance: async (ms) => {
      const target = t + ms
      for (;;) {
        const due = sleepers.filter((s) => s.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
        if (!due) break
        sleepers.splice(sleepers.indexOf(due), 1)
        t = Math.max(t, due.at)
        due.resolve()
        await flush()
      }
      t = target
      await flush()
    },
  }
  return clock
}

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  sent: string[] = []
  /** A space that answers a ping with its pong, as the live object does; a test of a dead line turns it off. */
  answers = true
  closedWith: { code?: number; reason?: string } | null = null
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(data: string) {
    this.sent.push(data)
    if (this.answers && data === 'ping') this.says('pong')
  }
  close(code?: number, reason?: string) {
    if (this.closedWith) return
    this.closedWith = { code, reason }
    this.onclose?.({ code })
  }
  // What the network does.
  opens() {
    this.onopen?.()
  }
  says(data: unknown) {
    this.onmessage?.({ data })
  }
  drops() {
    this.onclose?.({ code: 1006 })
  }
  failsToOpen() {
    this.onerror?.()
    this.onclose?.({ code: 1006 })
  }
}

function held(over: Partial<Parameters<typeof startPush>[0]> = {}) {
  const clock = manualClock()
  const abort = new AbortController()
  const sockets: FakeSocket[] = []
  const log: string[] = []
  const push = startPush({
    url: 'wss://space.northfield.example/agent/telegram/api/socket',
    headers: { 'cf-access-client-id': 'id', 'cf-access-client-secret': 'secret' },
    open: (url, headers) => {
      const s = new FakeSocket(url, headers)
      sockets.push(s)
      return s
    },
    clock,
    log: (l) => void log.push(l),
    signal: abort.signal,
    netMs: 60_000,
    pollMs: 3000,
    ...over,
  })
  return { push, clock, abort, sockets, log, last: () => sockets[sockets.length - 1] as FakeSocket }
}

/** What `next` answers, once it has: a test starts the wait, moves the world, and reads the answer. */
function asking(push: ReturnType<typeof held>['push'], more = false) {
  let answer: AskReason | 'stop' | undefined
  const done = push.next(more).then((r) => {
    answer = r
  })
  return { answer: () => answer, done }
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0))

describe('the address and the door', () => {
  test('the socket is the bridge’s own door path with https made wss, and the token goes in Access’s two headers', async () => {
    expect(socketUrl('https://space.northfield.example/agent/telegram')).toBe(
      'wss://space.northfield.example/agent/telegram/api/socket',
    )
    expect(socketUrl('https://space.northfield.example/agent/telegram///')).toBe(
      'wss://space.northfield.example/agent/telegram/api/socket',
    )
    const h = held()
    await tick()
    expect(h.sockets).toHaveLength(1)
    expect(h.last().url).toBe('wss://space.northfield.example/agent/telegram/api/socket')
    expect(h.last().headers).toEqual({ 'cf-access-client-id': 'id', 'cf-access-client-secret': 'secret' })
    h.abort.abort()
  })
})

describe('when the bridge asks the space', () => {
  test('with no connection (the space is older, or the line is down) it asks every few seconds, as it always did', async () => {
    const h = held()
    await tick()
    const a = asking(h.push)
    await h.clock.advance(2999)
    expect(a.answer()).toBeUndefined()
    await h.clock.advance(1)
    expect(a.answer()).toBe('poll')
    expect(h.push.up()).toBe(false)
    h.abort.abort()
  })

  test('the moment a connection is made it asks, once, and then waits for a nudge, asking on its own once a minute', async () => {
    const h = held()
    await tick()
    const first = asking(h.push)
    h.last().opens()
    await tick()
    expect(first.answer()).toBe('reconnect')
    expect(h.push.up()).toBe(true)

    const quiet = asking(h.push)
    await h.clock.advance(59_000)
    expect(quiet.answer()).toBeUndefined()
    await h.clock.advance(1000)
    expect(quiet.answer()).toBe('net')
    h.abort.abort()
  })

  test('a nudge ends the wait at once, however long it had to go', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const waiting = asking(h.push)
    await h.clock.advance(10_000)
    expect(waiting.answer()).toBeUndefined()
    h.last().says(JSON.stringify({ t: 'nudge' }))
    await tick()
    expect(waiting.answer()).toBe('nudge')
    h.abort.abort()
  })

  test('a nudge that comes while the bridge is busy with an ask is kept, and is answered at once by the next wait; several make one', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    h.last().says(JSON.stringify({ t: 'nudge' }))
    h.last().says(JSON.stringify({ t: 'nudge' }))
    h.last().says(JSON.stringify({ t: 'nudge' }))
    const next = asking(h.push)
    await tick()
    expect(next.answer()).toBe('nudge')
    const after = asking(h.push)
    await h.clock.advance(1000)
    expect(after.answer()).toBeUndefined()
    h.abort.abort()
  })

  test('after an answer that held work it asks again in a few seconds (the old pace), not after a minute, and a nudge cuts that short', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const more = asking(h.push, true)
    await h.clock.advance(2999)
    expect(more.answer()).toBeUndefined()
    await h.clock.advance(1)
    expect(more.answer()).toBe('more')
    const cut = asking(h.push, true)
    h.last().says(JSON.stringify({ t: 'nudge' }))
    await tick()
    expect(cut.answer()).toBe('nudge')
    h.abort.abort()
  })

  test('a taken outcome asks again at the old pace once, and then the minute resumes', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const waiting = asking(h.push)
    await h.clock.advance(2000)
    expect(waiting.answer()).toBeUndefined()
    h.push.again()
    await tick()
    await h.clock.advance(3000)
    expect(waiting.answer()).toBe('more')
    const after = asking(h.push)
    await h.clock.advance(10_000)
    expect(after.answer()).toBeUndefined()
    h.abort.abort()
  })

  test('frames that are not a nudge are ignored: the pong, text that is not JSON, and a frame of another kind', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const waiting = asking(h.push)
    h.last().says('pong')
    h.last().says('{not json')
    h.last().says(JSON.stringify({ t: 'something-else' }))
    h.last().says(JSON.stringify(null))
    h.last().says(42)
    await tick()
    expect(waiting.answer()).toBeUndefined()
    h.abort.abort()
  })

  test('when the connection drops during a wait, the wait becomes the few seconds of a bridge with none', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const waiting = asking(h.push)
    await h.clock.advance(20_000)
    h.last().drops()
    await tick()
    expect(h.push.up()).toBe(false)
    await h.clock.advance(3000)
    expect(waiting.answer()).toBe('poll')
    h.abort.abort()
  })
})

describe('connecting again', () => {
  test('after a drop it connects again in a second, and asks at once when it does', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await h.clock.advance(15_000)
    h.last().drops()
    await tick()
    expect(h.sockets).toHaveLength(1)
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(2)
    const a = asking(h.push)
    h.last().opens()
    await tick()
    expect(a.answer()).toBe('reconnect')
    h.abort.abort()
  })

  test('each attempt that fails waits twice as long as the one before, up to a minute, and a connection that held for a while starts the count again', async () => {
    const h = held()
    await tick()
    const waits: number[] = []
    let lastAt = h.clock.now()
    for (let i = 0; i < 9; i++) {
      h.last().failsToOpen()
      await tick()
      let waited = 0
      const before = h.sockets.length
      while (h.sockets.length === before && waited < 70_000) {
        await h.clock.advance(500)
        waited += 500
      }
      waits.push(h.clock.now() - lastAt)
      lastAt = h.clock.now()
    }
    expect(waits.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000])
    expect(waits[7]).toBe(60_000)

    h.last().opens()
    await h.clock.advance(20_000)
    h.last().drops()
    await tick()
    const before = h.sockets.length
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(before + 1)
    h.abort.abort()
  })

  test('a connection that opens and drops at once does not start the count again', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await h.clock.advance(200)
    h.last().drops()
    await tick()
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(2)
    h.last().opens()
    await h.clock.advance(200)
    h.last().drops()
    await tick()
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(2)
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(3)
    h.abort.abort()
  })

  test('an attempt that is never answered is given up on and tried again', async () => {
    const h = held()
    await tick()
    await h.clock.advance(15_000)
    expect(h.last().closedWith).not.toBeNull()
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(2)
    h.abort.abort()
  })

  test('a socket that cannot even be made is tried again with the same backoff and never throws out of the bridge', async () => {
    let tries = 0
    const clock = manualClock()
    const abort = new AbortController()
    startPush({
      url: 'wss://x.example/api/socket',
      headers: {},
      open: () => {
        tries++
        throw new Error('no such thing')
      },
      clock,
      log: () => {},
      signal: abort.signal,
      netMs: 60_000,
      pollMs: 3000,
    })
    await tick()
    expect(tries).toBe(1)
    await clock.advance(1000)
    expect(tries).toBe(2)
    await clock.advance(2000)
    expect(tries).toBe(3)
    abort.abort()
  })
})

describe('a line that has died', () => {
  test('is pinged every thirty seconds; an answer keeps it, and its silence ends it so the bridge connects again', async () => {
    const h = held()
    await tick()
    h.last().answers = false
    h.last().opens()
    await h.clock.advance(30_000)
    expect(h.last().sent).toEqual(['ping'])
    h.last().says('pong')
    await h.clock.advance(10_000)
    expect(h.last().closedWith).toBeNull()
    await h.clock.advance(20_000)
    expect(h.last().sent).toEqual(['ping', 'ping'])
    // This one is never answered.
    await h.clock.advance(10_000)
    expect(h.last().closedWith).not.toBeNull()
    expect(h.push.up()).toBe(false)
    await h.clock.advance(1000)
    expect(h.sockets).toHaveLength(2)
    h.abort.abort()
  })

  test('any frame heard counts as the line being alive, not only the pong', async () => {
    const h = held()
    await tick()
    h.last().answers = false
    h.last().opens()
    await h.clock.advance(30_000)
    h.last().says(JSON.stringify({ t: 'nudge' }))
    await h.clock.advance(10_000)
    expect(h.last().closedWith).toBeNull()
    h.abort.abort()
  })
})

describe('stopping', () => {
  test('the socket is closed when the bridge stops, nothing connects again, and a wait in progress ends as stopped', async () => {
    const h = held()
    await tick()
    h.last().opens()
    await tick()
    await asking(h.push).done
    const waiting = asking(h.push)
    await tick()
    h.abort.abort()
    await tick()
    expect(waiting.answer()).toBe('stop')
    expect(h.last().closedWith?.code).toBe(1000)
    await h.clock.advance(120_000)
    expect(h.sockets).toHaveLength(1)
    expect(await h.push.next(false)).toBe('stop')
  })
})
