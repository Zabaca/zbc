/**
 * `inbox.ts watch`: one line per change, for a session to be told by (the inbox's ADR 0001 decision 47).
 *
 * It is made to be handed to something that runs a command and delivers each line the command prints (a watcher that tells a session of each line), in either of two ways:
 *
 *   - A STREAM (no `--once`): the command holds its own connection to the space, `/api/socket` on Claude's door, which the company's live object nudges at every mail notice (and, with `--meet`, at every change in Meet the watch reports), and prints one line per change as it
 *     is told. It also reads on its own every ten minutes (the net, as a page does), and every minute while the socket is down. It never ends by itself.
 *   - A POLL (`--once`): the command reads once from the number in its state file, prints a line for each change, writes the new number and exits. Whatever runs it every so often is told of each change once.
 *     A line is made of the change alone (its number among them), so the same change is always the same line, and a runner that remembers the lines it has seen never sends one twice.
 *
 * WHAT A LINE SAYS. Only which conversation changed and the facts a watcher decides from (`watchLine`): the id, its mailbox, open or closed, unread, drafts, which way the newest message went, who wrote the newest one that came
 * in and when. NEVER a message's words, a subject or a snippet: what a line tells a session is information from outside, and the words stay in the conversation, which the session reads itself when it chooses to. What is
 * printed that comes from outside (an address) is cut to plain characters and a length, so a line cannot be made to hold a sentence.
 *
 * MEET AND THE CONNECTED CHATS (`--meet`; the space's ADR 0027). With `--meet` the watch also reads Meet's own feed (`/api/meet/changes`, the owner's: their rooms, their connected chats) and prints one line for each change worth a session's
 * attention, after the inbox's lines (`meetLine`): `meet kind=<message|mention|reply|send-failed|send-check> room=<id> source=<chat id|-> room_kind=<channel|group|direct> message=<id> at=<time> mention=<0|1> thread=<id|-> n=<number>`, and for a connected chat the owner listens as that goes
 * paused or stale (and back to live) `meet kind=<chat-paused|chat-stale|chat-live> chat=<id> state=<state> room=- message=- at=<since> mention=0 thread=- n=-`. NEVER the words of a message, a name or a room's title, for the same reason as above. None is made for the owner's own
 * messages or for a history push. It is OFF unless asked for, so the lines a consumer already reads are the lines it always read: one that does not pass `--meet` is told nothing new. Meet's number is kept beside the inbox's in the state
 * file (`meet`), and so is what each chat last looked like (`chats`), because a chat going paused or silent is not a stored change but a difference between two reads. The socket is nudged for Meet too: the stream opens it as `/api/socket?meet=1`, and the space's live object sends it the same empty frame when Meet stores a message for the owner, a send that did not go, or a chat's state moves,
 * so a line is printed within a couple of seconds of the message landing; a nudge and a read are one serial loop (a nudge while a read is under way makes one more read after it), so a nudge and the net together never print a line twice. The net stays, every minute
 * (`MEET_NET_EVERY_MS`), for a nudge that was lost, a socket that was down, a space that predates the nudge (it ignores `?meet=1` and nudges for mail alone), and a chat going silent, which is the clock passing and nothing stored for anything to nudge about. A space whose Meet feed is not there (404) is said once on stderr and not asked again; one that does not answer (5xx) or says to slow down (429) is said on stderr and asked again after a wait that grows to ten minutes; either way the inbox is watched as ever. Meet's reset is `meet-reset n=...`, never a line that starts with `reset`, which a consumer reads as the inbox's.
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

/** How often a stream with `--meet` reads Meet on its own, the net under the nudge: a message is heard of at once when the space nudges the socket for Meet, and within this when the nudge is lost or the space predates it, and a chat going silent (the clock, not a change) is told within this. */
export const MEET_NET_EVERY_MS = 60_000
/** The longest wait between asks of a Meet that is not answering. */
export const MEET_BACKOFF_MAX_MS = 10 * 60_000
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

/** What Meet's feed answers (`GET /api/meet/changes`): the items after a number, and the owner's chats' states now. */
export interface MeetChanges {
  number: number
  more: boolean
  reset: boolean
  items: {
    n: number
    kind: string
    room: number
    source: string | null
    room_kind: string
    message: number
    at: string | null
    mention: boolean
    thread: number | null
  }[]
  chats: { chat: string; state: string; since: string | null }[]
}

/** The line for one Meet change: the kind, where, which message, when, whether it mentions the owner and the thread it is in. Values are plain characters (`plain`), so no line can hold a sentence. */
export function meetLine(i: MeetChanges['items'][number]): string {
  return [
    'meet',
    `kind=${plain(i.kind, 24)}`,
    `room=${plain(String(i.room), 20)}`,
    `source=${i.source === null || i.source === undefined ? '-' : plain(i.source, 64)}`,
    `room_kind=${plain(i.room_kind, 12)}`,
    `message=${plain(String(i.message), 20)}`,
    `at=${plain(i.at, 40)}`,
    `mention=${i.mention ? 1 : 0}`,
    `thread=${i.thread === null ? '-' : plain(String(i.thread), 20)}`,
    `n=${plain(String(i.n), 20)}`,
  ].join(' ')
}

/** The states of a connected chat the watch tells of: paused, and the three in which it is not being fed. The others (live, catching up, waiting) are not. */
const CHAT_STALE = new Set(['silent', 'signed-out', 'service-unreachable'])

/**
 * The lines for chats that went paused or stale since the last read, and what each chat looks like now. A chat is told when what it looks like (its state and when that began) is not what it looked like, and only into a state worth
 * telling; the first look at a chat (`first`: nothing was read before) records and tells nothing, as a first run does. A chat that is no longer listed is forgotten.
 */
export function chatLines(
  chats: MeetChanges['chats'],
  seen: Record<string, string>,
  first: boolean,
): { lines: string[]; seen: Record<string, string> } {
  const lines: string[] = []
  const now: Record<string, string> = {}
  for (const c of chats) {
    const id = plain(c.chat, 64)
    const state = plain(c.state, 24)
    // What is kept for a chat: its state, when that began, and the last state WORTH telling apart (paused, stale or live). The bridge says "catching up" between a pause and live, and that must not make the watch forget it was paused.
    const [, , before = ''] = (seen[id] ?? '').split('|')
    const worth = state === 'paused' || CHAT_STALE.has(state) || state === 'live' ? state : before
    const key = `${state}|${c.since ?? ''}`
    now[id] = `${key}|${worth}`
    if (first || (seen[id] ?? '').startsWith(`${key}|`) || seen[id] === key) continue
    // Back to live after it was paused or stale is told too, so a session that was told of the one is told it is over.
    const kind =
      state === 'paused'
        ? 'chat-paused'
        : CHAT_STALE.has(state)
          ? 'chat-stale'
          : state === 'live' && (before === 'paused' || CHAT_STALE.has(before))
            ? 'chat-live'
            : null
    if (kind === null) continue
    lines.push(
      [
        'meet',
        `kind=${kind}`,
        `chat=${plain(c.chat, 64)}`,
        `state=${plain(c.state, 24)}`,
        'room=-',
        'message=-',
        `at=${plain(c.since ?? '-', 40)}`,
        'mention=0',
        'thread=-',
        'n=-',
      ].join(' '),
    )
  }
  return { lines, seen: now }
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
  /** Also watch Meet and the connected chats (the space's ADR 0027). */
  meet: boolean
}

function parseArgs(args: string[]): Options {
  let state: string | null = null
  let once = false
  let meet = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--once') once = true
    else if (arg === '--meet') meet = true
    else if (arg === '--state') {
      state = args[i + 1] ?? null
      if (state === null || state.startsWith('--'))
        throw new Fatal('--state needs the path of the file that keeps the number')
      i += 1
    } else if (arg?.startsWith('--state=')) state = arg.slice('--state='.length)
    else throw new Fatal(`watch takes --state <file>, --once and --meet, not ${arg}`)
  }
  if (once && state === null)
    throw new Fatal('--once reads from the number in the --state file: a poll with no file has nowhere to start from')
  return { state, once, meet }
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
  /** Meet's own number, asked from next with `--meet`: null before the first answer of a first run. Kept in the state file beside the inbox's, whether or not this run reads Meet, so a run without `--meet` does not lose it. */
  private meetNumber: number | null = null
  /** What each of the owner's chats looked like at the last read (`state|since`), so a chat going paused or silent is told when it begins and not on every read. */
  private chatSeen: Record<string, string> = {}
  /** The space has no Meet feed to ask (a 404: it predates the route): said once, and not asked again by this process. */
  private meetOff = false
  /** Meet did not answer (a 5xx: not connected right now, or a fault; or a 429): not asked again before this time, the wait growing from a minute to ten, and ended by an answer. */
  private meetRetryAt = 0
  private meetBackoff = 0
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
      if (!this.pending) {
        const net = this.up ? NET_EVERY_MS : DOWN_NET_EVERY_MS
        await this.waitFor(this.options.meet && !this.meetOff ? Math.min(net, MEET_NET_EVERY_MS) : net, false)
      }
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

  /** Read until nothing more is waiting, printing each page's lines and then keeping its number; then, with `--meet`, the same for Meet's own feed. */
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
      if (!changes.more) break
    }
    if (this.options.meet && !this.meetOff && this.io.now() >= this.meetRetryAt) await this.drainMeet()
  }

  /** Meet's feed, read the same way: each page's lines are written before its number is kept, and the chats' states are compared once the last page is read. */
  private async drainMeet(): Promise<void> {
    for (;;) {
      const first = this.meetNumber === null
      const changes = await this.askMeet(this.meetNumber)
      if (changes === null) return
      if (changes.reset)
        this.print(
          `meet-reset n=${changes.number} the Meet store was restored to an earlier point; changes since may have been missed`,
        )
      for (const item of changes.items) this.print(meetLine(item))
      if (changes.more) {
        this.keepMeet(changes.number, this.chatSeen)
        continue
      }
      const told = chatLines(changes.chats, this.chatSeen, first)
      for (const line of told.lines) this.print(line)
      this.keepMeet(changes.number, told.seen)
      return
    }
  }

  /** One read of Meet's feed, or null when there is no Meet to read (said once, and not asked again by this process). */
  private async askMeet(since: number | null): Promise<MeetChanges | null> {
    const path = `/api/meet/changes${since === null ? '' : `?since=${since}`}`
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
    if (res.status === 404) {
      this.meetOff = true
      this.io.err('watch: this space has no Meet feed to watch (404: it predates it), so only the inbox is watched')
      return null
    }
    if (res.status >= 500 || res.status === 429) {
      // Not connected right now, or a fault: the inbox is watched as ever, and Meet is asked again after a wait that grows, so a restart of Meet never switches its watch off for good.
      this.meetBackoff = Math.min(Math.max(this.meetBackoff * 2, MEET_NET_EVERY_MS), MEET_BACKOFF_MAX_MS)
      this.meetRetryAt = this.io.now() + this.meetBackoff
      this.io.err(
        `watch: Meet did not answer (${res.status}), so only the inbox is watched for now; asking again in ${Math.round(this.meetBackoff / 1000)}s`,
      )
      return null
    }
    if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`)
    this.meetBackoff = 0
    this.meetRetryAt = 0
    return meetChangesOf(body)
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
      const kept = JSON.parse(raw) as { door?: unknown; number?: unknown; meet?: unknown; chats?: unknown }
      // A number is the store's own: one kept for another door is another store's, and is not asked from.
      if (
        kept.door === this.base &&
        typeof kept.number === 'number' &&
        Number.isSafeInteger(kept.number) &&
        kept.number >= 0
      ) {
        if (typeof kept.meet === 'number' && Number.isSafeInteger(kept.meet) && kept.meet >= 0)
          this.meetNumber = kept.meet
        if (kept.chats !== null && typeof kept.chats === 'object' && !Array.isArray(kept.chats)) {
          for (const [chat, key] of Object.entries(kept.chats)) if (typeof key === 'string') this.chatSeen[chat] = key
        }
        return kept.number
      }
    } catch {
      // Unreadable: no number, as a first run.
    }
    this.io.err('watch: the state file is not this inbox’s number, so it starts from now')
    return null
  }

  /** The state file, whole: the inbox's number, and Meet's number and the chats' last looks where there are any, so a run without `--meet` writes the file it always wrote. */
  private save(): void {
    if (this.options.state === null || this.number === null) return
    const kept = {
      door: this.base,
      number: this.number,
      ...(this.meetNumber !== null && { meet: this.meetNumber }),
      ...(Object.keys(this.chatSeen).length > 0 && { chats: this.chatSeen }),
    }
    this.io.writeState(this.options.state, `${JSON.stringify(kept)}\n`)
  }

  private keep(number: number): void {
    if (number === this.number) return
    this.number = number
    this.save()
  }

  private keepMeet(number: number, seen: Record<string, string>): void {
    const same = number === this.meetNumber && JSON.stringify(seen) === JSON.stringify(this.chatSeen)
    this.meetNumber = number
    this.chatSeen = seen
    if (!same) this.save()
  }

  /** The held connection, opened again with a growing wait whenever it ends, until the watch is stopped. A frame says "read now"; the socket coming up says it too. */
  private async hold(): Promise<void> {
    let wait = RECONNECT_FROM_MS
    while (!this.stopped) {
      let openedAt: number | null = null
      // `?meet=1` asks the space to nudge this socket for Meet too; a space that predates it ignores it and nudges for mail alone, and the minute's read (`MEET_NET_EVERY_MS`) is then what finds a message.
      const url = `${this.base.replace(/^http/i, 'ws')}/api/socket${this.options.meet ? '?meet=1' : ''}`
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

/** Meet's answer as read from outside: a number and the two lists, or a refusal to go on with something that is not one. */
function meetChangesOf(body: string): MeetChanges {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('the answer was not JSON')
  }
  const o = parsed as Partial<MeetChanges> | null
  if (
    o === null ||
    typeof o !== 'object' ||
    typeof o.number !== 'number' ||
    !Array.isArray(o.items) ||
    !Array.isArray(o.chats)
  )
    throw new Error('the answer was not what changed in Meet since')
  return o as MeetChanges
}
