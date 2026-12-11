// The reads door's sent log with the connected chats' sends in it (the space's ADR 0027): the inbox's list and meet's, one list oldest first, paged so that a read never skips a send.
import { describe, expect, test } from 'bun:test'
import { answered, type MeetSentLogPage, type SpaceReply } from '@space/workspace'
import { mergedSentLog } from '../src/parts'

type Row = { id: number; at: string; channel: string; scheduled: boolean; firstInChat: boolean | null }
const row = (id: number, at: string, channel = 'mail'): Row => ({ id, at, channel, scheduled: false, firstInChat: null })
const faceOf = (all: Row[]) => async (q: { since: string | null; limit: number }): Promise<SpaceReply<{ sends: Row[]; more: boolean }>> => {
  const mine = all.filter((r) => q.since === null || r.at >= q.since).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id))
  return answered({ sends: mine.slice(0, q.limit), more: mine.length > q.limit })
}
const ids = (r: SpaceReply<{ sends: Row[] }>) => (r.ok ? r.value.sends.map((s) => s.id) : r)

describe('the merged sent log', () => {
  const inbox = [row(1, '2026-10-01T10:00:00.000Z'), row(2, '2026-10-01T12:00:00.000Z'), row(3, '2026-10-01T14:00:00.000Z')]
  const meet = [row(2 ** 40 + 1, '2026-10-01T11:00:00.000Z', 'chat'), row(2 ** 40 + 2, '2026-10-01T13:00:00.000Z', 'chat')]

  test('is one list, oldest first, and either side alone is that side as it stands', async () => {
    const both = mergedSentLog(faceOf(inbox), faceOf(meet)) as NonNullable<ReturnType<typeof mergedSentLog>>
    expect(ids(await both({ since: null, limit: 100 }))).toEqual([1, 2 ** 40 + 1, 2, 2 ** 40 + 2, 3])
    const inboxFace = faceOf(inbox)
    expect(mergedSentLog(inboxFace, undefined)).toBe(inboxFace)
    expect(mergedSentLog(undefined, undefined)).toBeUndefined()
  })

  test('a page holds only what both lists have reached, so reading on from its last time loses no send', async () => {
    const both = mergedSentLog(faceOf(inbox), faceOf(meet)) as NonNullable<ReturnType<typeof mergedSentLog>>
    const seen: number[] = []
    let since: string | null = null
    for (let i = 0; i < 20; i++) {
      const page = await both({ since, limit: 2 })
      if (!page.ok) throw new Error('refused')
      for (const s of page.value.sends) if (!seen.includes(s.id)) seen.push(s.id)
      const last = page.value.sends[page.value.sends.length - 1]
      if (!page.value.more || last === undefined) break
      since = last.at
    }
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 2 ** 40 + 1, 2 ** 40 + 2].sort((a, b) => a - b))
  })

  test('a failure of the inbox’s side is the answer; a failure of Meet’s read does not take the inbox’s sends away', async () => {
    const broken = async (): Promise<SpaceReply<MeetSentLogPage>> => ({ ok: false, kind: 'failed', reason: 'broken', message: 'down' })
    const meetDown = mergedSentLog(faceOf(inbox) as never, broken as never) as NonNullable<ReturnType<typeof mergedSentLog>>
    const quiet = console.error
    console.error = () => {}
    try {
      const page = await meetDown({ since: null, limit: 10 })
      expect(page.ok).toBe(true)
      expect(page.ok && page.value.sends.map((x) => x.id)).toEqual(inbox.map((x) => x.id))
    } finally {
      console.error = quiet
    }
    const inboxDown = mergedSentLog(broken as never, faceOf(meet) as never) as NonNullable<ReturnType<typeof mergedSentLog>>
    expect(await inboxDown({ since: null, limit: 10 })).toMatchObject({ ok: false, message: 'down' })
  })
})
