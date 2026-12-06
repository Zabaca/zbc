// When Today's answer stops being right by the clock alone (`nextBoundary`, today-clock.ts), over answers the real `today()` makes from stand-in apps. T0 is 12:00 UTC on 1 November 2026, 04:00 in Los Angeles on the
// morning the clocks go back there, so the company's day is 25 hours long and ends at 08:00 UTC the next day.
import { describe, expect, test } from 'bun:test'
import type { CalendarEvent, MeetCall } from '@space/workspace'
import { T0, northfield } from '../../workspace/test/helpers'
import { standInInbox, standInMeet, standInForms } from '../src/stand-ins'
import { bucketEvents, today } from '../src/today'
import { nextBoundary, TODAY_NET_MS } from '../src/today-clock'
import type { TodayAnswer } from '../src/today-shape'
import { OWNER_SIGNED_IN } from './signed-in'

const MIN = 60_000
const HOUR = 60 * MIN
const ZONE = 'America/Los_Angeles'
const MIDNIGHT = Date.UTC(2026, 10, 2, 8, 0, 0)

const meeting = (id: string, startsAt: number): MeetCall => ({
  name: id.padEnd(20, '0'),
  link: `https://space.northfield.example/r/${id.padEnd(20, '0')}`,
  kind: 'meeting',
  title: id,
  madeBy: { name: 'Tessa', mine: true },
  madeAt: T0 - HOUR,
  conversationId: null,
  home: 'corin@client.example',
  startsAt,
  invitees: [{ name: 'Corin Pike', address: 'corin@client.example' }],
  present: 0,
  people: 0,
  messages: 0,
  endedAt: null,
  openedAt: null,
})

const event = (over: Partial<CalendarEvent>): CalendarEvent => ({
  id: 'a|b|c',
  title: 'Standup',
  start: T0 + HOUR,
  end: T0 + 2 * HOUR,
  allDay: false,
  startDate: null,
  endDate: null,
  location: null,
  videoLink: null,
  htmlLink: null,
  description: null,
  status: 'confirmed',
  response: null,
  organizer: null,
  guests: [],
  guestsLeft: 0,
  accounts: [{ address: 'tessa@northfield.example', label: 'northfield', hue: 0 }],
  free: false,
  readAt: T0,
  stale: false,
  ...over,
})

async function answer(meetings: MeetCall[], now = T0): Promise<TodayAnswer> {
  const apps = { inbox: standInInbox([], []), forms: standInForms([]), meet: standInMeet({ direct: [], channels: [] }, { callsHeld: meetings, now: () => now }) }
  return today({ apps, install: northfield(), signedIn: OWNER_SIGNED_IN, self: ['tessa@northfield.example'], answerWithinMs: 50, now: () => now })
}

describe('when the answer next changes by the clock', () => {
  test('with nothing later today: the company’s midnight, which is 25 hours long on the day the clocks go back', async () => {
    expect(nextBoundary(await answer([]))).toEqual({ at: MIDNIGHT, guessed: false })
  })

  test('the next meeting that starts today, not a meeting tomorrow and not one that has started', async () => {
    const a = await answer([meeting('past', T0 - 5 * MIN), meeting('three', T0 + 3 * HOUR), meeting('one', T0 + HOUR), meeting('tomorrow', MIDNIGHT + HOUR)])
    expect(a.laterToday.map((m) => m.title)).toEqual(['one', 'three'])
    expect(nextBoundary(a)).toEqual({ at: T0 + HOUR, guessed: false })
  })

  test('the 14:00 case: at 13:59 the boundary is the minute away; at 14:00 the meeting is no longer later today and the boundary is the next', async () => {
    const t = Date.UTC(2026, 10, 2, 22, 0, 0)
    const before = await answer([meeting('two', t), meeting('four', t + 2 * HOUR)], t - MIN)
    expect(before.laterToday.map((m) => m.title)).toEqual(['two', 'four'])
    expect(nextBoundary(before).at).toBe(t)
    const after = await answer([meeting('two', t), meeting('four', t + 2 * HOUR)], t)
    expect(after.laterToday.map((m) => m.title)).toEqual(['four'])
    expect(nextBoundary(after).at).toBe(t + 2 * HOUR)
  })

  test('a timed event counts as a meeting does, an all-day one only by midnight, and a declined or finished one not at all', async () => {
    const base = await answer([])
    const events = bucketEvents([event({ id: 'x|1', start: T0 + 90 * MIN, end: T0 + 2 * HOUR }), event({ id: 'x|2', start: T0 + 30 * MIN, end: T0 + HOUR, response: 'declined' }), event({ id: 'x|3', allDay: true, start: T0 - 4 * HOUR, end: MIDNIGHT })], T0, ZONE)
    const a: TodayAnswer = { ...base, events: { connected: true, listed: true, ...events } }
    expect(a.events.laterToday.map((e) => e.id)).toEqual(['x|3', 'x|1'])
    expect(nextBoundary(a)).toEqual({ at: T0 + 90 * MIN, guessed: false })
    expect(nextBoundary({ ...a, events: { ...a.events, laterToday: a.events.laterToday.filter((e) => e.allDay) } })).toEqual({ at: MIDNIGHT, guessed: false })
  })

  test('a part that could not be reached, or events that were not listed, are looked at again by the ten-minute net, sooner than a far boundary and not later than a near one', async () => {
    const down = { ...(await answer([])), sources: [{ source: 'meetings' as const, part: 'chat' as const, state: 'could-not-be-reached' as const, reason: 'down' as never }] }
    expect(nextBoundary(down)).toEqual({ at: T0 + TODAY_NET_MS, guessed: true })
    const near = await answer([meeting('soon', T0 + 2 * MIN)])
    expect(nextBoundary({ ...near, events: { connected: true, listed: false, laterToday: [], tomorrow: [] } })).toEqual({ at: T0 + 2 * MIN, guessed: false })
    expect(nextBoundary({ ...(await answer([])), events: { connected: true, listed: false, laterToday: [], tomorrow: [] } })).toEqual({ at: T0 + TODAY_NET_MS, guessed: true })
  })

  test('a part the person is not let into is not a fault that goes away: no net for it', async () => {
    const refused = { ...(await answer([])), sources: [{ source: 'meetings' as const, part: 'chat' as const, state: 'not-open-to-you' as const, refusal: { ok: false, kind: 'refused', reason: 'forbidden', message: 'No.' } as never }] }
    expect(nextBoundary(refused)).toEqual({ at: MIDNIGHT, guessed: false })
  })
})
