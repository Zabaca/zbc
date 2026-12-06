// The page's one live connection (the space's ADR 0019): a WebSocket to the company's live object, opened on the space's own address, kept open by
// reconnecting, and used for one thing: to learn that a PART moved (mail, chat, calls, documents, knowledge), so the screens that draw it read again. A frame never carries what changed, and nothing here edits a screen.
//
// One connection per tab, held by the shell (`LiveProvider`, liveHub.tsx), whatever tab the person is on. The screens do not open sockets: each says which parts it draws (`useLive`) and is called when one moves. The
// decisions are pure and checked in test/live.test.ts: `LiveLink` owns the socket and the timers with its browser pieces passed in so a fake socket drives it, and `LiveHub` routes a frame to the screens that draw its part.
//
// A MESSAGE CAN BE LOST (the socket was down, the object restarted), and a page whose socket is healthy has no way to know it, so the page reads again only when it has a reason (`LiveShell`, below): the connection came
// back after a gap (also a socket that stopped answering its ping, which the page drops and opens again), the page was away for five minutes and is shown again, there is no live connection at all (every ten minutes, and
// whenever it is shown), or, as the last net for a message the object lost on a socket that stayed up, an hour went by. A page with a healthy socket that nobody is looking at asks for nothing. Each of these is ONE catch-up:
// the hub tells every screen it draws something, and each reads once (`LiveHub.everything`); the screens keep no timer and no focus listener of their own.

import { LIVE_CLOSE_SIGNED_OUT, LIVE_SOCKET_PATH, type LivePart, parseLiveFrame } from '@space/workspace'

/** What the socket closes with when the sign-in has ended: the page goes quiet, and the screens' own reads show the sign-in notice. */
export const CLOSE_SIGNED_OUT = LIVE_CLOSE_SIGNED_OUT

/** A dropped socket tries again after 1 second, then 2, 4, 8, 16, then every 30. */
export const backoffMs = (attempt: number): number => Math.min(30_000, 1000 * 2 ** Math.max(0, attempt))

/** How often the page tells the socket it is there, so a quiet connection is not dropped on the way. The runtime answers it without waking the object. */
export const KEEPALIVE_MS = 30_000

/** How long a ping may go unanswered before the socket is taken for dead (a phone that slept, a network that changed: the browser may not say so for minutes) and the page opens another. */
export const PONG_WAIT_MS = 10_000

/** With no live connection (none open or held: the dev server, a deploy mid-move) a page reads again this often while it is on view, as every screen once did on its own. */
export const SAFETY_NET_MS = 600_000

/** With the connection open, the one catch-up an hour is the net for a message the live object lost while the socket stayed up. Nothing in the page can see such a loss; everything it can see (a drop, a silence) is caught sooner. */
export const OPEN_NET_MS = 3_600_000

/** A page that was out of sight this long reads once when it is shown again, whatever its socket says. A shorter absence on a socket that answers a ping reads only what the page was told meanwhile. */
export const AWAY_MS = 300_000

/** The address to open: the page's own host, at the live socket's path. */
export function socketUrl(page: { protocol: string; host: string }): string {
  return `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}${LIVE_SOCKET_PATH}`
}

export type LiveStatus = 'connecting' | 'open' | 'reconnecting' | 'off'

export interface SocketLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: { code: number }) => void) | null
}

export interface LiveDeps {
  open(url: string): SocketLike
  page: { protocol: string; host: string }
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(timer: unknown): void
  /** A part moved. */
  told(frame: { part: LivePart; conversation?: string }): void
  /** The connection is back after a gap: whatever was said meanwhile was missed, so everything on view is read again. */
  reconnected(): void
  status(status: LiveStatus): void
}

const OPEN = 1

export class LiveLink {
  private socket: SocketLike | null = null
  private attempt = 0
  private retry: unknown = null
  private keepalive: unknown = null
  /** The wait for an answer to a ping: any message from the socket ends it, and its end is a socket taken for dead. */
  private deadline: unknown = null
  private stopped = false
  /** True once the connection has been lost or failed to open: the next time it opens, messages may have been missed. */
  private gap = false
  /** True once the socket has opened at all: a connection that never does (no live object here) stays quiet. */
  private everOpened = false

  constructor(private readonly d: LiveDeps) {}

  start(): void {
    this.open()
  }

  /**
   * The page is shown again, or the network is back: try now rather than wait out the backoff. A socket that is still connecting is left alone: a second socket would leave the first one running with
   * nothing to close it. A socket that is open is asked whether it is there (a ping, which the runtime answers): if nothing answers it is dropped and another opened, and the connection coming back
   * is what reads the page again.
   */
  wake(): void {
    if (this.stopped) return
    if (this.socket !== null && this.socket.readyState === OPEN) return this.ping(this.socket)
    if (this.socket !== null && this.socket.readyState < OPEN) return
    if (this.retry !== null) this.d.clearTimer(this.retry)
    this.retry = null
    this.attempt = 0
    this.open()
  }

  stop(): void {
    this.stopped = true
    if (this.retry !== null) this.d.clearTimer(this.retry)
    if (this.keepalive !== null) this.d.clearTimer(this.keepalive)
    this.noDeadline()
    this.socket?.close(1000, 'leaving')
    this.socket = null
  }

  /** Say "ping" and wait for any word back (the runtime's own "pong"). One wait at a time: a second ping inside it adds none. */
  private ping(socket: SocketLike): void {
    if (socket.readyState === OPEN) socket.send('ping')
    if (this.deadline === null) this.deadline = this.d.setTimer(() => this.silent(socket), PONG_WAIT_MS)
  }

  private noDeadline(): void {
    if (this.deadline !== null) this.d.clearTimer(this.deadline)
    this.deadline = null
  }

  /** Nothing answered the ping: the socket is taken for dead, let go, and another is opened. Whatever it should have said is read by the catch-up when the new one is up. */
  private silent(socket: SocketLike): void {
    this.deadline = null
    if (this.socket !== socket || this.stopped) return
    if (this.keepalive !== null) this.d.clearTimer(this.keepalive)
    this.socket = null
    try {
      socket.close(1000, 'silent')
    } catch {
      // Already closed.
    }
    this.retryLater()
  }

  private retryLater(): void {
    if (this.stopped) return
    this.gap = true
    // Before the first time it ever opened (no live object here: the dev server, a deploy mid-move) it says nothing; once it has been up, a drop is "reconnecting".
    this.d.status(this.everOpened ? 'reconnecting' : 'off')
    this.retry = this.d.setTimer(() => {
      this.retry = null
      this.open()
    }, backoffMs(this.attempt++))
  }

  private end(): void {
    this.stopped = true
    this.d.status('off')
  }

  private open(): void {
    if (this.stopped) return
    this.d.status(this.everOpened ? 'reconnecting' : 'connecting')
    const socket = this.d.open(socketUrl(this.d.page))
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.attempt = 0
      this.everOpened = true
      this.d.status('open')
      if (this.gap) {
        this.gap = false
        this.d.reconnected()
      }
      if (this.keepalive !== null) this.d.clearTimer(this.keepalive)
      const ping = () => {
        if (this.socket !== socket) return
        this.ping(socket)
        this.keepalive = this.d.setTimer(ping, KEEPALIVE_MS)
      }
      this.keepalive = this.d.setTimer(ping, KEEPALIVE_MS)
    }
    socket.onmessage = (e) => {
      if (this.socket !== socket) return // a socket the page has let go of says nothing to the screens
      this.noDeadline() // any word is the answer to a ping: it is there
      if (typeof e.data !== 'string') return
      const frame = parseLiveFrame(e.data)
      if (frame) this.d.told(frame)
    }
    socket.onclose = (e) => {
      // Only the current socket's ping is this one's to stop: an older socket closing must not stop the newer one's.
      if (this.socket !== socket) return
      if (this.keepalive !== null) this.d.clearTimer(this.keepalive)
      this.noDeadline()
      this.socket = null
      if (this.stopped) return
      // The sign-in ended: asking again would be refused. The screens' own reads show the sign-in notice.
      if (e.code === CLOSE_SIGNED_OUT) return this.end()
      this.retryLater()
    }
  }
}

/** The browser's pieces: a WebSocket on this page's address, and the timers. */
export function browserLink(handlers: Pick<LiveDeps, 'told' | 'reconnected' | 'status'>): LiveLink {
  return new LiveLink({
    open: (url) => new WebSocket(url) as unknown as SocketLike,
    page: window.location,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    ...handlers,
  })
}

// ── When the page reads everything again ──────────────────────────────────────────────────────────────────────────────────

export interface ShellDeps {
  link(handlers: Pick<LiveDeps, 'told' | 'reconnected' | 'status'>): LiveLink
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(timer: unknown): void
  now(): number
  /** Whether the tab is out of sight. */
  hidden(): boolean
}

/**
 * The page's whole answer to "should it read again?", in one place, so no screen has a timer or a focus listener of its own. A screen is told by the hub: when a part it draws moves (a frame), and when
 * EVERYTHING may have (`LiveHub.everything`), which is what this decides, and does at most once for a reason:
 *
 *  - the connection came back after a gap: reconnecting is the catch-up. A socket that stopped answering its ping is dropped and opened again, so it is a gap too;
 *  - the tab is shown again after `AWAY_MS` out of sight: one catch-up. A shorter absence on a socket that answers a ping reads only what the screens were told meanwhile (`LiveHub.shown`);
 *  - the tab is shown again with no live connection at all (`off`: the dev server, a deploy mid-move, a sign-in ended): nothing could have told it, so it reads;
 *  - the net: with no live connection every `SAFETY_NET_MS`, with it open every `OPEN_NET_MS`, and only while the tab is on view (a hidden tab's turn is the return's).
 *
 * A window gaining focus is not a reason: a visible page is told as it happens. A catch-up of any kind starts the net's wait again.
 */
export class LiveShell {
  private readonly link: LiveLink
  private status: LiveStatus = 'off'
  private net: unknown = null
  private netMs = 0
  private awayAt: number | null = null
  /** The net fell due while the tab was out of sight and so read nothing: a return, of any length, makes the catch-up it owes. */
  private overdue = false
  private running = false

  constructor(
    private readonly hub: LiveHub,
    private readonly d: ShellDeps,
  ) {
    this.link = d.link({
      told: (frame) => hub.told(frame),
      reconnected: () => this.catchUp(),
      status: (s) => {
        this.status = s
        hub.setStatus(s)
        this.arm(false)
      },
    })
  }

  start(): void {
    this.running = true
    if (this.d.hidden()) this.awayAt = this.d.now()
    this.arm(true)
    this.link.start()
  }

  stop(): void {
    this.running = false
    if (this.net !== null) this.d.clearTimer(this.net)
    this.net = null
    this.link.stop()
    this.hub.setStatus('off')
  }

  /** The tab went out of sight or came back (`visibilitychange`). */
  visibility(): void {
    if (!this.running) return
    if (this.d.hidden()) {
      this.awayAt ??= this.d.now()
      return
    }
    const away = this.awayAt === null ? 0 : this.d.now() - this.awayAt
    this.awayAt = null
    this.hub.shown()
    // `reconnecting`: the connection is being opened again and its coming back is the catch-up. `connecting`: the page has only just opened.
    if (away >= AWAY_MS || this.status === 'off' || this.overdue) this.catchUp()
    this.link.wake()
  }

  /** The network is back. */
  online(): void {
    if (!this.running || this.d.hidden()) return
    this.hub.shown()
    this.link.wake()
  }

  private catchUp(): void {
    this.overdue = false
    this.hub.everything()
    this.arm(true)
  }

  /**
   * The net's wait, for the way the page is connected. It starts again from now after a catch-up, and when the way changes (open or not); a socket that keeps failing to open is one way, and must not push the net out each time.
   */
  private arm(fresh: boolean): void {
    if (!this.running) return
    const ms = this.status === 'open' ? OPEN_NET_MS : SAFETY_NET_MS
    if (this.net !== null) {
      if (!fresh && ms === this.netMs) return
      this.d.clearTimer(this.net)
    }
    this.netMs = ms
    this.net = this.d.setTimer(() => {
      this.net = null
      if (this.d.hidden()) this.overdue = true
      else this.hub.everything()
      this.arm(true)
    }, ms)
  }
}

/** The browser's pieces for the shell: its socket, its timers, its clock and whether the tab is out of sight. */
export const browserShell = (hub: LiveHub): LiveShell =>
  new LiveShell(hub, {
    link: browserLink,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    hidden: () => document.visibilityState !== 'visible',
  })

// ── Which screens a frame is for ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a screen is told. `part` is the one that moved, or null when everything may have (the connection came back). `named` is the conversations the messages named: null when one named none, which means "any of
 * them may have changed", so a screen reads its open conversation again; a set when every message named a conversation, so a screen reads its open conversation again only if it is one of them.
 */
export interface LiveEvent {
  part: LivePart | null
  named: ReadonlySet<string> | null
}

/** Whether a screen showing `openKey` (the conversation open, or null for none) reads the conversation again for this event. */
export const readsOpen = (e: LiveEvent, openKey: string | null): boolean => openKey !== null && (e.named === null || e.named.has(openKey))

/** A burst of messages is one read: a screen is called at most once this long after the first of them. */
export const DEBOUNCE_MS = 300

interface Subscriber {
  parts: ReadonlySet<LivePart>
  fn(event: LiveEvent): void
  /** What has been said since this subscriber was last called, held until the timer fires. */
  pending: { parts: Set<LivePart>; named: Set<string>; none: boolean; everything: boolean } | null
  timer: unknown
}

export class LiveHub {
  private readonly subscribers = new Set<Subscriber>()
  private current: LiveStatus = 'off'
  private readonly listeners = new Set<() => void>()

  /**
   * `hidden` says whether the tab is out of sight (`document.visibilityState` is not visible); without it the tab is always read, as a screen drawn alone in a test is. A hidden tab is not read for what it is told:
   * the hub keeps what was said (the parts and the conversations named) and the screens are called once, by `shown`, when the tab is on view again. A screen reads only through the hub: `LiveShell` is what tells it
   * everything may have moved (a connection that came back, a page away for long, no connection at all).
   */
  constructor(
    private readonly timers: {
      setTimer(fn: () => void, ms: number): unknown
      clearTimer(t: unknown): void
      hidden?: () => boolean
    },
  ) {}

  /**
   * The screens that draw `parts` are called when one of them moves, and, whatever they draw, when everything may have. Returns the way to stop.
   */
  subscribe(parts: readonly LivePart[], fn: (event: LiveEvent) => void): () => void {
    const s: Subscriber = { parts: new Set(parts), fn, pending: null, timer: null }
    this.subscribers.add(s)
    return () => {
      this.subscribers.delete(s)
      if (s.timer !== null) this.timers.clearTimer(s.timer)
    }
  }

  /** A part moved: every screen that draws it is called, once for a burst. */
  told(frame: { part: LivePart; conversation?: string }): void {
    for (const s of this.subscribers) {
      if (!s.parts.has(frame.part)) continue
      this.hold(s, frame.part, frame.conversation)
    }
  }

  /** Everything may have moved (the connection came back after a gap, the page was away for long): every screen is called, with nothing named, whatever it draws. */
  everything(): void {
    for (const s of this.subscribers) this.hold(s, null, undefined)
  }

  private hold(s: Subscriber, part: LivePart | null, conversation: string | undefined): void {
    const pending = (s.pending ??= { parts: new Set(), named: new Set(), none: false, everything: false })
    if (part !== null) pending.parts.add(part)
    else pending.everything = true
    if (conversation === undefined) pending.none = true
    else pending.named.add(conversation)
    this.wait(s)
  }

  /** The tab is on view again: every screen that was told something while it was out of sight is called, once, as a burst (one that is already waiting out its 300 ms is left to). */
  shown(): void {
    for (const s of this.subscribers) if (s.pending !== null) this.wait(s)
  }

  /** Call the screen after the burst's wait, unless the tab is out of sight, when what it was told stays held for `shown`. */
  private wait(s: Subscriber): void {
    if (s.timer !== null || this.timers.hidden?.() === true) return
    s.timer = this.timers.setTimer(() => {
      s.timer = null
      // Gone out of sight inside the wait: what was said stays held.
      if (this.timers.hidden?.() === true) return
      const p = s.pending
      s.pending = null
      if (!p || !this.subscribers.has(s)) return
      // Everything (a reconnect) or messages from more than one part: the screen reads all it draws, and `part` says which only when it is one.
      const parts = [...p.parts]
      s.fn({ part: parts.length === 1 && !p.everything ? (parts[0] as LivePart) : null, named: p.none ? null : p.named })
    }, DEBOUNCE_MS)
  }

  get status(): LiveStatus {
    return this.current
  }

  setStatus(status: LiveStatus): void {
    if (status === this.current) return
    this.current = status
    for (const l of this.listeners) l()
  }

  onStatus(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
