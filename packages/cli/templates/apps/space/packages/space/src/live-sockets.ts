// What the live object remembers about each open socket, and the decisions about it that need no WebSocket: whether its sign-in has ended, when the next one will, and who a message reaches.
// Pure, so `bun test` checks them (src/live-do.ts is the object that applies them).
//
// Two kinds of socket sit on the one object and never hear each other: a PAGE's (a person's open tab, told by the stores that a part of the space changed) and a MACHINE's (the Telegram bridge's or the texts
// bridge's one connection, nudged when the inbox has stored work that bridge is owed, and a watcher of Claude's, nudged at every mail notice). A page's attachment names a person, a machine's names the machine; a socket from
// before machines had one has only the page's fields and is a page.

import { isLiveMachine, type LiveMachine, type LiveMessage, isFor, MACHINE_SOCKET_LIFE_MS, MACHINE_TOPICS_HEADER, MEET_TOPIC } from '@space/workspace'

/** Kept on a page's socket itself (serializeAttachment), so it survives the object hibernating. */
export interface LiveAttachment {
  /** The person's sign-in address (`Person.address`, lowercase): what a message names. */
  person: string
  /** When the sign-in behind this socket ends, in ms: the Access assertion's expiry the Worker verified on the upgrade request. */
  endsAt: number
}

/**
 * Kept on a machine's socket: which machine it is, and when its hour ends (`MACHINE_SOCKET_LIFE_MS` after it opened; the object sets it, not the token's assertion). `meet` is set on a Claude watcher's socket that asked to be nudged
 * for Meet as well as mail (`MEET_TOPIC`); a socket opened before the field existed, or that did not ask, has none and is nudged for mail alone.
 */
export interface MachineAttachment {
  machine: LiveMachine
  endsAt: number
  meet?: true
}

export type Attached = LiveAttachment | MachineAttachment

export const isMachine = (a: Attached): a is MachineAttachment => 'machine' in a

export const signInEnded = (a: { endsAt: number }, now: number): boolean => a.endsAt <= now

/**
 * The earliest moment a sign-in that has NOT yet ended will end, for the object's alarm; null when there is none. A socket whose sign-in has ended is the alarm's to close, not to wait for again: counting it would
 * set the alarm for the past and make it re-arm every second until the runtime had finished closing it. A bridge's socket ends at its own hour.
 */
export function nextExpiry(all: readonly Attached[], now: number): number | null {
  const open = all.filter((a) => !signInEnded(a, now))
  return open.length === 0 ? null : Math.min(...open.map((a) => a.endsAt))
}

/** The page sockets a message reaches: those of the people it is for, whose sign-in has not ended. A machine's socket is never among them. */
export function audience<T extends Attached>(sockets: readonly T[], message: LiveMessage, now: number): T[] {
  return sockets.filter((s) => !isMachine(s) && !signInEnded(s, now) && isFor(message, s.person))
}

/** The sockets a nudge for one machine reaches: that machine's, whose hour has not ended. */
export function machinesOf<T extends Attached>(sockets: readonly T[], machine: LiveMachine, now: number): T[] {
  return sockets.filter((s) => isMachine(s) && s.machine === machine && !signInEnded(s, now))
}

/** The sockets a Meet nudge reaches: Claude's watchers' that asked for Meet, whose hour has not ended. A bridge's and a page's never are, and neither is a watcher that asked for mail alone. */
export function meetWatchers<T extends Attached>(sockets: readonly T[], now: number): T[] {
  return machinesOf(sockets, 'claude', now).filter((s) => isMachine(s) && s.meet === true)
}

/** The people with at least one page open, once each, whose sign-in has not ended. A machine is not a person. */
export function peopleOpen(all: readonly Attached[], now: number): string[] {
  return [...new Set(all.filter((a): a is LiveAttachment => !isMachine(a) && !signInEnded(a, now)).map((a) => a.person))]
}

const endsOf = (headers: { get(name: string): string | null }): number | null => {
  const endsAt = Number(headers.get('x-live-ends'))
  return Number.isFinite(endsAt) && endsAt > 0 ? endsAt : null
}

/** The upgrade request's two headers for a PAGE, as the Worker sets them after its check: the person and the end of the sign-in. Null when either is missing or wrong. */
export function attachmentOf(headers: { get(name: string): string | null }): LiveAttachment | null {
  const person = (headers.get('x-live-person') ?? '').trim().toLowerCase()
  const endsAt = endsOf(headers)
  if (person === '' || endsAt === null) return null
  return { person, endsAt }
}

/** The upgrade request's header for a MACHINE, as the inbox's door sets it after its check: which machine. The socket ends `MACHINE_SOCKET_LIFE_MS` after `now`, whatever the token's assertion says (a service token's is minted per request and ends seconds later). Null when the machine is missing or unknown. */
export function machineAttachmentOf(headers: { get(name: string): string | null }, now: number): MachineAttachment | null {
  const machine = (headers.get('x-live-machine') ?? '').trim()
  if (!isLiveMachine(machine)) return null
  // The topics are Claude's watchers' alone: a bridge that somehow named one is nudged as a bridge always was.
  const meet = machine === 'claude' && (headers.get(MACHINE_TOPICS_HEADER) ?? '').split(',').some((t) => t.trim() === MEET_TOPIC)
  return { machine, endsAt: now + MACHINE_SOCKET_LIFE_MS, ...(meet && { meet: true as const }) }
}

/**
 * How many sockets of Claude's one object keeps open at once. A bridge runs in one place, so a new socket of one replaces its older ones; Claude may be watched from several (a session's watch, another's, a test), so
 * a new one replaces nothing, and this bound is what keeps a runaway client from filling the object: past it the oldest is let go.
 */
export const CLAUDE_SOCKETS_MAX = 8

/** Whether a machine runs in one place (a bridge) or may be held by several watchers at once (Claude's). */
export const runsInOnePlace = (machine: LiveMachine): boolean => machine !== 'claude'

/**
 * The sockets of a machine to let go of when a new one of it opens: a bridge's every older one, and for Claude's only the oldest ones past `CLAUDE_SOCKETS_MAX - 1` (the new socket makes the last of them), so two watchers
 * never close each other's connection in turn.
 */
export function socketsToReplace<T extends Attached>(sockets: readonly T[], machine: LiveMachine, now: number): T[] {
  const open = machinesOf(sockets, machine, now)
  if (runsInOnePlace(machine)) return open
  const oldestFirst = [...open].sort((a, b) => a.endsAt - b.endsAt)
  return oldestFirst.slice(0, Math.max(0, oldestFirst.length - (CLAUDE_SOCKETS_MAX - 1)))
}
