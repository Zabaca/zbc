/**
 * `inbox.ts watch`: one line per change, for a session to be told by (the inbox's ADR 0001 decision 47).
 *
 * It is made to be handed to something that runs a command and delivers each line the command prints (a watcher that tells a session of each line), in either of two ways:
 *
 *   - A STREAM (no `--once`): the command holds its own connection to the space, `/api/socket` on Claude's door, which the company's live object nudges at every mail notice, and prints one line per change as it
 *     is told. It also reads on its own every ten minutes (the net, as a page does), and every minute while the socket is down. It never ends by itself.
 *   - A POLL (`--once`): the command reads once from the number in its state file, prints a line for each change, writes the new number and exits. Whatever runs it every so often is told of each change once.
 *     A line is made of the change alone (its number among them), so the same change is always the same line, and a runner that remembers the lines it has seen never sends one twice.
 *
 * WHAT A LINE SAYS. Only which conversation changed and the facts a watcher decides from (`watchLine`): the id, its mailbox, open or closed, unread, drafts, which way the newest message went, who wrote the newest one that came
 * in and when. NEVER a message's words, a subject or a snippet: what a line tells a session is information from outside, and the words stay in the conversation, which the session reads itself when it chooses to. What is
 * printed that comes from outside (an address) is cut to plain characters and a length, so a line cannot be made to hold a sentence.
 *
 * THE NUMBER. The state file (`--state`) keeps the number to ask from, written after the lines it covers are printed, so a restart misses nothing (a crash between the two prints a line once more: the same line, which a
 * poll's runner drops). With no file a stream keeps its number in memory only. A first run, with no number, reads where the store stands and prints nothing: it starts from now.
 *
 * Lines go to stdout and nothing else does; what is wrong goes to stderr. A stream retries what is wrong, and ends with exit 1 when the space has not answered for `GIVE_UP_AFTER_MS` or refuses the token.
 *
 * Everything outside (the network, the socket, the file, the clock, the output) is `WatchIo`, so a test drives the real loop with a fake clock and a fake socket.
 */

import type { ChangedConversation, ChangedMailbox, Changes } from '../src/types'
import { type CliIo, doorBase, doorTokenHeaders } from './cli'

/** How often a stream reads on its own while its socket is up, and while it is down. */
export const NET_EVERY_MS = 10 * 60_000
export const DOWN_NET_EVERY_MS = 60_000
/** How long a stream lets a failing read go on before it ends (and whatever started it starts it again and says so). */
export const GIVE_UP_AFTER_MS = 5 * 60_000
/** How soon a failed read is tried again. */
const RETRY_AFTER_MS = 15_000
/** The socket's keep-alive: a ping this often, answered by the runtime without waking the live object; nothing heard for this long is a dead connection. */
const PING_EVERY_MS = 30_000
const DEAD_AFTER_MS = 100_000
/**
 * The wait before the socket is opened again, growing from the first to the last. It starts again from the first only after a socket has stayed up for `STABLE_AFTER_MS`: a socket that opens and is closed at
 * once (the object closes the oldest of a crowd of watchers when one more comes) must not count as a success, or a crowd reconnects in a ring about once a second for good.
 */
const RECONNECT_FROM_MS = 1_000
const RECONNECT_TO_MS = 60_000
export const STABLE_AFTER_MS = 60_000

/** The socket as the watch uses it: the browser's WebSocket, which Bun's is. */
export interface WatchSocket {
  send(data: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

export interface WatchIo extends Pick<CliIo, 'env' | 'sopsKey' | 'fetch'> {
  /** Opens the watch socket at `url` with the token's headers. */
  connect(url: string, headers: Record<string, string>): WatchSocket
  /** The state file's text, or null when there is none. */
  readState(path: string): string | null
  /** Writes the state file whole (a temporary file renamed over it, so a crash never leaves half of one). */
  writeState(path: string, data: string): void
  /**
   * One line to stdout, written before this returns (handed to the operating system, not queued): the number is kept after the lines it covers, and a line still buffered when the process is stopped would be lost with
   * its number already saved. Throws when the line cannot be written (the reader has gone), which ends the watch.
   */
  out(line: string): void
  /** One line to stderr. */
  err(line: string): void
  sleep(ms: number): Promise<void>
  now(): number
  /** Aborted when the process is asked to stop: the watch then returns 0. */
  signal?: AbortSignal
}

/** Something wrong that waiting will not mend (the token is refused, or the arguments are wrong): the watch ends with it. */
class Fatal extends Error {}

/** What a printed value from outside may hold: plain characters only (an address, an id, a time), cut to a length, so no line can carry a sentence. */
const plain = (value: string | null | undefined, max = 120): string => {
  const cut = (value ?? '').replace(/[^A-Za-z0-9@._+:/-]/g, '_').slice(0, max)
  return cut === '' ? '-' : cut
}

/** The line for one conversation that changed. */
export function conversationLine(c: ChangedConversation): string {
  return [
    'changed',
    `conversation=${plain(c.id, 64)}`,
    `n=${c.changedNo}`,
    `mailbox=${plain(c.mailbox?.address || c.mailbox?.name || c.mailbox?.id)}`,
    `state=${c.open ? 'open' : 'closed'}`,
    `unread=${c.unread ? 1 : 0}`,
    `drafts=${c.drafts}`,
    `newest=${c.newestDirection ?? 'none'}${c.newestFromClaude ? '+claude' : ''}`,
    `from=${plain(c.inbound?.from)}`,
    `inbound_at=${plain(c.inbound?.at, 40)}`,
    `active=${plain(c.lastActivityAt, 40)}`,
  ].join(' ')
}

/** The line for one mailbox whose state changed. */
export function mailboxLine(m: ChangedMailbox): string {
  return `changed mailbox=${plain(m.address || m.name || m.id)} n=${m.changedNo} kind=${m.kind} state=${m.state}`
}

/** Every line of an answer, in the order the changes were made. */
export function watchLines(changes: Changes): string[] {
  const rows: { n: number; line: string }[] = [
    ...changes.conversations.map((c) => ({ n: c.changedNo, line: conversationLine(c) })),
    ...changes.mailboxes.map((m) => ({ n: m.changedNo, line: mailboxLine(m) })),
  ]
  // Stable: by the number, then the line itself, so the same changes are always the same lines in the same order.
  rows.sort((a, b) => a.n - b.n || (a.line < b.line ? -1 : a.line > b.line ? 1 : 0))
  return rows.map((r) => r.line)
}

interface Options {
  state: string | null
  once: boolean
}

function parseArgs(args: string[]): Options {
  let state: string | null = null
  let once = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--once') once = true
    else if (arg === '--state') {
      state = args[i + 1] ?? null
      if (state === null || state.startsWith('--'))
        throw new Fatal('--state needs the path of the file that keeps the number')
      i += 1
    } else if (arg?.startsWith('--state=')) state = arg.slice('--state='.length)
    else throw new Fatal(`watch takes --state <file> and --once, not ${arg}`)
  }
  if (once && state === null)
    throw new Fatal('--once reads from the number in the --state file: a poll with no file has nowhere to start from')
  return { state, once }
}

/** Run the watch. Resolves with the exit code: 0 when stopped (or after a poll), 1 when it cannot go on, the reason on stderr. */
export async function runWatch(args: string[], io: WatchIo): Promise<number> {
  try {
    const options = parseArgs(args)
    const base = doorBase(io)
    const door = new Watcher(options, base, io)
    return options.once ? await door.poll() : await door.stream()
  } catch (error) {
    io.err(`watch: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

class Watcher {
  /** The number to ask from next: null before the first answer of a first run. */
  private number: number | null = null
  private pending = true
  private up = false
  private stopped = false
  private wake: (() => void) | null = null
  private failingSince: number | null = null
  /** The token's two headers, read once for the life of the process: reading them is a run of `sops` each time, which would block the stream on every read and reconnect. */
  private token: Record<string, string> | null = null
  /** Settles when the watch is stopped. */
  private readonly stoppedSignal: Promise<void>

  constructor(
    private readonly options: Options,
    private readonly base: string,
    private readonly io: WatchIo,
  ) {
    this.number = this.readNumber()
    this.stoppedSignal = new Promise((resolve) => {
      if (io.signal?.aborted) {
        this.stopped = true
        resolve()
      }
      io.signal?.addEventListener('abort', () => {
        this.stopped = true
        this.wake?.()
        resolve()
      })
    })
  }

  /** The token's headers: read on the first need and kept. A failure to read them is not kept, and is a read that failed like any other (a stream tries again; a poll ends with it). */
  private headers(): Record<string, string> {
    this.token ??= doorTokenHeaders(this.io, this.base)
    return this.token
  }

  /** One line out, before anything after it: a reader that is gone ends the watch. */
  private print(line: string): void {
    try {
      this.io.out(line)
    } catch (error) {
      throw new Fatal(`could not write a line (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  /** A poll: read from the file's number, print, write the number, and end. A failure ends it with the reason, for whatever runs it to say. */
  async poll(): Promise<number> {
    await this.drain()
    return 0
  }

  /** A stream: read now, then whenever the socket says so, and on a timer as a net. */
  async stream(): Promise<number> {
    void this.hold()
    while (!this.stopped) {
      if (this.pending) {
        this.pending = false
        try {
          await this.drain()
          this.failingSince = null
        } catch (error) {
          if (error instanceof Fatal) throw error
          const now = this.io.now()
          this.failingSince ??= now
          this.io.err(
            `watch: could not read what changed (${error instanceof Error ? error.message : String(error)}); trying again`,
          )
          if (now - this.failingSince >= GIVE_UP_AFTER_MS)
            throw new Fatal(`the inbox has not answered for ${Math.round(GIVE_UP_AFTER_MS / 60_000)} minutes`)
          await this.waitFor(RETRY_AFTER_MS, true)
          continue
        }
      }
      // Until told, or until the net: every ten minutes while the socket is up, every minute while it is not.
      if (!this.pending) await this.waitFor(this.up ? NET_EVERY_MS : DOWN_NET_EVERY_MS, false)
    }
    return 0
  }

  /** Wait until something says to read (a frame, the socket coming up), the time is up (then read: the net) or the watch is stopped. */
  private async waitFor(ms: number, retry: boolean): Promise<void> {
    if (this.stopped) return
    const timer = this.io.sleep(ms).then(() => true)
    const told = new Promise<false>((resolve) => {
      this.wake = () => resolve(false)
    })
    const timedOut = await Promise.race([timer, told])
    this.wake = null
    if (timedOut && !this.stopped) this.pending = true
    if (retry && !this.stopped) this.pending = true
  }

  private nudge(): void {
    this.pending = true
    this.wake?.()
  }

  /** Read until nothing more is waiting, printing each page's lines and then keeping its number. */
  private async drain(): Promise<void> {
    for (;;) {
      const changes = await this.ask(this.number)
      // Every line of the page is written before the number that covers it is kept.
      if (changes.reset)
        this.print(
          `reset n=${changes.number} the store was restored to an earlier point; changes since may have been missed`,
        )
      for (const line of watchLines(changes)) this.print(line)
      this.keep(changes.number)
      if (!changes.more) return
    }
  }

  private async ask(since: number | null): Promise<Changes> {
    const path = `/api/changes${since === null ? '' : `?since=${since}`}`
    const token = this.headers()
    let res: Response
    try {
      res = await this.io.fetch(this.base + path, {
        method: 'GET',
        headers: { 'content-type': 'application/json', ...token },
        redirect: 'manual',
      })
    } catch (error) {
      throw new Error(`GET ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const body = await res.text()
    if (res.status === 401 || res.status === 403) throw new Fatal(`the inbox refused the token (${res.status})`)
    if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`)
    return changesOf(body)
  }

  private readNumber(): number | null {
    if (this.options.state === null) return null
    const raw = this.io.readState(this.options.state)
    if (raw === null) return null
    try {
      const kept = JSON.parse(raw) as { door?: unknown; number?: unknown }
      // A number is the store's own: one kept for another door is another store's, and is not asked from.
      if (
        kept.door === this.base &&
        typeof kept.number === 'number' &&
        Number.isSafeInteger(kept.number) &&
        kept.number >= 0
      )
        return kept.number
    } catch {
      // Unreadable: no number, as a first run.
    }
    this.io.err('watch: the state file is not this inbox’s number, so it starts from now')
    return null
  }

  private keep(number: number): void {
    if (number === this.number) return
    this.number = number
    if (this.options.state !== null)
      this.io.writeState(this.options.state, `${JSON.stringify({ door: this.base, number })}\n`)
  }

  /** The held connection, opened again with a growing wait whenever it ends, until the watch is stopped. A frame says "read now"; the socket coming up says it too. */
  private async hold(): Promise<void> {
    let wait = RECONNECT_FROM_MS
    while (!this.stopped) {
      let openedAt: number | null = null
      const url = `${this.base.replace(/^http/i, 'ws')}/api/socket`
      let ended: () => void = () => {}
      const closed = new Promise<void>((resolve) => {
        ended = resolve
      })
      let socket: WatchSocket | null = null
      try {
        socket = this.io.connect(url, this.headers())
      } catch (error) {
        this.io.err(`watch: could not open the socket (${error instanceof Error ? error.message : String(error)})`)
        ended()
      }
      let heard = this.io.now()
      if (socket !== null) {
        const live = socket
        live.onopen = () => {
          this.up = true
          openedAt = this.io.now()
          heard = openedAt
          // Every time the socket comes up it reads at once: what was missed while it was down is read, not waited for.
          this.nudge()
        }
        live.onmessage = (event) => {
          heard = this.io.now()
          if (event.data !== 'pong') this.nudge()
        }
        live.onclose = () => ended()
        live.onerror = () => ended()
        void (async () => {
          // The keep-alive: a ping now and then, and a connection that has said nothing for too long is dropped and opened again.
          while (!this.stopped && socket === live) {
            await this.io.sleep(PING_EVERY_MS)
            if (this.stopped || socket !== live) return
            if (this.io.now() - heard > DEAD_AFTER_MS) {
              try {
                live.close()
              } catch {
                // Already gone.
              }
              ended()
              return
            }
            try {
              live.send('ping')
            } catch {
              ended()
              return
            }
          }
        })()
      }
      await Promise.race([closed, this.stoppedSignal])
      this.up = false
      // Only a socket that held a while is a success: the next wait then starts from the first.
      if (openedAt !== null && this.io.now() - openedAt >= STABLE_AFTER_MS) wait = RECONNECT_FROM_MS
      if (socket !== null) {
        const old = socket
        socket = null
        try {
          old.close()
        } catch {
          // Already closed.
        }
      }
      if (this.stopped) return
      await Promise.race([this.io.sleep(wait), this.stoppedSignal])
      wait = Math.min(wait * 2, RECONNECT_TO_MS)
    }
  }
}

/** The answer as read from outside: a number and the two lists, or a refusal to go on with something that is not one. */
function changesOf(body: string): Changes {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('the answer was not JSON')
  }
  const o = parsed as Partial<Changes> | null
  if (
    o === null ||
    typeof o !== 'object' ||
    typeof o.number !== 'number' ||
    !Array.isArray(o.conversations) ||
    !Array.isArray(o.mailboxes)
  )
    throw new Error('the answer was not what changed since')
  return o as Changes
}
