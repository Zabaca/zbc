/**
 * The bridge's supervised loop: connect, prove the login, report offline, then
 * keep checking that Telegram still talks to us.
 *
 * The loop itself pushes nothing to the space: it is the connection the work
 * (sync.ts) hangs on, and it heals itself: the supervisor restarts the process
 * whenever `runBridge` returns anything but `stopped`, so a stuck connection
 * becomes a restart. The loop takes its clock and its Telegram as
 * values so a test drives it with a fake of each.
 */
import { LoginEndedError, type TelegramPort } from './port'

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  /** `work`, or a rejection after `ms`: a request Telegram never answers must not stop the loop from noticing the quiet. */
  timeout<T>(work: Promise<T>, ms: number, what: string): Promise<T>
}

export interface BridgeOptions {
  tg: TelegramPort
  clock: Clock
  log: (line: string) => void
  /** How often to ask Telegram for its position; an answer counts as hearing from it. */
  pingMs: number
  /** How long any one request to Telegram may take before it counts as unanswered. */
  requestTimeoutMs: number
  /** Exit when nothing (no update, no answered ping) has come for this long. */
  silenceMs: number
  /** How often to repeat the offline status, which Telegram lets lapse. */
  offlineEveryMs: number
  signal: AbortSignal
  /** The work that pushes to the space (sync.ts), started once the login is proved. Absent where no door is configured: the bridge then only connects. */
  sync?: (ctx: { account: string; signal: AbortSignal }) => Promise<void>
  /** How long the final disconnect may take (default 5 seconds) before the bridge stops waiting for it and ends. */
  disconnectMs?: number
}

export type Outcome =
  | { kind: 'stopped' }
  /** The login was ended: report once, do nothing more until the owner signs in again and the instance is applied. */
  | { kind: 'signed-out'; reason: string }
  /** Telegram went quiet: let the supervisor start a fresh connection. */
  | { kind: 'silent'; quietForMs: number }

export async function runBridge(o: BridgeOptions): Promise<Outcome> {
  const { tg, clock, log } = o
  const within = <T>(work: Promise<T>, what: string) => clock.timeout(work, o.requestTimeoutMs, what)
  // The loop and the sync stop on the caller's signal OR when this function is done with them (a loop that ended first must not leave the sync running, nor the reverse).
  const running = new AbortController()
  const stopRunning = () => running.abort()
  o.signal.addEventListener('abort', stopRunning)
  try {
    await within(tg.connect(), 'connect')
    // The login is proved by asking Telegram something, not by GramJS's `isUserAuthorized`, which reports
    // every error (a dropped connection, a timeout) as "not authorized". Only Telegram saying the login is
    // gone (LoginEndedError) is "signed out"; any other failure throws from here, and the process exits 1
    // so the supervisor starts it again.
    await within(tg.state(), 'state')
    const me = await within(tg.me(), 'me')
    await within(tg.reportOffline(), 'reportOffline')
    log(`connected as Telegram user ${me.id}; reported offline; ${o.sync ? 'syncing to the space' : 'no door configured, pushing nothing'}`)

    // The sync (sync.ts) runs beside the ping loop: it fills, catches up and pushes. It ends when `signal` aborts; a throw from it ends the bridge (a login Telegram
    // ended is signed out, anything else exits 1 and the supervisor starts the process again from the position the space stored).
    const syncing = o.sync?.({ account: me.id, signal: running.signal })
    syncing?.catch(() => {}) // the race below reports it; this keeps a late failure from being unhandled once the loop has won

    let heardAt = clock.now()
    const seen = new Map<string, number>()
    tg.onUpdate((kind) => {
      heardAt = clock.now()
      seen.set(kind, (seen.get(kind) ?? 0) + 1)
    })

    let offlineAt = clock.now()
    let pings = 0
    const pingLoop = async (): Promise<Outcome> => {
      while (!running.signal.aborted) {
        await clock.sleep(o.pingMs, running.signal)
        if (running.signal.aborted) break
        let answered = false
        try {
          await within(tg.state(), 'ping')
          heardAt = clock.now()
          pings++
          answered = true
        } catch (e) {
          if (e instanceof LoginEndedError) return { kind: 'signed-out', reason: e.reason }
          log(`ping failed: ${(e as Error).message}`)
        }
        if (clock.now() - offlineAt >= o.offlineEveryMs) {
          try {
            await within(tg.reportOffline(), 'reportOffline')
            offlineAt = clock.now()
          } catch (e) {
            if (e instanceof LoginEndedError) return { kind: 'signed-out', reason: e.reason }
            log(`offline report failed: ${(e as Error).message}`)
          }
        }
        const quiet = clock.now() - heardAt
        if (quiet > o.silenceMs) return { kind: 'silent', quietForMs: quiet }
        // Kinds and counts only, never what a message said. Not during an outage: nothing was answered this round.
        if (answered && pings % 10 === 0) log(`alive: ${pings} pings answered; updates since start: ${[...seen].map(([k, n]) => `${k}=${n}`).join(' ') || 'none'}`)
      }
      return { kind: 'stopped' }
    }
    if (!syncing) return await pingLoop()
    // Whichever ends first ends the bridge: the loop noticing silence or an ended login, or the sync failing. The sync ending (it only does when the signal aborts) is a stop.
    return await Promise.race([pingLoop(), syncing.then((): Outcome => ({ kind: 'stopped' }))])
  } catch (e) {
    if (e instanceof LoginEndedError) return { kind: 'signed-out', reason: e.reason }
    throw e
  } finally {
    running.abort()
    o.signal.removeEventListener('abort', stopRunning)
    // Bounded: a disconnect that hangs must not keep the process alive, because a send the library still holds pending (a `SendUnanswered` ends the bridge for that reason) could be sent again after a
    // reconnect for as long as the process lives. Whatever the disconnect does, the caller exits as soon as this returns.
    await clock.timeout(tg.disconnect(), o.disconnectMs ?? 5_000, 'disconnect').catch((e: unknown) => log(`disconnect did not finish: ${(e as Error).message}`))
  }
}

/** Exit codes the service unit keys off: 78 is never restarted (`RestartPreventExitStatus=78`). */
export const EXIT = { stopped: 0, silent: 1, failed: 1, signedOut: 78 } as const

/**
 * The process's exit code for how `runBridge` ended: a returned outcome, or a thrown error. Only an ended login
 * is 78 (never restarted); an error of any other kind is 1, so a transient failure at startup restarts the unit.
 */
export function exitCodeFor(result: { outcome: Outcome } | { error: unknown }): number {
  if ('error' in result) return result.error instanceof LoginEndedError ? EXIT.signedOut : EXIT.failed
  switch (result.outcome.kind) {
    case 'signed-out':
      return EXIT.signedOut
    case 'silent':
      return EXIT.silent
    case 'stopped':
      return EXIT.stopped
  }
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const t = setTimeout(done, ms)
      function done() {
        clearTimeout(t)
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done)
    }),
  timeout: (work, ms, what) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${what} got no answer within ${Math.round(ms / 1000)}s`)), ms)
      work.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      )
    }),
}
