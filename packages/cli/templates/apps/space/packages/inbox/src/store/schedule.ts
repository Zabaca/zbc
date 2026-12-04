/**
 * A draft that waits for a time to be sent at (the "scheduled send"). No table and no column, so no migration: one `setting` row per draft, `send-at:<message id>`, whose value is the JSON of a `ScheduledSend`.
 *
 * WHAT THE ROW IS: the send, held back, with exactly what the send names. It carries the revision and the `through` the press named, the owner's instruction when Claude scheduled it, and the picture's fingerprint
 * when Claude names one. At the time, the space makes the very send the press (or Claude's `send`) would have made, through the same path, with these fields and the actor that scheduled it, so every refusal that path
 * has is made at that moment and judged then: a message that arrived after `through` or after the instruction, a draft or its recipients changed after the instruction, Claude's switch off. The row decides nothing.
 *
 * A schedule never outlives what it was made for. Any refusal at the time deletes the row and leaves a note on the draft (`telegram-send-failed:<id>`, the note every refused send leaves); an edit of the draft deletes it
 * (the words it was scheduled with are gone); a claim for sending (a press of Send, say) is a send, and the row is spent by the first one to read it (`takeScheduledSend`).
 */
import type { SendInstruction } from '../types'

/** `send-at:<message id>`. */
export const SCHEDULE_PREFIX = 'send-at:'

/**
 * `telegram-send-failed:<message id>`: the one note a refused send leaves on its draft, whichever transport (the name is from the first one to need it). The card shows it, and a fresh claim or a fresh schedule deletes it.
 * A held scheduled send writes its reason here.
 */
export const SEND_NOTE_PREFIX = 'telegram-send-failed:'

/** The actor the audit names for what the space itself does about a schedule (a hold at the time, a missed time). */
export const SCHEDULE_ACTOR = 'schedule'

/**
 * HOW LATE IS TOO LATE. A scheduled send is made by the Durable Object's alarm, which fires within moments of the time; a time the object was not running for (a deploy, an outage) is made on the next alarm. Past an hour
 * after its time a message is no longer the one that was asked for (a "see you at nine" at ten), so it is not sent: it is held, with the note that says so, and the owner is told.
 */
export const SCHEDULE_LATE_MS = 60 * 60_000

/** How far ahead a time may be set: a send holds the owner's word, or Claude's account of it, and a word from a session three months ago is not one to send on. */
export const SCHEDULE_AHEAD_DAYS = 90
export const SCHEDULE_AHEAD_MAX_MS = SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000

export type ScheduledBy = 'owner' | 'claude' | 'person'

/** What a `send-at:` row holds. */
export interface ScheduledSend {
  /** When to send (ISO, as `toISOString` writes it, so times compare as text). */
  at: string
  /** Who scheduled it: the actor the send is made as at the time (the owner's address, a person's, or Claude's). */
  actor: string
  by: ScheduledBy
  /** The revision of the draft the schedule was made for: the send names it, and an edit since refuses the send (an edit also deletes the schedule). */
  rev: number
  /** How far into the conversation was read, for a draft on a conversation; null for one on none. */
  through: number | null
  /** The owner's instruction, for a send Claude scheduled; null for the owner's or a person's own. Recorded with the send exactly as it was given. */
  instruction: SendInstruction | null
  /** The fingerprint of the picture Claude named when it scheduled a send that carries one; null otherwise. */
  picture: string | null
  /** When it was scheduled (ISO). */
  scheduledAt: string
}

/** A row's value as a `ScheduledSend`, or null for anything that is not one: the store wrote it, but a value is read as data and never trusted. */
export function parseSchedule(value: unknown): ScheduledSend | null {
  if (typeof value !== 'string') return null
  try {
    const v = JSON.parse(value) as Partial<ScheduledSend> | null
    if (v === null || typeof v !== 'object') return null
    if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) return null
    if (typeof v.actor !== 'string' || typeof v.scheduledAt !== 'string') return null
    if (v.by !== 'owner' && v.by !== 'claude' && v.by !== 'person') return null
    if (typeof v.rev !== 'number' || !Number.isInteger(v.rev)) return null
    if (v.through !== null && !(typeof v.through === 'number' && Number.isInteger(v.through))) return null
    if (v.picture !== null && typeof v.picture !== 'string') return null
    const i = v.instruction
    if (
      i !== null &&
      !(
        i !== undefined &&
        typeof i === 'object' &&
        typeof i.text === 'string' &&
        typeof i.where === 'string' &&
        typeof i.at === 'string'
      )
    )
      return null
    return v as ScheduledSend
  } catch {
    return null
  }
}

/** A time in the company's clock, for a sentence: "Fri, Dec 5, 3:00 PM PST". */
export function timeWords(iso: string, zone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(iso))
  } catch {
    return iso
  }
}

/** The note a held send leaves on the draft, which the card shows. `reason` is the sentence the send path refused with ("A new message arrived on this conversation, so nothing was sent. ..."). */
export const heldNote = (at: string, zone: string, reason: string): string =>
  `Held: the send scheduled for ${timeWords(at, zone)} was not made. ${reason}`

/** The note for a time the space could not make within `SCHEDULE_LATE_MS`. */
export const missedNote = (at: string, zone: string): string =>
  `Held: the send scheduled for ${timeWords(at, zone)} was not made, because the space was not running then and a send is not made more than an hour late. Nothing was sent. Schedule it again, or send it now.`

/**
 * `send-watch:<message id>`: a scheduled send that was made and is now OWED TO A BRIDGE (Telegram's or the texts'): the claim succeeded, but the bridge may still refuse it (Telegram says the person blocked the owner, `PEER_FLOOD`, the
 * bridge does not know them) or never take it (it is not running), and either puts the draft back with the reason on its card. Nobody is watching a send made at a time, so the alarm looks at each watched draft every
 * `SEND_WATCH_EVERY_MS` and after each outcome the bridge reports (`ScheduledSends.checkWatches`): a draft that came back is told to the person who scheduled it, as a held send is; one that is still going out is left; one that
 * can no longer land and has no answer is told as a send to check; one that went out is forgotten. No table and no column.
 */
export const SEND_WATCH_PREFIX = 'send-watch:'

/** How often the alarm looks at the sends owed to a bridge, while there are any. */
export const SEND_WATCH_EVERY_MS = 30_000

/** How long a send is watched at most: past the longest a bridge send may still land (about a quarter of an hour), and nobody is waiting on a watch for ever. */
export const SEND_WATCH_FOR_MS = 30 * 60_000

/** What a `send-watch:` row holds: the schedule it came from, so the person is told in the same words. */
export interface SendWatch {
  at: string
  actor: string
  by: ScheduledBy
  since: string
}

export function parseWatch(value: unknown): SendWatch | null {
  if (typeof value !== 'string') return null
  try {
    const v = JSON.parse(value) as Partial<SendWatch> | null
    if (v === null || typeof v !== 'object') return null
    if (typeof v.at !== 'string' || typeof v.actor !== 'string' || typeof v.since !== 'string') return null
    if (v.by !== 'owner' && v.by !== 'claude' && v.by !== 'person') return null
    return v as SendWatch
  } catch {
    return null
  }
}
