// Live updates (the space's ADR 0019): the words the space's one live object and the stores that tell it share.
//
// ONE LIVE OBJECT PER COMPANY (packages/space/src/live-do.ts) holds the connection of every open team page. Each store, once a change is STORED, tells it with a `LiveMessage`: which part moved
// (mail, chat, calls, documents, knowledge, calendar, clients), the people it is for and, when there is one, the conversation. A message NEVER carries what changed: the page reads the screens it is showing again,
// and the Worker applies every rule about what a person may see on that read. The object turns a message into a frame for each of those people's open pages (`liveFrame`), and the page reads the frame
// back (`parseLiveFrame`).
//
// TELLING IS BEST EFFORT AND NEVER PART OF THE CHANGE. `tellLive` is called after a change has been stored, starts the message and returns at once; a message that cannot be delivered (no object bound, the
// object down, a refusal) is logged and forgotten, and neither fails nor slows the change that caused it. A page that missed one reads again on reconnecting, on being shown again and every ten minutes.
//
// Pure: no I/O, no Workers types. The stores pass their `DurableObjectNamespace` as it is (it is cast here to the two calls used), and a test passes a recorder.

import { CONNECTED_CHAT_ID } from './declaration'
import type { Install } from './install'

/** The seven parts of the space a page draws, named for what the person sees. A message names exactly one. */
export const LIVE_PARTS = ['mail', 'chat', 'calls', 'documents', 'knowledge', 'calendar', 'clients'] as const
export type LivePart = (typeof LIVE_PARTS)[number]

/** The one live object's name: `idFromName(LIVE_NAME)`. A company has one, so changing this is a new object with nobody connected, not a lost store (it holds none). */
export const LIVE_NAME = 'live'

/** The path the page opens its one socket at, on the space's own address; the Worker checks the person on that request as on any other. */
export const LIVE_SOCKET_PATH = '/api/live'

/**
 * The two bridges: each opens ONE socket on its own door and is nudged on it when the inbox has stored work the bridge is owed (`LiveBridge`).
 */
export const LIVE_BRIDGES = ['telegram', 'texts'] as const
export type LiveBridge = (typeof LIVE_BRIDGES)[number]

/**
 * The machines that hold a socket on the live object beside the pages (the space's ADR 0019, amended): each bridge opens ONE, on its own door, and is nudged on it when the inbox has stored work the bridge is owed;
 * Claude's watchers (`claude`, opened on Claude's door with Claude's token) are nudged at every mail notice, whatever it was, and read "what changed since" when they are; one that asked for Meet (`MEET_TOPIC`) is nudged, by `nudgeMeetWatchers`, when Meet stores a change the watch reports.
 * A machine's socket never hears a page's frame and a page never hears a machine's (`machineFrame`): the object keeps them apart by what each socket is.
 */
export const LIVE_MACHINES = [...LIVE_BRIDGES, 'claude'] as const
export type LiveMachine = (typeof LIVE_MACHINES)[number] | `chat:${string}`

/** A connected chat's bridge is the machine `chat:<id>`: it opens ONE socket on its own door like the other bridges. The id is a declared chat's (a slug), so a name from outside is checked against that shape. */
export const CHAT_MACHINE = new RegExp(`^chat:${CONNECTED_CHAT_ID.source.slice(1, -1)}$`)

/**
 * What a bridge's socket closes with when its hour is up: "present the token again". The bridge reconnects about a second later (its first backoff), presenting its service token to the door, which checks it afresh, so a token that has been revoked loses its
 * socket within the hour. It is not the page's `LIVE_CLOSE_SIGNED_OUT` (a person whose sign-in ended must sign in); a bridge treats any close the same way and connects again.
 */
export const LIVE_CLOSE_PROVE_AGAIN = 4402

/**
 * How long a bridge's socket stays open: a fixed hour from when it opened, whatever the token's assertion says. A service token's Access assertion is minted per request and ends seconds later, unlike a person's sign-in,
 * so it cannot say how long the socket may live; the socket carries only nudges (every work call is checked on its own), so the cost of an hour is a nudge to a bridge whose token was revoked in that hour, which asks for
 * nothing it may have.
 */
export const MACHINE_SOCKET_LIFE_MS = 60 * 60_000

/** The inbox's own path of a bridge's socket, under the bridge's door (`<door>/api/socket`), as `/api/work` is its heartbeat's. */
export const MACHINE_SOCKET_PATH = '/api/socket'

/**
 * What a Claude watcher may ask to be nudged for besides mail: `meet`, a change in Meet or in a connected chat the owner's watch reports (the space's ADR 0027, ADR 0019's addendum). The script says so by opening its socket as
 * `/api/socket?meet=1` (`watch --meet`); the inbox's door turns that into this topic and the header below, and the object keeps it on the socket's attachment. A socket that asked for nothing is nudged for mail alone, as every
 * socket was before, so a watcher of an older script, or one that does not pass `--meet`, sees no new frame.
 */
export const MEET_TOPIC = 'meet'
export type MachineTopic = typeof MEET_TOPIC
/** The one header the door sets on a machine's upgrade to say which topics it asked for (comma separated). Only the door's own request carries it: `openMachineSocket` makes the request afresh. */
export const MACHINE_TOPICS_HEADER = 'x-live-topics'

/** The frame a machine is sent: nothing in it but that something is owed. The bridge asks for its work as it always did; the frame carries no work, so it cannot be wrong about the store or leak from it. */
export const machineFrame = (): string => JSON.stringify({ t: 'nudge' })

/** Whether a name is one of the machines that hold a socket (a value from outside the Worker, as the object's `nudge` is an RPC method). */
export const isLiveMachine = (raw: unknown): raw is LiveMachine => typeof raw === 'string' && ((LIVE_MACHINES as readonly string[]).includes(raw) || CHAT_MACHINE.test(raw))

/** What the socket closes with when the person's sign-in has ended: the page then goes quiet and its reads show the sign-in notice. Meet's code, so the page knows one number. */
export const LIVE_CLOSE_SIGNED_OUT = 4401

/** The most people one message names, and the longest conversation key: far above what a company of this size has, to keep a bad message small. */
export const LIVE_PEOPLE_MAX = 200
export const LIVE_KEY_MAX = 320

/** "Everyone who has the space open": a call's, which any teammate may be in. */
export const EVERYONE = 'everyone'

/**
 * A change that has been stored. `people` are sign-in addresses of this install (`Person.address`, lowercase) or `EVERYONE`. `conversation` is the key the page opens the conversation by
 * (`chat:channel:3`, `chat:<personId>`, `phone`; packages/space/src/conversation.ts `parseKey`), when exactly one conversation changed. It never names a call (a call's name is its link).
 */
export interface LiveMessage {
  part: LivePart
  people: readonly string[] | typeof EVERYONE
  conversation?: string
}

/** The message as read from an untrusted caller (the object's `tell` is an RPC method), or null when it is not one. */
export function parseLiveMessage(raw: unknown): LiveMessage | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.part !== 'string' || !(LIVE_PARTS as readonly string[]).includes(o.part)) return null
  let people: LiveMessage['people']
  if (o.people === EVERYONE) people = EVERYONE
  else if (Array.isArray(o.people) && o.people.length <= LIVE_PEOPLE_MAX && o.people.every((p) => typeof p === 'string' && p.length > 0 && p.length <= LIVE_KEY_MAX)) {
    people = (o.people as string[]).map((p) => p.trim().toLowerCase())
  } else return null
  if (o.conversation === undefined) return { part: o.part as LivePart, people }
  if (typeof o.conversation !== 'string' || o.conversation === '' || o.conversation.length > LIVE_KEY_MAX) return null
  return { part: o.part as LivePart, people, conversation: o.conversation }
}

/** Whether a message is for a person (their sign-in address, any case). */
export const isFor = (message: LiveMessage, person: string): boolean => message.people === EVERYONE || message.people.includes(person.trim().toLowerCase())

/** What a page is sent: the part and the conversation, and nothing of who it is for or what changed. */
export interface LiveFrame {
  t: 'changed'
  part: LivePart
  conversation?: string
}

export const liveFrame = (message: LiveMessage): string =>
  JSON.stringify({ t: 'changed', part: message.part, ...(message.conversation !== undefined && { conversation: message.conversation }) } satisfies LiveFrame)

/** A frame as the page reads it, or null when it is anything else (a stray string, a part this build does not know). */
export function parseLiveFrame(raw: unknown): { part: LivePart; conversation?: string } | null {
  let f: unknown = raw
  if (typeof raw === 'string') {
    try {
      f = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (typeof f !== 'object' || f === null) return null
  const o = f as Record<string, unknown>
  if (o.t !== 'changed' || typeof o.part !== 'string' || !(LIVE_PARTS as readonly string[]).includes(o.part)) return null
  if (o.conversation === undefined) return { part: o.part as LivePart }
  return typeof o.conversation === 'string' && o.conversation !== '' ? { part: o.part as LivePart, conversation: o.conversation } : null
}

// ── Telling ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The two calls of a Durable Object namespace that telling uses; `env.LIVE` is passed as it is. */
interface LiveNamespace {
  idFromName(name: string): unknown
  get(id: never): {
    tell(message: LiveMessage): unknown
    openPeople(): unknown
    nudge(machine: LiveMachine): unknown
    nudgeMeetWatchers(): unknown
    fetch(request: Request): Promise<Response>
  }
}

/** A way to keep a Worker request alive until the message is out (`ctx.waitUntil`). A Durable Object has none and needs none: it stays alive for a call it has started. */
export type WaitUntil = (promise: Promise<unknown>) => void

/**
 * The live object's namespace as a store holds it in its environment (`env.LIVE`: the space's `LIVE` binding, a `DurableObjectNamespace` of `LiveDO`). Typed loosely on purpose: this package has no Workers types, and a
 * store whose environment has none (a test, a local run) holds `undefined`. Every store reads it off its environment with `liveOf` and tells it with `tellLive`.
 */
export type LiveBinding = unknown

/** The live binding of an environment, or undefined. The one place `LIVE` is read off a Durable Object's `env` (which the runtime types as whatever the Worker declares). */
export const liveOf = (env: unknown): LiveBinding => (env as { LIVE?: LiveBinding } | null | undefined)?.LIVE

const objectOf = (live: LiveBinding) => {
  const ns = live as LiveNamespace
  return ns.get(ns.idFromName(LIVE_NAME) as never)
}

/** Why a message was not delivered, logged (the reason only, never the message). */
const notDelivered = (err: unknown): void => console.warn('live: a message was not delivered:', err instanceof Error ? err.message : String(err))

/**
 * Send the live object a message and say whether it took it: true once the object has answered, false (the reason logged, never the message) when it refused, was down or is not a namespace. Where no live object is
 * bound (a local run, a test) there is nothing to tell and it is true. It never rejects. `tellLive` is this with the answer thrown away; the one caller that needs the answer is the inbox's start, which keeps a
 * restore's key only once the tell was delivered.
 */
export async function sendLive(live: LiveBinding, message: LiveMessage): Promise<boolean> {
  if (live === undefined || live === null) return true
  try {
    await Promise.resolve().then(() => objectOf(live).tell(message))
    return true
  } catch (err) {
    notDelivered(err)
    return false
  }
}

/**
 * Tell the live object a change has been stored. Call it AFTER the store has the change, never before. Returns at once; nothing it does can throw into the caller, and a message that cannot be
 * delivered is logged (the reason only, never the message) and dropped, so a caller that must know whether it arrived asks `sendLive`. Where no live object is bound (`live` undefined: a local run, a test) it does nothing.
 */
export function tellLive(live: LiveBinding, message: LiveMessage, wait?: WaitUntil): void {
  if (live === undefined || live === null) return
  try {
    const sent = sendLive(live, message)
    wait?.(sent)
  } catch (err) {
    notDelivered(err)
  }
}

/**
 * Nudge a bridge: tell the live object that the inbox has stored work the machine is owed, so it sends that machine's socket one frame. Called AFTER the store has the work, never before; it returns at once and
 * nothing it does can throw into the caller. A nudge that is lost (no object bound, the object down, the bridge's socket not open) costs the bridge a late ask: it asks on its own once a minute, and every 3
 * seconds while its socket is down.
 */
export function nudgeLive(live: LiveBinding, machine: LiveMachine, wait?: WaitUntil): void {
  if (live === undefined || live === null) return
  try {
    const told = Promise.resolve()
      .then(() => objectOf(live).nudge(machine))
      .catch((err: unknown) => console.warn('live: a nudge was not delivered:', err instanceof Error ? err.message : String(err)))
    wait?.(told)
  } catch (err) {
    console.warn('live: a nudge was not delivered:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Tell the watchers of Claude's that asked to hear of Meet (`MEET_TOPIC`) that something they report has changed in Meet or in a connected chat, so each is sent one frame with nothing in it and reads Meet's own feed at
 * once. Called AFTER the store has the change; returns at once; nothing it does can throw into the caller. A nudge that is lost (no object bound, the object down, no watcher with the socket open) costs a watcher a late
 * read: it also reads Meet on its own every minute, and so does a watcher of an older script, which never asked and is never sent one.
 */
export function nudgeMeetWatchers(live: LiveBinding, wait?: WaitUntil): void {
  if (live === undefined || live === null) return
  try {
    const told = Promise.resolve()
      .then(() => objectOf(live).nudgeMeetWatchers())
      .catch((err: unknown) => console.warn('live: a nudge was not delivered:', err instanceof Error ? err.message : String(err)))
    wait?.(told)
  } catch (err) {
    console.warn('live: a nudge was not delivered:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * A bridge's upgrade request, handed to the company's one live object. The caller (the inbox's router for that bridge's door) has checked the bridge's token; the one header set here is the only thing the object trusts
 * it for: which bridge. WHEN the socket ends is the object's own (`MACHINE_SOCKET_LIFE_MS` from when it opens), not the token's assertion's. Nothing a caller sent rides along: the request the object gets is made here,
 * with the upgrade header and that one and nothing else.
 */
export function openMachineSocket(live: LiveBinding, machine: LiveMachine, url: string, topics: readonly MachineTopic[] = []): Promise<Response> {
  const ns = live as LiveNamespace
  const headers = new Headers({ upgrade: 'websocket', 'x-live-machine': machine })
  // What a watcher asked to hear of beyond mail (`MEET_TOPIC`), set here from a list the caller checked, never copied from the request.
  if (topics.length > 0) headers.set(MACHINE_TOPICS_HEADER, topics.join(','))
  return ns.get(ns.idFromName(LIVE_NAME) as never).fetch(new Request(url, { headers }))
}

/** How long a question to the live object is waited for. Longer than that is "unknown". */
export const OPEN_PEOPLE_WITHIN_MS = 2000

/**
 * The people who have the space open right now (their sign-in addresses), asked of the live object, or `[]` when it is not bound, does not answer in time or fails: the question is for a decision that
 * is safe to get wrong in one direction only (an email not held back, which is a nuisance), so not knowing is "nobody", never a wait or an error.
 */
export async function openPeople(live: LiveBinding, withinMs: number = OPEN_PEOPLE_WITHIN_MS): Promise<string[]> {
  if (live === undefined || live === null) return []
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const asked = Promise.resolve().then(() => objectOf(live).openPeople())
    const none = new Promise<unknown>((resolve) => {
      timer = setTimeout(() => resolve([]), withinMs)
    })
    const got = await Promise.race([asked, none])
    return Array.isArray(got) ? got.filter((p): p is string => typeof p === 'string') : []
  } catch (err) {
    console.warn('live: who has the space open was not answered:', err instanceof Error ? err.message : String(err))
    return []
  } finally {
    clearTimeout(timer)
  }
}

// ── Who a store tells ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The install's owners, by sign-in address: who the knowledge store admits. */
export const ownersOf = (install: Install): string[] => install.people.filter((p) => install.isOwner(p)).map((p) => p.address)

/** Every person of the install: forms' operators are all of them (packages/forms/src/workspace.ts `operatorOf`). */
export const teamOf = (install: Install): string[] => install.people.map((p) => p.address)
