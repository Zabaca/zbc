// The page's one live connection: a fake socket and fake timers stand in for the browser's, so what is asserted is what the screens are told
// (a part moved, or the connection came back after a gap) and what the connection sends. That the real socket reaches the real live object through the real Worker is a live check after a deploy,
// which no test runtime can make.
import { describe, expect, test } from 'bun:test'
import type { LivePart } from '@space/workspace'
import { AWAY_MS, CLOSE_SIGNED_OUT, DEBOUNCE_MS, KEEPALIVE_MS, LiveHub, type LiveEvent, LiveLink, LiveShell, OPEN_NET_MS, PONG_WAIT_MS, SAFETY_NET_MS, type LiveStatus, type SocketLike, backoffMs, readsOpen, socketUrl } from '../src/client/live'

class FakeSocket implements SocketLike {
  readyState = 0
  sent: string[] = []
  closed: { code?: number } | null = null
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(data)
  }
  close(code?: number) {
    this.closed = { code }
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.onopen?.({})
  }
  say(frame: unknown) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) })
  }
  drop(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

function rig() {
  const sockets: FakeSocket[] = []
  const timers: { fn: () => void; ms: number; live: boolean }[] = []
  const statuses: LiveStatus[] = []
  const told: { part: LivePart; conversation?: string }[] = []
  let reconnected = 0
  const link = new LiveLink({
    open: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      return s
    },
    page: { protocol: 'https:', host: 'space.northfield.example' },
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      ;(t as { live: boolean }).live = false
    },
    told: (f) => void told.push(f),
    reconnected: () => void reconnected++,
    status: (s) => void statuses.push(s),
  })
  const fire = (ms: number) => {
    const t = timers.find((x) => x.live && x.ms === ms)
    if (!t) throw new Error(`no timer of ${ms}ms`)
    t.live = false
    t.fn()
  }
  return { link, sockets, timers, statuses, told, reconnected: () => reconnected, fire }
}

const CHAT = { t: 'changed', part: 'chat', conversation: 'chat:channel:3' }

describe('the address the socket is opened at', () => {
  test('is the page’s own host at the live socket’s path, wss on https', () => {
    expect(socketUrl({ protocol: 'https:', host: 'space.northfield.example' })).toBe('wss://space.northfield.example/api/live')
    expect(socketUrl({ protocol: 'http:', host: 'localhost:4838' })).toBe('ws://localhost:4838/api/live')
  })

  test('a dropped socket tries again after 1, 2, 4, 8, 16 seconds, then every 30', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000])
  })
})

describe('the connection', () => {
  test('opens at once with no ticket (the Worker checks the person on this request), and passes on what a frame says', () => {
    const r = rig()
    r.link.start()
    expect(r.sockets).toHaveLength(1)
    expect(r.sockets[0]!.url).toBe('wss://space.northfield.example/api/live')
    r.sockets[0]!.open()
    expect(r.statuses).toEqual(['connecting', 'open'])
    r.sockets[0]!.say(CHAT)
    r.sockets[0]!.say({ t: 'changed', part: 'mail' })
    expect(r.told).toEqual([{ part: 'chat', conversation: 'chat:channel:3' }, { part: 'mail' }])
  })

  test('the first time it opens is not a gap: nothing is read again for it', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    expect(r.reconnected()).toBe(0)
  })

  test('a pong, a stray string, a part this build does not know and a frame that is not one tell no one', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    for (const other of ['pong', 'not json', { t: 'changed', part: 'weather' }, { t: 'hello' }, null]) r.sockets[0]!.say(other)
    expect(r.told).toEqual([])
  })

  test('a drop is retried after the backoff, and when it is open again the screens are told to read everything on view, because a message may have been missed', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.sockets[0]!.drop(1006)
    expect(r.statuses.at(-1)).toBe('reconnecting')
    r.fire(1000)
    expect(r.sockets).toHaveLength(2)
    expect(r.reconnected()).toBe(0)
    r.sockets[1]!.open()
    expect(r.reconnected()).toBe(1)
    expect(r.statuses.at(-1)).toBe('open')
    // A later quiet stretch is not a gap.
    r.sockets[1]!.say(CHAT)
    expect(r.reconnected()).toBe(1)
  })

  test('a connection that failed to open at all, then opens, reads everything too', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.drop(1006) // never opened
    r.fire(1000)
    r.sockets[1]!.open()
    expect(r.reconnected()).toBe(1)
  })

  test('before it has ever opened (no live object here) it stays quiet: not "reconnecting", and no read for each try', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.drop(1006)
    expect(r.statuses).toEqual(['connecting', 'off'])
    r.fire(1000)
    r.sockets[1]!.drop(1006)
    expect(r.statuses.every((s) => s !== 'reconnecting')).toBe(true)
    expect(r.reconnected()).toBe(0)
  })

  test('a sign-in that ended goes quiet and does not retry', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.sockets[0]!.drop(CLOSE_SIGNED_OUT)
    expect(r.statuses.at(-1)).toBe('off')
    expect(r.timers.some((t) => t.live && t.ms !== KEEPALIVE_MS)).toBe(false)
  })

  test('coming back to the page while a socket is open or connecting makes no second one; while it is down, tries now rather than wait out the backoff', () => {
    const r = rig()
    r.link.start()
    r.link.wake()
    r.link.wake()
    expect(r.sockets).toHaveLength(1)
    r.sockets[0]!.open()
    r.link.wake()
    expect(r.sockets).toHaveLength(1)
    expect(r.timers.filter((t) => t.live && t.ms === KEEPALIVE_MS)).toHaveLength(1)
    r.sockets[0]!.drop(1006)
    r.link.wake()
    expect(r.sockets).toHaveLength(2)
    // the backoff timer that was waiting is cancelled, so it does not make a third
    expect(r.timers.filter((t) => t.live && t.ms === 1000)).toHaveLength(0)
  })

  test('an older socket closing does not stop the newer one’s ping, and a late frame from a socket let go says nothing', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.sockets[0]!.drop(1006)
    r.fire(1000)
    r.sockets[1]!.open()
    r.sockets[0]!.onclose?.({ code: 1006 })
    expect(r.timers.filter((t) => t.live && t.ms === KEEPALIVE_MS)).toHaveLength(1)
    r.sockets[0]!.say(CHAT)
    expect(r.told).toEqual([])
  })

  test('it keeps the connection from going quiet with a ping every thirty seconds, and stops everything when the page leaves', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.fire(KEEPALIVE_MS)
    expect(r.sockets[0]!.sent.at(-1)).toBe('ping')
    r.link.stop()
    expect(r.sockets[0]!.closed?.code).toBe(1000)
    expect(r.timers.some((t) => t.live)).toBe(false)
    r.sockets[0]!.say(CHAT)
    expect(r.told).toEqual([])
  })
})

describe('a socket that has stopped answering', () => {
  test('a ping nothing answers within the wait ends the socket and opens another, and the new one coming up is a gap, so the screens read once', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.fire(KEEPALIVE_MS)
    expect(r.sockets[0]!.sent).toEqual(['ping'])
    r.fire(PONG_WAIT_MS)
    expect(r.sockets[0]!.closed?.code).toBe(1000)
    expect(r.statuses.at(-1)).toBe('reconnecting')
    // Its own close arriving late changes nothing.
    r.sockets[0]!.onclose?.({ code: 1006 })
    r.fire(1000)
    expect(r.sockets).toHaveLength(2)
    expect(r.reconnected()).toBe(0)
    r.sockets[1]!.open()
    expect(r.reconnected()).toBe(1)
  })

  test('any word back is the answer: the wait is let go and the socket kept', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.fire(KEEPALIVE_MS)
    r.sockets[0]!.say('pong')
    expect(r.timers.filter((t) => t.live && t.ms === PONG_WAIT_MS)).toHaveLength(0)
    expect(r.sockets).toHaveLength(1)
    expect(r.reconnected()).toBe(0)
  })

  test('the page coming back asks an open socket whether it is there (one ping, whatever the number of times it is asked), and does not open a second', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.link.wake()
    r.link.wake()
    expect(r.sockets).toHaveLength(1)
    expect(r.sockets[0]!.sent.filter((m) => m === 'ping')).toHaveLength(2)
    expect(r.timers.filter((t) => t.live && t.ms === PONG_WAIT_MS)).toHaveLength(1)
    r.fire(PONG_WAIT_MS)
    expect(r.statuses.at(-1)).toBe('reconnecting')
  })

  test('a socket that closes by itself drops the wait, so a later one is not taken for dead by it', () => {
    const r = rig()
    r.link.start()
    r.sockets[0]!.open()
    r.fire(KEEPALIVE_MS)
    r.sockets[0]!.drop(1006)
    expect(r.timers.filter((t) => t.live && t.ms === PONG_WAIT_MS)).toHaveLength(0)
  })
})

/** The page's decisions about reading everything, over a hub whose calls are counted, a clock and timers of the test's. */
function shellRig(hidden = false) {
  const r = rig()
  let now = 1_000_000
  let isHidden = hidden
  const everything: number[] = []
  const hub = new LiveHub({ setTimer: () => null, clearTimer: () => undefined, hidden: () => isHidden })
  hub.everything = () => void everything.push(now)
  let shown = 0
  hub.shown = () => void shown++
  const netTimers = r.timers
  const shell = new LiveShell(hub, {
    link: (handlers) =>
      new LiveLink({
        open: (url) => {
          const s = new FakeSocket(url)
          r.sockets.push(s)
          return s
        },
        page: { protocol: 'https:', host: 'space.northfield.example' },
        setTimer: (fn, ms) => {
          const t = { fn, ms, live: true }
          netTimers.push(t)
          return t
        },
        clearTimer: (t) => {
          ;(t as { live: boolean }).live = false
        },
        ...handlers,
      }),
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true }
      netTimers.push(t)
      return t
    },
    clearTimer: (t) => {
      ;(t as { live: boolean }).live = false
    },
    now: () => now,
    hidden: () => isHidden,
  })
  const net = (ms: number) => netTimers.filter((t) => t.live && t.ms === ms)
  return {
    shell,
    hub,
    sockets: r.sockets,
    everything,
    net,
    shown: () => shown,
    go: (ms: number) => void (now += ms),
    hide: (h: boolean) => void (isHidden = h),
    fire: (ms: number) => {
      const t = net(ms)[0]
      if (!t) throw new Error(`no timer of ${ms}ms`)
      t.live = false
      t.fn()
    },
  }
}

describe('when the page reads everything again', () => {
  test('a socket that is open and healthy is read once an hour, and the net with none is ten minutes', () => {
    expect([OPEN_NET_MS, SAFETY_NET_MS]).toEqual([3_600_000, 600_000])
    const s = shellRig()
    s.shell.start()
    expect(s.net(SAFETY_NET_MS)).toHaveLength(1)
    s.sockets[0]!.open()
    expect(s.net(SAFETY_NET_MS)).toHaveLength(0)
    expect(s.net(OPEN_NET_MS)).toHaveLength(1)
    expect(s.everything).toEqual([])
    s.fire(OPEN_NET_MS)
    expect(s.everything).toHaveLength(1)
    // And it is asked again an hour on, not before.
    expect(s.net(OPEN_NET_MS)).toHaveLength(1)
  })

  test('a connection that keeps failing to open does not push the ten minutes out each time it tries', () => {
    const s = shellRig()
    s.shell.start()
    const first = s.net(SAFETY_NET_MS)[0]
    for (const wait of [1000, 2000, 4000]) {
      s.sockets.at(-1)!.drop(1006)
      s.fire(wait)
    }
    expect(s.sockets).toHaveLength(4)
    expect(first!.live).toBe(true)
    expect(s.net(SAFETY_NET_MS)).toHaveLength(1)
  })

  test('the connection coming back after a gap is the catch-up, and starts the hour again', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    const hour = s.net(OPEN_NET_MS)[0]
    s.sockets[0]!.drop(1006)
    expect(s.everything).toHaveLength(0)
    s.fire(1000)
    s.sockets[1]!.open()
    expect(s.everything).toHaveLength(1)
    expect(hour!.live).toBe(false)
    expect(s.net(OPEN_NET_MS)).toHaveLength(1)
  })

  test('the net that falls due while the tab is out of sight reads nothing, and the next is a full wait on', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    s.hide(true)
    s.shell.visibility()
    s.fire(OPEN_NET_MS)
    expect(s.everything).toEqual([])
    expect(s.net(OPEN_NET_MS)).toHaveLength(1)
  })

  test('shown after a short absence on an open socket: the screens told meanwhile are called (hub.shown), nothing more, and the socket is asked whether it is there', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    s.hide(true)
    s.shell.visibility()
    s.go(AWAY_MS - 1)
    s.hide(false)
    s.shell.visibility()
    expect(s.shown()).toBe(1)
    expect(s.everything).toEqual([])
    expect(s.sockets[0]!.sent.at(-1)).toBe('ping')
  })

  test('shown after the absence of AWAY_MS: one catch-up, whatever the socket says', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    s.hide(true)
    s.shell.visibility()
    s.shell.visibility()
    s.go(AWAY_MS)
    s.hide(false)
    s.shell.visibility()
    expect(s.everything).toHaveLength(1)
    // Said again by the browser (a focus too, a second visibilitychange): the absence is over, it is not another.
    s.shell.visibility()
    expect(s.everything).toHaveLength(1)
  })

  test('shown with no live connection at all: it reads, as nothing could have told it; shown while the connection is being opened again, it does not (the reconnect is the read)', () => {
    const off = shellRig()
    off.shell.start()
    off.sockets[0]!.drop(1006)
    off.hide(true)
    off.shell.visibility()
    off.hide(false)
    off.shell.visibility()
    expect(off.everything).toHaveLength(1)

    const again = shellRig()
    again.shell.start()
    again.sockets[0]!.open()
    again.sockets[0]!.drop(1006)
    again.hide(true)
    again.shell.visibility()
    again.hide(false)
    again.shell.visibility()
    expect(again.everything).toEqual([])
    again.sockets.at(-1)!.open()
    expect(again.everything).toHaveLength(1)
  })

  test('the network coming back on a tab on view tries the connection and calls the screens waiting; on a hidden tab it does nothing', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    s.sockets[0]!.drop(1006)
    s.shell.online()
    expect(s.sockets).toHaveLength(2)
    expect(s.shown()).toBe(1)
    s.hide(true)
    s.shell.online()
    expect(s.shown()).toBe(1)
  })

  test('stopped: no net, no socket, and a late visibility change does nothing', () => {
    const s = shellRig()
    s.shell.start()
    s.sockets[0]!.open()
    s.shell.stop()
    expect(s.net(OPEN_NET_MS)).toHaveLength(0)
    expect(s.hub.status).toBe('off')
    s.shell.visibility()
    s.shell.online()
    expect(s.everything).toEqual([])
  })
})

describe('which screens a frame is for', () => {
  function hubRig() {
    const timers: { fn: () => void; ms: number; live: boolean }[] = []
    let hidden = false
    const hub = new LiveHub({
      hidden: () => hidden,
      setTimer: (fn, ms) => {
        const t = { fn, ms, live: true }
        timers.push(t)
        return t
      },
      clearTimer: (t) => {
        ;(t as { live: boolean }).live = false
      },
    })
    const calls = (parts: LivePart[]) => {
      const got: LiveEvent[] = []
      const stop = hub.subscribe(parts, (e) => void got.push(e))
      return { got, stop }
    }
    const settle = () => {
      for (const t of timers.filter((x) => x.live)) {
        t.live = false
        t.fn()
      }
    }
    return { hub, calls, settle, timers, hide: (h: boolean) => void (hidden = h) }
  }

  test('only the screens that draw the part are called, and the ones that do not are not read at all', () => {
    const { hub, calls, settle } = hubRig()
    const list = calls(['mail'])
    const today = calls(['mail', 'chat', 'calls', 'documents'])
    const knowledge = calls(['knowledge'])
    const forms = calls(['documents'])
    hub.told({ part: 'mail' })
    settle()
    expect(list.got).toEqual([{ part: 'mail', named: null }])
    expect(today.got).toEqual([{ part: 'mail', named: null }])
    expect(knowledge.got).toEqual([])
    expect(forms.got).toEqual([])
    hub.told({ part: 'knowledge' })
    settle()
    expect(knowledge.got).toEqual([{ part: 'knowledge', named: null }])
    expect(list.got).toHaveLength(1)
  })

  test('a screen is told what the message named, and reads its open conversation again only if that is it or if none was named', () => {
    const { hub, calls, settle } = hubRig()
    const chat = calls(['chat'])
    hub.told({ part: 'chat', conversation: 'chat:channel:3' })
    settle()
    const named = chat.got.at(-1)!
    expect(named.named).toEqual(new Set(['chat:channel:3']))
    expect(readsOpen(named, 'chat:channel:3')).toBe(true)
    expect(readsOpen(named, 'chat:channel:4')).toBe(false)
    expect(readsOpen(named, null)).toBe(false)
    hub.told({ part: 'chat' })
    settle()
    const none = chat.got.at(-1)!
    expect(none.named).toBeNull()
    expect(readsOpen(none, 'chat:channel:4')).toBe(true)
    expect(readsOpen(none, null)).toBe(false) // nothing open, nothing to read
  })

  test('a burst is one call: two conversations named and one that names none within the wait is a call that names none', () => {
    const { hub, calls, settle } = hubRig()
    const chat = calls(['chat'])
    hub.told({ part: 'chat', conversation: 'chat:channel:3' })
    hub.told({ part: 'chat', conversation: 'chat:channel:4' })
    settle()
    expect(chat.got).toHaveLength(1)
    expect(chat.got[0]!.named).toEqual(new Set(['chat:channel:3', 'chat:channel:4']))
    hub.told({ part: 'chat', conversation: 'chat:channel:3' })
    hub.told({ part: 'chat' })
    settle()
    expect(chat.got).toHaveLength(2)
    expect(chat.got[1]!.named).toBeNull()
  })

  test('the wait is short, and a message that arrives inside it does not start another', () => {
    const { hub, calls, timers } = hubRig()
    calls(['mail'])
    hub.told({ part: 'mail' })
    hub.told({ part: 'mail' })
    expect(timers.filter((t) => t.live)).toHaveLength(1)
    expect(timers[0]!.ms).toBe(DEBOUNCE_MS)
  })

  test('when the connection comes back every screen is called, whatever it draws, with nothing named', () => {
    const { hub, calls, settle } = hubRig()
    const list = calls(['mail'])
    const knowledge = calls(['knowledge'])
    hub.everything()
    settle()
    expect(list.got).toEqual([{ part: null, named: null }])
    expect(knowledge.got).toEqual([{ part: null, named: null }])
  })

  test('a hidden tab holds what it is told and is not called: no read for a tab nobody is looking at', () => {
    const { hub, calls, settle, timers, hide } = hubRig()
    const list = calls(['mail'])
    const knowledge = calls(['knowledge'])
    hide(true)
    hub.told({ part: 'mail' })
    hub.told({ part: 'mail', conversation: 'c1' })
    hub.everything()
    settle()
    expect(timers).toHaveLength(0)
    expect(list.got).toEqual([])
    expect(knowledge.got).toEqual([])
  })

  test('shown again, it reads once for everything it was told while hidden, with what was named, and not before', () => {
    const { hub, calls, settle, hide } = hubRig()
    const list = calls(['mail'])
    const knowledge = calls(['knowledge'])
    hide(true)
    hub.told({ part: 'mail', conversation: 'c1' })
    hub.told({ part: 'mail', conversation: 'c2' })
    hub.told({ part: 'mail', conversation: 'c3' })
    settle()
    hide(false)
    hub.shown()
    settle()
    expect(list.got).toHaveLength(1)
    expect(list.got[0]!.named).toEqual(new Set(['c1', 'c2', 'c3']))
    // The screen that draws what did not move has nothing to read.
    expect(knowledge.got).toEqual([])
    // And it is done: showing again with nothing told reads nothing.
    hub.shown()
    settle()
    expect(list.got).toHaveLength(1)
  })

  test('a tab that was told while hidden and a message that names none: it reads its open conversation again too', () => {
    const { hub, calls, settle, hide } = hubRig()
    const chat = calls(['chat'])
    hide(true)
    hub.told({ part: 'chat', conversation: 'chat:channel:3' })
    hub.told({ part: 'chat' })
    hide(false)
    hub.shown()
    settle()
    expect(chat.got).toHaveLength(1)
    expect(chat.got[0]!.named).toBeNull()
  })

  test('a tab that goes hidden inside the wait is not called when the wait ends, and is when it is shown', () => {
    const { hub, calls, settle, hide } = hubRig()
    const list = calls(['mail'])
    hub.told({ part: 'mail' })
    hide(true)
    settle()
    expect(list.got).toEqual([])
    hide(false)
    hub.shown()
    settle()
    expect(list.got).toEqual([{ part: 'mail', named: null }])
  })

  test('what a screen was told while the tab was hidden, and that everything may have moved, is one call when it is shown, and what was held is not kept for the next show', () => {
    const { hub, settle, hide } = hubRig()
    const got: LiveEvent[] = []
    hub.subscribe(['mail'], (e) => void got.push(e))
    hide(true)
    hub.told({ part: 'mail' })
    hub.everything()
    settle()
    expect(got).toEqual([])
    hide(false)
    hub.shown()
    settle()
    expect(got).toEqual([{ part: null, named: null }])
    hide(true)
    hide(false)
    hub.shown()
    settle()
    expect(got).toHaveLength(1)
  })

  test('shown on a visible tab (the network came back) loses nothing: an event inside its wait is still read, once', () => {
    const { hub, settle } = hubRig()
    const got: LiveEvent[] = []
    hub.subscribe(['mail'], (e) => void got.push(e))
    hub.told({ part: 'mail' })
    hub.shown()
    settle()
    expect(got).toHaveLength(1)
  })

  test('a visible tab is read as it always was', () => {
    const { hub, calls, settle } = hubRig()
    const list = calls(['mail'])
    hub.told({ part: 'mail' })
    settle()
    expect(list.got).toHaveLength(1)
  })

  test('a screen that has gone is not called, even by a message already waiting', () => {
    const { hub, calls, settle } = hubRig()
    const list = calls(['mail'])
    hub.told({ part: 'mail' })
    list.stop()
    settle()
    expect(list.got).toEqual([])
  })

  test('the status is held for the screen that says whether chat is live, and it is told when it changes', () => {
    const { hub } = hubRig()
    let heard = 0
    const stop = hub.onStatus(() => void heard++)
    hub.setStatus('open')
    hub.setStatus('open')
    hub.setStatus('reconnecting')
    expect([hub.status, heard]).toEqual(['reconnecting', 2])
    stop()
    hub.setStatus('off')
    expect(heard).toBe(2)
  })
})
