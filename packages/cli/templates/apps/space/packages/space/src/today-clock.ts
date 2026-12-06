// The company's day, and when Today's answer next changes by the clock alone. Pure, for the Worker (which builds Today's answer with a `now`) and the page (which has to know when that answer stops being right).
import { momentAt, wallAt } from '@space/workspace'
import type { TodayAnswer } from './today-shape'

// ── The company's day ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Day {
  /** When the company's day that holds the moment began. */
  start: number
  /** When the next day begins: the end of today and the start of tomorrow. */
  next: number
  /** When the day after tomorrow begins: the end of tomorrow. */
  after: number
}

/** The company's day around a moment: today, as `[start, next)`, and tomorrow, as `[next, after)`. A day is 23 or 25 hours long where the clocks change. */
export function dayAround(ms: number, zone: string): Day {
  const w = wallAt(ms, zone)
  return { start: momentAt(w.y, w.m, w.d, 0, 0, zone), next: momentAt(w.y, w.m, w.d + 1, 0, 0, zone), after: momentAt(w.y, w.m, w.d + 2, 0, 0, zone) }
}

// ── When the answer stops being right ─────────────────────────────────────────────────────────────────────────────────────

/** How long a part Today could not read is left before it is asked for again, while the page is on view. The one wait of this kind Today keeps, for a part that said nothing; a part that answered has its boundary. */
export const TODAY_NET_MS = 10 * 60_000

/**
 * The first moment after the answer was made when what it says would be drawn differently with nothing else changed: a meeting or an event that starts is no longer "later today", and midnight moves "tomorrow" to today and
 * brings in a new tomorrow (today.ts splits them by the `now` it was made at; an all-day event begins and ends on midnights). `guessed` says the moment is the net's, not a boundary: a part of the answer could not be read, so
 * what it holds is not known. Where nothing is due before midnight the answer is good till then.
 */
export function nextBoundary(a: TodayAnswer): { at: number; guessed: boolean } {
  const starts = [
    ...a.laterToday.map((m) => m.startsAt),
    ...a.events.laterToday.filter((e) => !e.allDay).map((e) => e.start),
  ].filter((t) => t > a.now)
  let at = Math.min(dayAround(a.now, a.zone).next, ...starts)
  // A part that could not be reached (a refusal is the person's access, not a fault that goes away) or events that were not listed: its meetings and events are not known, so the answer is looked at again by the net.
  const unknown = a.sources.some((s) => s.state === 'could-not-be-reached') || (a.events.connected && !a.events.listed)
  const net = a.now + TODAY_NET_MS
  if (unknown && net < at) return { at: net, guessed: true }
  return { at, guessed: false }
}
