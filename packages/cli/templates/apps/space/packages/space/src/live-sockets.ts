// What the live object remembers about each open socket, and the decisions about it that need no WebSocket: whether its sign-in has ended, when the next one will, and who a message reaches.
// Pure, so `bun test` checks them (src/live-do.ts is the object that applies them).
//
// Two kinds of socket sit on the one object and never hear each other: a PAGE's (a person's open tab, told by the stores that a part of the space changed) and a BRIDGE's (the Telegram bridge's or the texts
// bridge's one connection, nudged when the inbox has stored work that bridge is owed). A page's attachment names a person, a bridge's names the bridge; a socket from before bridges had one has only the page's
// fields and is a page.

import { isLiveMachine, type LiveMachine, type LiveMessage, isFor, MACHINE_SOCKET_LIFE_MS } from '@space/workspace'

/** Kept on a page's socket itself (serializeAttachment), so it survives the object hibernating. */
export interface LiveAttachment {
  /** The person's sign-in address (`Person.address`, lowercase): what a message names. */
  person: string
  /** When the sign-in behind this socket ends, in ms: the Access assertion's expiry the Worker verified on the upgrade request. */
  endsAt: number
}

/** Kept on a bridge's socket: which bridge it is, and when its hour ends (`MACHINE_SOCKET_LIFE_MS` after it opened; the object sets it, not the token's assertion). */
export interface MachineAttachment {
  machine: LiveMachine
  endsAt: number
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

/** The page sockets a message reaches: those of the people it is for, whose sign-in has not ended. A bridge's socket is never among them. */
export function audience<T extends Attached>(sockets: readonly T[], message: LiveMessage, now: number): T[] {
  return sockets.filter((s) => !isMachine(s) && !signInEnded(s, now) && isFor(message, s.person))
}

/** The sockets a nudge for one bridge reaches: that bridge's, whose token has not ended. */
export function machinesOf<T extends Attached>(sockets: readonly T[], machine: LiveMachine, now: number): T[] {
  return sockets.filter((s) => isMachine(s) && s.machine === machine && !signInEnded(s, now))
}

/** The people with at least one page open, once each, whose sign-in has not ended. A bridge is not a person. */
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

/** The upgrade request's header for a BRIDGE, as the inbox's door sets it after its check: which bridge. The socket ends `MACHINE_SOCKET_LIFE_MS` after `now`, whatever the token's assertion says (a service token's is minted per request and ends seconds later). Null when the bridge is missing or unknown. */
export function machineAttachmentOf(headers: { get(name: string): string | null }, now: number): MachineAttachment | null {
  const machine = (headers.get('x-live-machine') ?? '').trim()
  if (!isLiveMachine(machine)) return null
  return { machine, endsAt: now + MACHINE_SOCKET_LIFE_MS }
}
