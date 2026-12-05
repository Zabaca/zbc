/**
 * The bridge's held connection to the space, and what it decides about when to ask.
 *
 * The bridge holds ONE WebSocket to its own door (`<door>/api/socket`, with the service token in Access's two headers, as every call has). The space sends it one frame when it has stored work for it, `{"t":"nudge"}`, and
 * the bridge then makes its ordinary work request: the socket carries no work, no state and no secret, only "ask now", so a frame lost or a socket that never opened costs the bridge a late ask and never any work.
 *
 * ── WHEN THE BRIDGE ASKS (`next`) ────────────────────────────────────────
 * - on a nudge, at once; a nudge that comes while the bridge is busy with an ask is kept and answered by its next wait (several make one);
 * - the moment a connection is made, at once (`reconnect`), for whatever was stored while it was down;
 * - once a minute while the socket is up (`net`), so a nudge that never arrived is found within a minute;
 * - every `pollMs` (three seconds) while the socket is down, which is what the bridge always did and what an older space with no socket path (it answers the upgrade with a refusal) still gets: deploy order does not matter;
 * - `pollMs` after an answer that gave the bridge something NEW to do (`more`: a read mark or send it began, a file or chat it did not already hold), and once after the space took something of the bridge's (`again`), the old pace for a drain that goes a few chats at a time. An answer that only offers again what the bridge holds is followed by the minute.
 *
 * ── THE LINE ─────────────────────────────────────────────────────────────
 * A reconnect waits 1 second, doubling after each attempt that did not hold (a connection up for `steadyMs` starts the count again) to a minute. A ping every 30 seconds is answered by the space's object without waking it
 * (`pong`); a line that has said nothing for `pongWithinMs` after a ping is closed and made again, which is how a half-open connection is found. The space ends the socket itself an hour after it opened (close code 4402),
 * and the bridge makes it again like any other drop, a second later. The bridge never stops for a socket: every failure here is logged and retried, and none reaches the sync.
 *
 * Tested with a fake socket and a clock a test moves (test/push.test.ts); the real socket through the space's door is the hand test.
 */
import type { Clock } from './bridge'

export type AskReason = 'nudge' | 'reconnect' | 'net' | 'poll' | 'more'

/** The part of a WebSocket the bridge uses (Bun's `WebSocket` is one). */
export interface SocketLike {
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code?: number }) => void) | null
  onerror: ((event?: unknown) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface PushOptions {
  /** `wss://<space>/agent/telegram/api/socket` (`socketUrl`). */
  url: string
  /** Access's two headers: the bridge's service token. Never logged. */
  headers: Record<string, string>
  /** How a socket is made: tests give a fake. */
  open?: (url: string, headers: Record<string, string>) => SocketLike
  clock: Clock
  log: (line: string) => void
  signal: AbortSignal
  /** How often the bridge asks on its own while the socket is up. A minute. */
  netMs: number
  /** How often it asks while the socket is down, and after an answer that gave new work. Three seconds. */
  pollMs: number
  pingMs?: number
  pongWithinMs?: number
  /** How long an attempt may take to open before it is given up on. */
  connectMs?: number
  backoffMinMs?: number
  backoffMaxMs?: number
  /** How long a connection must have held to start the backoff again. */
  steadyMs?: number
}

export interface Push {
  /** Whether the socket is open now. */
  up(): boolean
  /** Wait until the bridge should ask the space; the answer says why. `more` says the last answer gave the bridge new work to do. 'stop' when the bridge is stopping. */
  next(more: boolean): Promise<AskReason | 'stop'>
  /**
   * The space took something of the bridge's (a file copied, a chat read for its files): what it offers next may be waiting, so the next ask comes at the old pace once, as if the last answer had given new
   * work. It is how a drain that goes a few at a time keeps its pace without the bridge asking every few seconds all night.
   */
  again(): void
}

/** The bridge's door `https://host/agent/telegram` as its socket address. The door is an https address (config.ts refuses any other). */
export function socketUrl(door: string): string {
  return `${door.replace(/\/+$/, '').replace(/^https:/, 'wss:')}/api/socket`
}

/** Whether a frame is the space's "ask now": a JSON object whose `t` is `nudge`. Anything else (the pong, a frame of a later kind, text that is not JSON) is ignored. */
function isNudge(data: unknown): boolean {
  if (typeof data !== 'string') return false
  try {
    const frame = JSON.parse(data) as unknown
    return typeof frame === 'object' && frame !== null && (frame as { t?: unknown }).t === 'nudge'
  } catch {
    return false
  }
}

const bunSocket = (url: string, headers: Record<string, string>): SocketLike =>
  new WebSocket(url, { headers } as unknown as string[]) as unknown as SocketLike

export function startPush(o: PushOptions): Push {
  const { clock, log, signal } = o
  const open = o.open ?? bunSocket
  const pingMs = o.pingMs ?? 30_000
  const pongWithinMs = o.pongWithinMs ?? 10_000
  const connectMs = o.connectMs ?? 15_000
  const backoffMin = o.backoffMinMs ?? 1000
  const backoffMax = o.backoffMaxMs ?? 60_000
  const steadyMs = o.steadyMs ?? 10_000

  let isUp = false
  let nudged = false
  let reconnected = false
  let settled = false
  let wake: (() => void) | null = null
  const poke = () => {
    const w = wake
    wake = null
    w?.()
  }

  /** One connection, from the attempt to the close. Answers how long it was open (0 if it never opened). Never throws. */
  function connection(): Promise<number> {
    return new Promise<number>((resolve) => {
      let socket: SocketLike
      try {
        socket = open(o.url, o.headers)
      } catch (e) {
        log(`push: could not make the socket: ${(e as Error).message}`)
        resolve(0)
        return
      }
      const ending = new AbortController()
      let openedAt: number | null = null
      let heardAt = clock.now()
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        ending.abort()
        signal.removeEventListener('abort', stopping)
        if (openedAt !== null) {
          isUp = false
          log('push: the connection to the space is down; asking every few seconds until it is back')
          poke()
        }
        resolve(openedAt === null ? 0 : clock.now() - openedAt)
      }
      const cut = (why: string) => {
        log(`push: ${why}`)
        try {
          socket.close(4000, why)
        } catch {
          // already closing
        }
        finish()
      }
      function stopping() {
        try {
          socket.close(1000, 'the bridge is stopping')
        } catch {
          // already closing
        }
        finish()
      }
      signal.addEventListener('abort', stopping)

      socket.onopen = () => {
        openedAt = clock.now()
        heardAt = openedAt
        isUp = true
        reconnected = true
        log('push: connected to the space; it will say when there is work')
        poke()
        void pinging()
      }
      socket.onmessage = (event) => {
        heardAt = clock.now()
        if (isNudge(event.data)) {
          nudged = true
          poke()
        }
      }
      socket.onclose = () => finish()
      // An error is followed by a close; nothing is logged from it, because an error's text can carry the address.
      socket.onerror = () => {}

      // An attempt the network never answers.
      void (async () => {
        await clock.sleep(connectMs, ending.signal)
        if (!ending.signal.aborted && openedAt === null) cut('no answer when connecting')
      })()

      async function pinging() {
        await clock.sleep(pingMs, ending.signal)
        for (;;) {
          if (ending.signal.aborted) return
          const sentAt = clock.now()
          try {
            socket.send('ping')
          } catch {
            return cut('could not ping the space')
          }
          await clock.sleep(pongWithinMs, ending.signal)
          if (ending.signal.aborted) return
          if (heardAt < sentAt) return cut('the space did not answer a ping; connecting again')
          await clock.sleep(Math.max(0, pingMs - pongWithinMs), ending.signal)
          if (ending.signal.aborted) return
        }
      }
    })
  }

  void (async () => {
    let wait = backoffMin
    while (!signal.aborted) {
      const heldMs = await connection()
      if (signal.aborted) return
      if (heldMs >= steadyMs) wait = backoffMin
      await clock.sleep(wait, signal)
      wait = Math.min(wait * 2, backoffMax)
    }
  })()

  return {
    up: () => isUp,
    again() {
      settled = true
      poke()
    },
    async next(more) {
      for (;;) {
        if (signal.aborted) return 'stop'
        if (nudged) {
          nudged = false
          reconnected = false
          settled = false
          return 'nudge'
        }
        if (reconnected) {
          reconnected = false
          settled = false
          return 'reconnect'
        }
        const fast = more || settled
        const reason: AskReason = fast ? 'more' : isUp ? 'net' : 'poll'
        const ms = fast ? o.pollMs : isUp ? o.netMs : o.pollMs
        const waiting = new AbortController()
        const stop = () => waiting.abort()
        signal.addEventListener('abort', stop)
        let timedOut = false
        const slept = clock.sleep(ms, waiting.signal).then(() => {
          timedOut = !waiting.signal.aborted
        })
        const woken = new Promise<void>((resolve) => {
          wake = () => {
            waiting.abort()
            resolve()
          }
        })
        await Promise.race([slept, woken])
        wake = null
        waiting.abort()
        signal.removeEventListener('abort', stop)
        if (signal.aborted) return 'stop'
        if (timedOut) {
          settled = false
          return reason
        }
        // Woken by a nudge, a connection made or one lost: the loop reads which, and a lost one shortens the wait to the few seconds of a bridge with none.
      }
    },
  }
}
