import { describe, expect, test } from 'bun:test'
import type { Push } from '../src/push'
import type { AskReason } from '../src/push'
import { Retryable } from '../src/space'
import { chat, fakeSpace, fakeTelegram, POS, until } from './fakes'
import { start } from './run'

/**
 * THE HEARTBEAT WITH A HELD CONNECTION: the bridge asks the space for work when its connection says to (a nudge, a connection made, the minute's net) and the work it does is
 * the work it always did. Here the connection is a fake whose answers a test gives, so what is held is what the heartbeat does with them: that it asks once per answer, tells the connection whether the last answer held
 * work (so a drain goes on at the old pace), keeps asking after the space fails, counts its asks by reason in the log, and, with no connection configured, behaves exactly as before.
 */

/** A connection a test drives: `release` is the connection saying "ask now" for the reason it names; `mores` is what the heartbeat said about the answer before. */
function fakePush() {
  const mores: boolean[] = []
  let agains = 0
  const waiting: ((r: AskReason | 'stop') => void)[] = []
  const push: Push = {
    up: () => true,
    again: () => void agains++,
    next: (more) => {
      mores.push(more)
      return new Promise((resolve) => waiting.push(resolve))
    },
  }
  return {
    push,
    mores,
    agains: () => agains,
    release: (reason: AskReason | 'stop') => waiting.shift()?.(reason),
    /** The connection ending the waits, as the real one does when the bridge stops. */
    stopAll: () => {
      for (const w of waiting.splice(0)) w('stop')
    },
    waiting: () => waiting.length,
  }
}

const heartbeats = (s: ReturnType<typeof fakeSpace>) =>
  s.calls.filter((c) => c.call === 'work' && !(c.body as { newest?: boolean }).newest).length

async function going() {
  const t = fakeTelegram()
  const s = fakeSpace({ position: POS })
  t.state.chats = [chat('2001', 'Dana', { top: 1 })]
  const p = fakePush()
  const r = start(t, s, { push: p.push })
  await until(() => r.log.includes('live'), 'the bridge going live')
  await until(() => p.waiting() === 1, 'the heartbeat waiting on the connection')
  // The run's own start asks for work too (it reads the space's positions); what is counted below is the heartbeat's.
  const base = heartbeats(s)
  const asked = () => heartbeats(s) - base
  const stop = async () => {
    p.stopAll()
    await r.stop()
  }
  return { t, s, p, r, asked, stop }
}

describe('a bridge with a held connection', () => {
  test('asks the space only when the connection says to, once for each answer', async () => {
    const { s, p, r, asked, stop } = await going()
    expect(asked()).toBe(0)
    p.release('nudge')
    await until(() => asked() === 1, 'the ask after a nudge')
    await until(() => p.waiting() === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked()).toBe(1)
    p.release('net')
    await until(() => asked() === 2, 'the ask after the net')
    await stop()
  })

  test('tells the connection whether the last answer held work: nothing owed is asked about at the slow pace, something owed at the old one', async () => {
    const { s, p, r, asked, stop } = await going()
    p.release('nudge')
    await until(() => asked() === 1)
    await until(() => p.mores.length === 2)
    expect(p.mores).toEqual([false, false])

    s.store.owed = [{ kind: 'read', chatId: '2001', upTo: 1 }]
    p.release('net')
    await until(() => asked() === 2)
    await until(() => p.mores.length === 3)
    // The read mark was done and reported (the fake space settles it), but the answer that carried it held work.
    expect(p.mores[2]).toBe(true)
    await stop()
  })

  test('a chat to read for its files is work too', async () => {
    const { s, p, r, asked, stop } = await going()
    s.store.mediaRead = ['2001']
    p.release('nudge')
    await until(() => p.mores.length === 2)
    expect(p.mores[1]).toBe(true)
    await stop()
  })

  test('an answer that offers again a file the bridge is already fetching is not new work: the next ask is the minute\'s net, and the finished file asks once more', async () => {
    const { s, t, p, asked, stop } = await going()
    let finish: () => void = () => {}
    t.tg.fetchMedia = () => new Promise((resolve) => (finish = () => resolve({ ok: false, reason: 'gone' })))
    s.store.owed = [{ kind: 'media', chatId: '2001', id: 5, mediaKind: 'photo' }]
    p.release('nudge')
    await until(() => p.mores.length === 2)
    expect(p.mores[1]).toBe(true) // a file the bridge did not hold: new work
    p.release('more')
    await until(() => asked() === 2)
    await until(() => p.mores.length === 3)
    expect(p.mores[2]).toBe(false) // the same file, still being fetched: nothing new
    expect(p.agains()).toBe(0)
    finish()
    await until(() => p.agains() === 1, 'the finished file asking again')
    await stop()
  })

  test('a space that does not answer is asked again at the old pace, and the bridge keeps going', async () => {
    const { s, p, r, asked, stop } = await going()
    s.failures.push(new Retryable('work', '503'))
    p.release('nudge')
    await until(() => p.mores.length === 2)
    expect(p.mores[1]).toBe(true)
    expect(r.log.some((l) => l.includes('503'))).toBe(true)
    p.release('more')
    await until(() => asked() === 2)
    await stop()
  })

  test('stops when the connection says the bridge is stopping, without another ask', async () => {
    const { s, p, r, asked, stop } = await going()
    p.release('stop')
    await stop()
    expect(asked()).toBe(0)
  })

  test('counts its asks by reason and says so in the log, at the latest when it stops', async () => {
    const { s, p, r, asked, stop } = await going()
    for (const reason of ['nudge', 'nudge', 'net', 'reconnect'] as const) {
      const before = asked()
      p.release(reason)
      await until(() => asked() === before + 1)
      await until(() => p.waiting() === 1)
    }
    expect(r.log.filter((l) => l.startsWith('asks of the space'))).toEqual([])
    await stop()
    const line = r.log.find((l) => l.startsWith('asks of the space'))
    expect(line).toBeDefined()
    expect(line).toContain('nudge=2')
    expect(line).toContain('net=1')
    expect(line).toContain('reconnect=1')
    // Counts only: no chat, no text, nothing a person said.
    expect(line).not.toMatch(/2001|Dana/)
  })
})

describe('a bridge with no connection (the switch is off, or the space is older)', () => {
  test('asks every few seconds as it always did, and counts them as polls', async () => {
    const t = fakeTelegram()
    const s = fakeSpace({ position: POS })
    t.state.chats = [chat('2001', 'Dana', { top: 1 })]
    const r = start(t, s, { workEveryMs: 3000 })
    await until(() => r.log.includes('live'), 'the bridge going live')
    await until(() => heartbeats(s) >= 210, 'ten minutes of asks')
    const line = r.log.find((l) => l.startsWith('asks of the space'))
    expect(line).toBeDefined()
    expect(line).toMatch(/poll=\d+/)
    expect(line).not.toMatch(/nudge|net|reconnect/)
    await r.stop()
  })
})
